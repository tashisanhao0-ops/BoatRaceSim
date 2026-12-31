# -*- coding: utf-8 -*-
"""
BoatRaceSim データ自動取得スクリプト（M2）

boatrace.jp 公式ページ（出走表・直前情報）と race.boatcast.jp の
TSV（直前情報の主経路）、Boatrace Open API（結果の主経路）からデータを
取得し、M1 と同じスキーマの data/races_today.json を書き出す。
結果ページは boatrace.jp HTML では Actions からも 403 で弾かれるため
（2026-12-16 の run #8 で判明）、Open API を主経路にし、HTML は
フォールバックに残す。

取得・パース・検証・JSON書き出しに専念する。シミュレーション計算は
行わない（シミュレーションエンジンは index.html 内の唯一の正）。

守り（タクティス update_race_data.py と同型）:
- fetch はリトライ3回・間隔2秒。403が5回連続したら残りの取得を打ち切る
- 取得に失敗したレースは前回の data/races_today.json の同レースデータを残す
  （前回値保持）。デフォルト値を実測のように扱わない
- 取得状況は data/pipeline_diag.json に記録する
- ポーリング（beforeinfo モード）の生死は data/pipeline_diag.json の
  "poll_heartbeat" に記録する（別途ウォッチドッグが読む。しきい値は
  2段階：第1段＝last_poll_at / last_success_at が10分以上更新なし、
  第2段＝レースが差し迫っているのに last_exhibition_at が15分以上更新なし
  （2026-12-16のGemini監修レビューで30分→15分に厳格化。たくみ承認）。
  加えて警告：next_deadline_at まで残り8分を切っているのにそのレースの
  exhibition_fetched が false のまま、かつ last_poll_at が5分以上前。
  連続失敗が5回を超えたらポーリングジョブが失敗終了する）

使い方:
  python3 update_race_data.py --mode racelist --date 2026-12-15 --jcd 15
  python3 update_race_data.py --mode beforeinfo --date 2026-12-16 --jcd 15
  python3 update_race_data.py --mode results --date 2026-12-15 --jcd 15
  python3 update_race_data.py --mode all --date 2026-12-15 --jcd 15
  python3 update_race_data.py --mode racelist --date 2026-12-16
      （--jcd 省略時は月間スケジュールから当日の開催場を全て取得する。
       出力は場別ファイル data/races_today_{jcd}.json に書き出す。
       data/races_today.json は代表場（丸亀15が開催中なら丸亀、無ければ
       当日最初の開催場）のコピーで、index.html が読む単一ファイル。
       場選択UI（M3）まではこの方式で、複数場のデータが互いを上書きしない。
       前回値保持も場別ファイルから読む）
  python3 update_race_data.py --mode ensure-racelist
      （出走表の自己修復。今日の開催場のうち出走表ファイルが無い／不完全な
       場を1場だけ取得する。ポーリングの tools/poll_beforeinfo.sh が各 tick
       の終わりに呼ぶ。04:00ジョブの不発でもポーリングが自力で立ち上がる。
       全場そろっていれば何もせず終了コード0。取得に失敗したら終了コード1）

依存: requests, beautifulsoup4, lxml
"""

import argparse
import datetime
import json
import os
import re
import sys
import time

import requests
from bs4 import BeautifulSoup, XMLParsedAsHTMLWarning
import warnings

warnings.filterwarnings("ignore", category=XMLParsedAsHTMLWarning)

JST = datetime.timezone(datetime.timedelta(hours=9))

# レース日の切り替わり時刻（JST）。ボートレースは深夜まで結果を見るため、
# 暦の日付ではなく 04:00 JST でレース日が切り替わる。
# 00:00〜03:59 は前日をレース日とする（2026-12-23 導入）。
# 背景：00:50 のポーリングが暦の新日で出走表を取って new-date ファイルを
# 書き、アプリが新日に切り替わって前日の結果が見えなくなっていた
# （2026-12-23 00:50 JST、徳山のファイルが date=2026-12-23 で書き換わった）。
# 新しい日の出走表は 04:00 JST の racelist 実行で初めて取りに行く。
# 友達からの要望「2時頃まで結果を見たい」に対応する（04:00 まで見られる）。
RACE_DAY_ROLLOVER_HOUR = 4


def race_day(now_jst=None):
    """レース日（date）を返す。JST 00:00〜03:59 は前日、04:00 以降は当日。
    now_jst を渡せばその時刻でのレース日を返す（テスト用）。
    --date の明示指定がある場合はそちらが優先（resolve_target_date 参照）。"""
    now = now_jst if now_jst is not None else datetime.datetime.now(JST)
    day = now.date()
    if now.hour < RACE_DAY_ROLLOVER_HOUR:
        day = day - datetime.timedelta(days=1)
    return day


def resolve_target_date(args_date, now_jst=None):
    """対象日を決める。--date の明示指定があればそれを最優先し、
    無ければレース日（04:00 JST で切り替わり）を返す。"""
    if args_date:
        return datetime.date.fromisoformat(args_date)
    return race_day(now_jst)

BASE_PC = "https://boatrace.jp/owpc/pc/race"
BASE_SCHEDULE = "https://boatrace.jp/owpc/pc/race/monthlyschedule"
BASE_BOATCAST = "https://race.boatcast.jp"

# Boatrace Open API（結果取得の主経路）。非公式JSON・GitHub Pages 配信。
# 2026-12-16 17:11 の手動 results run #8 で判明：GitHub Actions からも
# boatrace.jp の結果ページ（HTML）が 403 で弾かれる（江戸川1Rで403が5回
# 連続し、残り13場も全て aborted_403、結果0件）。出走表・展示は boatcast
# （TSV）経由で届くため、前に「Actions なら boatrace.jp に届く」と言った
# のは見落としだった。結果ページは HTML 経路では取れない。
# そこで結果取得は Open API を主経路にする。1日1ファイル・全24場。
# boatrace.jp HTML はフォールバックに残す（Open API が取れないときだけ）。
OPEN_API_BASE = "https://boatraceopenapi.github.io/api/v1"
OPEN_API_ARCHIVE_BASE = "https://boatraceopenapi.github.io/api-archive/v1"
OPEN_API_V1_SINCE = "2025-01-01"        # v1 本体は 2025-01-01〜現在
OPEN_API_ARCHIVE_SINCE = "2020-01-01"   # アーカイブは 2020-01-01〜2024-12-31

# 決まり手の正規形（日本語）。parse_kimarite_html / KIMARITE_MAP と同じ集合。
KIMARITE_SET = {"逃げ", "差し", "まくり", "まくり差し", "抜き", "恵まれ"}

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
}

SLEEP_SEC = 2.0          # 取得間隔（タクティスの HISTORY_SLEEP_SEC と同じ）
MAX_RETRIES = 3          # fetchのリトライ回数（初回＋3回＝最大4回試行）
RETRY_SLEEP_SEC = 2.0    # リトライ間隔
ABORT_403_THRESHOLD = 5  # 403がこの回数連続したら残りの取得を打ち切る

# 3連単オッズ（odds3tページ）の取得窓と更新間隔（2026-12-17、修正6件目）。
# Boatrace Open API には事前オッズが無い（結果の払戻のみ）ため、boatrace.jp の
# odds3t ページから取る。結果ページは Actions から 403 だが、オッズページは
# 2026-12-17 に VM から HTTP 200 で取得できることを確認済み（odds3tf は
# URL誤りで「システムエラー」ページになるため odds3t を使う）。
# 期待値（確率×オッズ）で買い目を並べ替えるための入力。シムの確率計算は変えない。
ODDS_WINDOW_MIN = 60       # 締切この分数以内のレースをオッズ取得の対象にする
ODDS_REFRESH_MIN = 10      # 締切10分より前の更新間隔（分）
ODDS_REFRESH_NEAR_MIN = 2  # 締切10分以内の更新間隔（分。締切直前の変動に追従）
ODDS_MIN_COMBOS = 50       # パース結果の最低組み合わせ数（欠場で60通りになるため50）

DATA_DIR = "data"
OUTPUT_FILE = os.path.join(DATA_DIR, "races_today.json")
DIAG_FILE = os.path.join(DATA_DIR, "pipeline_diag.json")

JCD_NAME = {
    "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島",
    "05": "多摩川", "06": "浜名湖", "07": "蒲郡", "08": "常滑",
    "09": "津", "10": "三国", "11": "びわこ", "12": "住之江",
    "13": "尼崎", "14": "鳴門", "15": "丸亀", "16": "児島",
    "17": "宮島", "18": "徳山", "19": "下関", "20": "若松",
    "21": "芦屋", "22": "福岡", "23": "唐津", "24": "大村",
}

# 風向アイコンのクラス is-windN（1〜16）→ 方位。1=北から時計回りに22.5°刻み。
# is-wind15 が M1 の「北西」と一致することからこの対応を採用（要・別ソースでの再確認）。
WIND_DIR_MAP = {
    1: "北", 2: "北北東", 3: "北東", 4: "東北東", 5: "東", 6: "東南東",
    7: "南東", 8: "南南東", 9: "南", 10: "南南西", 11: "南西", 12: "西南西",
    13: "西", 14: "西北西", 15: "北西", 16: "北北西",
}

# 全角→半角（数字・英字・スペース）の変換表
_FW = str.maketrans("０１２３４５６７８９ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺａｂｃｄｅｆｇｈｉｊｋｌｍｎｏｐｑｒｓｔｕｖｗｘｙｚ　",
                    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz ")
_FW_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")


def norm_text(s):
    """全角英数字・全角スペースを半角にし、空白を1つに畳む。"""
    if s is None:
        return ""
    return re.sub(r"\s+", " ", s.translate(_FW)).strip()


def norm_digits(s):
    if s is None:
        return ""
    return s.translate(_FW_DIGITS).strip()


def norm_tilt(v):
    """チルト：0.0 は標準（M1では null として記録する）ので None にする。"""
    if v is None or v == 0.0:
        return None
    return v


def parse_float(s):
    if s is None:
        return None
    # "+ 0.0" のような符号＋空白つき数値もあるため空白を除いてから変換する
    s = norm_text(str(s)).replace(",", "").replace(" ", "")
    if s in ("", "-", "--", "-.--", "--.-", "-.-"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def parse_int(s):
    v = parse_float(s)
    return None if v is None else int(v)


# ---------------------------------------------------------------------------
# 取得まわり（タクティスと同型の守り）
# ---------------------------------------------------------------------------

class FetchState:
    """403連続回数と打ち切り状態を、1回の実行全体で共有する。"""

    def __init__(self):
        self.consecutive_403 = 0
        self.aborted = False
        # Open API の日次ファイル（date_str -> dict。取れなければ None）。
        # 1回の実行で全場・全レースが同じファイルを共有する。
        self.open_api_cache = {}


def _is_403(exc):
    resp = getattr(exc, "response", None)
    if resp is not None and getattr(resp, "status_code", None) == 403:
        return True
    return "403" in str(exc) or "Access Denied" in str(exc)


def fetch_html(url, state, timeout=20):
    """HTMLを1ページ取得する。リトライ3回・間隔2秒。

    戻り値: (text, http_status)。取得できなかった場合は例外を投げる。
    403が ABORT_403_THRESHOLD 回連続したら FetchAborted を投げ、
    呼び出し側は残りの取得を打ち切る。
    """
    last_exc = None
    for attempt in range(MAX_RETRIES + 1):
        if state.aborted:
            raise FetchAborted("403連続のため打ち切り済み")
        try:
            resp = requests.get(url, headers=HEADERS, timeout=timeout)
            if resp.status_code == 403:
                raise requests.HTTPError("403", response=resp)
            resp.raise_for_status()
            state.consecutive_403 = 0
            return resp.text, resp.status_code
        except Exception as e:  # noqa: BLE001 - リトライ対象を広く取る
            last_exc = e
            if _is_403(e):
                # Akamai の Access Denied ページ（本文に 403 が無くても）は
                # HTMLとして200で返ることがあるため、本文でも判定する
                pass
            if attempt < MAX_RETRIES:
                time.sleep(RETRY_SLEEP_SEC)
    # リトライを使い切った
    if _is_403(last_exc):
        state.consecutive_403 += 1
        if state.consecutive_403 >= ABORT_403_THRESHOLD:
            state.aborted = True
            raise FetchAborted(
                f"403が{ABORT_403_THRESHOLD}回連続したため残りの取得を打ち切る"
            )
    raise last_exc


class FetchAborted(Exception):
    pass


def fetch_text(url, state, timeout=20):
    """boatcast TSV など、テキストファイルを1つ取得する。HTMLと同じ守り。

    TSVはUTF-8で配信されているが、Content-Typeにcharsetが無く
    requests の自動判定が誤る（日本語が文字化けする）ため、
    生バイトからUTF-8として明示的にデコードする（ダメならShift_JIS）。
    """
    last_exc = None
    for attempt in range(MAX_RETRIES + 1):
        if state.aborted:
            raise FetchAborted("403連続のため打ち切り済み")
        try:
            resp = requests.get(url, headers=HEADERS, timeout=timeout)
            if resp.status_code == 403:
                raise requests.HTTPError("403", response=resp)
            resp.raise_for_status()
            state.consecutive_403 = 0
            raw = resp.content
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                text = raw.decode("shift_jis", errors="replace")
            return text, resp.status_code
        except Exception as e:  # noqa: BLE001 - リトライ対象を広く取る
            last_exc = e
            if attempt < MAX_RETRIES:
                time.sleep(RETRY_SLEEP_SEC)
    if _is_403(last_exc):
        state.consecutive_403 += 1
        if state.consecutive_403 >= ABORT_403_THRESHOLD:
            state.aborted = True
            raise FetchAborted(
                f"403が{ABORT_403_THRESHOLD}回連続したため残りの取得を打ち切る"
            )
    raise last_exc


def is_access_denied_page(html):
    return bool(html) and ("Access Denied" in html and "errors.edgesuite.net" in html)


def fetch_race_page(url, state):
    """レース系ページの取得。Akamai の Access Denied ページは403扱いにする。"""
    last_exc = None
    for attempt in range(MAX_RETRIES + 1):
        if state.aborted:
            raise FetchAborted("403連続のため打ち切り済み")
        try:
            text, status = fetch_html(url, state)
            if is_access_denied_page(text):
                raise requests.HTTPError("403 (Access Denied page)")
            return text, status
        except FetchAborted:
            raise
        except Exception as e:  # noqa: BLE001
            last_exc = e
            if attempt < MAX_RETRIES:
                time.sleep(RETRY_SLEEP_SEC)
    if _is_403(last_exc) or (last_exc and "Access Denied" in str(last_exc)):
        state.consecutive_403 += 1
        if state.consecutive_403 >= ABORT_403_THRESHOLD:
            state.aborted = True
            raise FetchAborted(
                f"403が{ABORT_403_THRESHOLD}回連続したため残りの取得を打ち切る"
            )
    raise last_exc


# ---------------------------------------------------------------------------
# スケジュール・開催一覧
# ---------------------------------------------------------------------------

def fetch_schedule(target_date, state):
    """月間スケジュール（boatrace.jp）から target_date の開催場 jcd 一覧を返す。

    ページは地区別5テーブル・行順が jcd 順（画像 text_place1_XX.png で確認）。
    ヘッダの日付列は「27 金」〜「3 日」の約5週間分で、月またぎを含む。
    「N月のスケジュール」の見出し月から1日の列を特定して列→日付を決める。
    表示範囲外の日付は [] を返す（その場合は boatcast 開催一覧を試すこと）。
    """
    html, _ = fetch_html(BASE_SCHEDULE, state)
    soup = BeautifulSoup(html, "lxml")
    m = re.search(r"(\d+)月のスケジュール", soup.get_text(" ", strip=True))
    if not m:
        raise ValueError("月間スケジュールから表示月が読めなかった")
    shown_month = int(m.group(1))
    # 表示月の年を決める：今日に最も近いその月（12月表示を12月に見るのが普通）
    today = datetime.datetime.now(JST).date()
    year = today.year
    if shown_month < today.month - 1:
        year = today.year + 1
    elif shown_month > today.month + 1:
        year = today.year - 1
    anchor = datetime.date(year, shown_month, 1)
    # 曜日の日本語表記
    wd_jp = ["月", "火", "水", "木", "金", "土", "日"]

    venues = []
    for table in soup.find_all("table", class_="is-spritedNone1"):
        rows = table.find_all("tr")
        if not rows:
            continue
        header = [c.get_text(" ", strip=True) for c in rows[0].find_all(["td", "th"])]
        # header[0] は「ボートレース場」、以降が日付列
        col_dates = []
        for h in header[1:]:
            mm = re.match(r"(\d+)\s*([月火水木金土日])", h)
            if not mm:
                col_dates.append(None)
                continue
            day = int(mm.group(1))
            wd = mm.group(2)
            # anchor（1日）の前後で日付を決める：1日の列を探してオフセット計算
            col_dates.append((day, wd))
        # 1日の列（曜日が anchor の曜日と一致するもの）を探す
        anchor_col = None
        for i, (day, wd) in enumerate(col_dates):
            if day == 1 and wd == wd_jp[anchor.weekday()]:
                anchor_col = i
                break
        if anchor_col is None:
            continue
        target_col = None
        for i, (day, wd) in enumerate(col_dates):
            d = anchor + datetime.timedelta(days=i - anchor_col)
            if d == target_date:
                target_col = i
                break
        if target_col is None:
            continue
        for tr in rows[1:]:
            img = tr.find("img", src=re.compile(r"text_place1_(\d+)\.png"))
            if not img:
                continue
            jm = re.search(r"text_place1_(\d+)\.png", img["src"])
            jcd = jm.group(1)
            cells = tr.find_all(["td", "th"])
            # cells[0] は場名画像。日付セルは colspan 付き（複数日にまたがる開催は
            # 1つのセルが複数列を占める）ため、位置インデックスでは読めない。
            # 列を colspan 分ずつ進めながら、target_col を含むセルを探す。
            # 開催中のセルは is-gradeColor* クラスを持つ（タイトル無しの継続セルも含む）。
            # 開催なしのセルはクラス無し・中身は &nbsp; のみ。
            col = 0  # 日付列の通し番号（0 = header[1] の列）
            holding = False
            for cell in cells[1:]:
                span = int(cell.get("colspan", 1))
                if col <= target_col < col + span:
                    cls = " ".join(cell.get("class", []))
                    if "is-gradeColor" in cls or cell.get_text(" ", strip=True):
                        holding = True
                    break
                col += span
            if holding:
                venues.append(jcd)
    return sorted(set(venues))


# boatcast 開催一覧の RaceGrade → 表示用グレード（"IP" は一般）。
# 未知のコードが来ても表示が消えないよう、変換表に無いものは生値を返す。
GRADE_LABEL = {"IP": "一般", "G1": "G1", "G2": "G2", "G3": "G3", "SG": "SG"}


def fetch_holding_list(date, state):
    """boatcast の当日開催一覧JSON（公式SPAと同じデータ）を取得する。

    戻り値: {jcd: {"title": 開催タイトル, "daily_title": "3日目",
    "grade": "一般"/"G1"/"G2"/"G3"/"SG", "nighter": "D"/"M"/"N",
    "deadlines": ["15:21", ...], "race_titles": [...], "entry_fixed": [...]}}}
    取得できない場合は {} を返す（呼び出し側はHTMLにフォールバックする）。
    RaceGrade は "IP"（一般）/"G1"/"G2"/"G3"/"SG"。
    NighterFlag は "D"（デイ）/"M"（モーニング）/"N"（ナイター）。
    """
    url = f"{BASE_BOATCAST}/api_txt/getHoldingList2_{date.strftime('%Y%m%d')}.json"
    try:
        text, _ = fetch_text(url, state)
        data = json.loads(text)
    except Exception as e:  # noqa: BLE001 - フォールバック前提のため握る
        print(f"  holding list fetch failed: {e}")
        return {}
    if data.get("res_cd") != 0:
        return {}
    out = {}
    for v in data.get("return_info", []):
        jcd = v.get("RaceStudiumNo")
        if not jcd:
            continue
        grade_raw = norm_text(v.get("RaceGrade", ""))
        # DailyTitle は "初　日" のように全角スペースが入ることがある
        #（NFKC では半角スペースに変わるだけで残る）ため、空白を除いておく。
        daily = re.sub(r"\s+", "", norm_text(v.get("DailyTitle", "")))
        out[jcd] = {
            "title": norm_text(v.get("HoldingTitle", "")),
            "daily_title": daily,
            "grade": GRADE_LABEL.get(grade_raw, grade_raw),
            "nighter": norm_text(v.get("NighterFlag", "")),
            "deadlines": [norm_text(x) for x in v.get("DeadlineTimeAll", [])],
            "race_titles": [norm_text(x) for x in v.get("RaceTitleAll", [])],
            "entry_fixed": [norm_text(x) for x in v.get("EntryFixedAll", [])],
        }
    return out


# ---------------------------------------------------------------------------
# パース：出走表
# ---------------------------------------------------------------------------

def _find_racelist_table(soup):
    for t in soup.find_all("table"):
        if t.find("th", string=re.compile("ボートレーサー")):
            return t
    return None


def _find_deadline_table(soup):
    for t in soup.find_all("table"):
        rows = t.find_all("tr")
        if len(rows) >= 2:
            first = [c.get_text(" ", strip=True) for c in rows[0].find_all(["td", "th"])]
            second = [c.get_text(" ", strip=True) for c in rows[1].find_all(["td", "th"])]
            if first and first[0] == "レース" and second and second[0] == "締切予定時刻":
                return t
    return None


def parse_deadlines(soup):
    """締切予定時刻テーブルから {rno: "HH:MM"} を返す。"""
    out = {}
    t = _find_deadline_table(soup)
    if not t:
        return out
    rows = t.find_all("tr")
    heads = [c.get_text(" ", strip=True) for c in rows[0].find_all(["td", "th"])]
    vals = [c.get_text(" ", strip=True) for c in rows[1].find_all(["td", "th"])]
    for h, v in zip(heads[1:], vals[1:]):
        m = re.match(r"(\d+)R", h)
        if m and re.match(r"\d{1,2}:\d{2}", v):
            out[int(m.group(1))] = v
    return out


def grade_from_title(title, fixed_entry):
    """レースタイトル文字列から M1 の grade 表記を作る。

    - 「予選」→「予選」/「予選選抜」→「予選選抜」
    - 「準優」を含む→「準優勝戦」/「優勝戦」を含む→「優勝戦」
      （「準優勝戦」は「優勝戦」を部分文字列に含むため、準優の判定を
      先にする。逆の順序だと準優勝戦が優勝戦に誤分類される
      ――2026-12-31の調査で学習記録2,507件中108件がこの誤分類だった）
    - 「特賞」を含む→「予選」（特賞レースは予選の一種として扱う）
    - それ以外の固有タイトル（丸亀の「かけうどん６」等）→「予選・企画」
    - 進入固定なら末尾に「（進入固定）」を付ける
    """
    t = norm_text(title)
    if "準優勝戦" in t or "準優" in t:
        grade = "準優勝戦"
    elif "優勝戦" in t:
        grade = "優勝戦"
    elif t.startswith("予選選抜"):
        grade = "予選選抜"
    elif t.startswith("予選"):
        grade = "予選"
    elif "特賞" in t:
        grade = "予選"
    elif t == "":
        grade = "予選"
    else:
        grade = "予選・企画"
    if fixed_entry:
        grade += "（進入固定）"
    return grade


def parse_racelist_html(html, jcd, rno):
    """出走表ページ1レース分をパースする。M1のレーススキーマの骨格を返す。

    戻り値: race dict（boats・deadline・distance・grade・fixed_entry・
    venue_title・day_label を含む。exhibition/result/weather は None で初期化）
    ページに「データがありません。」があれば None を返す（開催なし・未発表）。
    """
    if "データがありません" in html:
        return None
    soup = BeautifulSoup(html, "lxml")
    # タイトル・距離・進入固定（h3.title16_titleDetail__add2020）
    title_text = ""
    distance = 1800
    fixed_from_page = False
    h3 = soup.find("h3", class_="title16_titleDetail__add2020")
    if h3:
        raw = norm_text(h3.get_text(" ", strip=True))
        m = re.match(r"^(.*?)\s*(\d{3,4})m(?:\s*(進入固定))?$", raw)
        if m:
            title_text = m.group(1)
            distance = int(m.group(2))
            fixed_from_page = bool(m.group(3))
        else:
            title_text = raw
    # 開催タイトル・何日目
    venue_title = ""
    h2 = soup.find("h2", class_="heading2_titleName")
    if h2:
        venue_title = norm_text(h2.get_text(" ", strip=True))
    day_label = ""
    li = soup.find("li", class_="is-active2")
    if li:
        day_m = re.search(r"(初日|最終日|\d+日目)", norm_text(li.get_text(" ", strip=True)))
        if day_m:
            day_label = day_m.group(1)

    deadlines = parse_deadlines(soup)
    table = _find_racelist_table(soup)
    if table is None:
        raise ValueError("出走表テーブルが見つからなかった")
    rows = table.find_all("tr")
    # 先頭3行がヘッダ、以降6艇×4行
    body = rows[3:]
    if len(body) < 24:
        raise ValueError(f"出走表の行数が足りない（{len(body)}行）")
    boats = []
    for bi in range(6):
        r0, r1, r2, r3 = body[bi * 4: bi * 4 + 4]
        c0 = r0.find_all(["td", "th"])
        waku = parse_int(norm_digits(c0[0].get_text(" ", strip=True)))
        name_cell = norm_text(c0[2].get_text(" ", strip=True))
        # "3656 / B1 伯母 芳恒 東京/山梨 53歳/54.2kg"
        nm = re.match(
            r"(\d+)\s*/\s*([A-Z]\d)\s+(.+?)\s+(\S+)/\S+\s+(\d+)歳/([\d.]+)kg",
            name_cell,
        )
        if not nm:
            raise ValueError(f"選手セルが読めなかった: {name_cell!r}")
        racer_id = int(nm.group(1))
        grade = nm.group(2)
        name = re.sub(r"\s+", " ", nm.group(3)).strip()
        branch = nm.group(4)
        age = int(nm.group(5))
        weight = float(nm.group(6))
        fl = norm_text(c0[3].get_text(" ", strip=True))
        fm = re.match(r"F(\d+)\s+L(\d+)\s+([\d.]+|-)", fl)
        f_count = int(fm.group(1)) if fm else 0
        l_count = int(fm.group(2)) if fm else 0
        avg_st = None if (not fm or fm.group(3) == "-") else float(fm.group(3))

        def _rates(cell):
            parts = norm_text(cell.get_text(" ", strip=True)).split(" ")
            vals = [parse_float(p) for p in parts]
            return vals

        nat = _rates(c0[4])   # 勝率 2連率 3連率
        loc = _rates(c0[5])
        mot = _rates(c0[6])   # No 2連率 3連率
        boa = _rates(c0[7])
        # 今節成績：12スロット（6日×2）。rno行・コース行・ST行・着順行
        session = []
        rno_cells = r0.find_all(["td", "th"])[9:21]
        course_cells = r1.find_all(["td", "th"])[0:12]
        st_cells = r2.find_all(["td", "th"])[0:12]
        fin_cells = r3.find_all(["td", "th"])[0:12]
        for slot in range(12):
            rno_txt = norm_digits(rno_cells[slot].get_text(" ", strip=True)) if slot < len(rno_cells) else ""
            if not rno_txt:
                continue
            day = slot // 2 + 1
            course = parse_int(norm_digits(course_cells[slot].get_text(" ", strip=True))) if slot < len(course_cells) else None
            st = parse_float(st_cells[slot].get_text(" ", strip=True)) if slot < len(st_cells) else None
            fin = parse_int(norm_digits(fin_cells[slot].get_text(" ", strip=True))) if slot < len(fin_cells) else None
            if fin is None:
                continue
            session.append({
                "day": day,
                "rno": parse_int(rno_txt),
                "course": course,
                "st": st,
                "finish": fin,
            })
        boats.append({
            "waku": waku,
            "racer_id": racer_id,
            "name": name,
            "grade": grade,
            "branch": branch,
            "age": age,
            "weight": weight,
            "f": f_count,
            "l": l_count,
            "avg_st": avg_st,
            "win_rate": nat[0] if len(nat) > 0 else None,
            "local_win_rate": loc[0] if len(loc) > 0 else None,
            "motor_no": int(mot[0]) if mot and mot[0] is not None else None,
            "motor_quinella": mot[1] if len(mot) > 1 else None,
            "boat_no": int(boa[0]) if boa and boa[0] is not None else None,
            "boat_quinella": boa[1] if len(boa) > 1 else None,
            "session_results": session,
            "exhibition_time": None,
            "exhibition_st": None,
            "exhibition_f": False,
            "tilt": None,
        })
    boats.sort(key=lambda b: b["waku"])
    # 今節成績は前日までの分だけ採用する（M1の決定を踏襲）。
    # 出走表ページはライブで、当日（何日目か）の欄にはその日の既走レースが
    # 入ってしまう。レースごとに当日分の有無が変わるとスコアがぶれるため、
    # 当日分は一律に除く（当日分の取り込みはM4の検討事項）。
    current_day = None
    dm = re.match(r"(\d+)日目", day_label)
    if dm:
        current_day = int(dm.group(1))
    if current_day:
        for b in boats:
            b["session_results"] = [s for s in b["session_results"]
                                    if s["day"] < current_day]
    return {
        "rno": rno,
        "deadline": deadlines.get(rno),
        "distance": distance,
        "grade": title_text,          # 呼び出し側で grade_from_title に通す
        "fixed_entry": fixed_from_page,
        "entry": [1, 2, 3, 4, 5, 6],  # 枠なり既定。直前情報で更新する
        "boats": boats,
        "weather": None,
        "result": None,
        "prev_inside_win": False,
        "prev_big_payout": False,
        "night_temp_drop": False,
        "tide": None,
        "_venue_title": venue_title,  # 出力時に venue.title へ移す内部フィールド
        "_day_label": day_label,
        "_race_title": title_text,
    }


# ---------------------------------------------------------------------------
# パース：直前情報（TSV主経路・HTMLフォールバック）
# ---------------------------------------------------------------------------

def parse_weather_block(soup):
    """div.weather1 から気象をパースする。無ければ None。"""
    w = soup.find("div", class_="weather1")
    if not w:
        return None
    title_el = w.find("p", class_="weather1_title")
    asof = norm_text(title_el.get_text(" ", strip=True)) if title_el else ""
    out = {"temp": None, "condition": None, "wind_speed": None,
           "wind_dir": None, "water_temp": None, "wave": None, "_asof": asof}
    for unit in w.find_all("div", class_="weather1_bodyUnit"):
        classes = " ".join(unit.get("class", []))
        label = unit.find("div", class_="weather1_bodyUnitLabel")
        text = norm_text(label.get_text(" ", strip=True)) if label else ""
        img = unit.find("p", class_="weather1_bodyUnitImage")
        icon = " ".join(img.get("class", [])) if img else ""
        if "is-direction" in classes:
            m = re.search(r"([\d.]+)℃", text)
            out["temp"] = float(m.group(1)) if m else None
        elif "is-weather" in classes:
            out["condition"] = text or None
        elif "is-windDirection" in classes:
            m = re.search(r"is-wind(\d+)", icon)
            if m:
                out["wind_dir"] = WIND_DIR_MAP.get(int(m.group(1)))
        elif "is-wind" in classes:
            m = re.search(r"([\d.]+)m", text)
            out["wind_speed"] = int(float(m.group(1))) if m else None
        elif "is-waterTemperature" in classes:
            m = re.search(r"([\d.]+)℃", text)
            out["water_temp"] = float(m.group(1)) if m else None
        elif "is-wave" in classes:
            m = re.search(r"([\d.]+)cm", text)
            out["wave"] = int(float(m.group(1))) if m else None
    return out


def parse_beforeinfo_tsv(tkz_text, stt_text):
    """boatcast TSV（tkz＋stt）から直前情報をパースする。

    tkz: 1艇1行「氏名 展示タイム … 体重 … チルト」＋最終行にスタート展示
    stt: 1艇1行「枠 進入コース 氏名 … 展示ST F …」
    戻り値: {"boats": {waku: {exhibition_time, exhibition_st, exhibition_f,
    tilt, weight}}, "entry": [course順のwaku]}。未発表の項目は None。
    """
    boats = {}
    entry = None
    st_by_waku = {}
    trailing_entry = None
    if tkz_text:
        lines = tkz_text.replace("\r\n", "\n").split("\n")
        # "data=" の次の行がステータス行、その後6行が艇データ、最終行がスタート展示
        try:
            di = lines.index("data=")
        except ValueError:
            di = -1
        body = lines[di + 2: di + 2 + 6] if di >= 0 else []
        for i, line in enumerate(body):
            if not line.strip():
                continue
            f = line.split("\t")
            if len(f) < 7:
                continue
            name = norm_text(f[0])
            boats[i + 1] = {
                "name": name,
                "exhibition_time": parse_float(f[1]),
                "weight": parse_float(f[4]),
                "tilt": norm_tilt(parse_float(f[6])),
                "exhibition_st": None,
                "exhibition_f": False,
            }
        # 最終行（スタート展示）: (コース, ST, F) の3つ組が枠順に並ぶ。
        # 例：1Rの最終行「1 .12 | 2 .01 | 3 .04 | 4 .19 | 6 .21 | 5 .31」は
        # 5枠→6コース・6枠→5コースを表す。stt が取れなかった場合の予備。
        tail = lines[di + 2 + 6] if di >= 0 and len(lines) > di + 2 + 6 else ""
        st_by_waku = {}
        trailing_entry = None
        if tail.strip():
            parts = tail.split("\t")
            groups = [parts[i: i + 3] for i in range(0, len(parts) - 2, 3)]
            if len(groups) == 6:
                trailing_entry = [None] * 6
                for wi, g in enumerate(groups):
                    if len(g) < 2:
                        continue
                    course = parse_int(g[0])
                    st = parse_float(g[1])
                    is_f = (len(g) > 2 and g[2].strip() == "F")
                    if course and 1 <= course <= 6:
                        trailing_entry[course - 1] = wi + 1
                        st_by_waku[wi + 1] = {"exhibition_st": st,
                                              "exhibition_f": is_f}
    if stt_text:
        lines = stt_text.replace("\r\n", "\n").split("\n")
        try:
            di = lines.index("data=")
        except ValueError:
            di = -1
        body = lines[di + 2: di + 2 + 6] if di >= 0 else []
        course_to_waku = {}
        for line in body:
            if not line.strip():
                continue
            f = line.split("\t")
            if len(f) < 6:
                continue
            # stt の列は「コース 枠 氏名 … 展示ST F …」。
            # （2Rの検証で判明：1列目がコース、2列目が枠。逆に読むと進入がずれる）
            course = parse_int(f[0])
            waku = parse_int(f[1])
            st = parse_float(f[4])
            is_f = (len(f) > 5 and f[5].strip() == "F")
            if not waku:
                continue
            b = boats.setdefault(waku, {})
            b["exhibition_st"] = st
            b["exhibition_f"] = is_f
            if course:
                course_to_waku[course] = waku
        if course_to_waku and len(course_to_waku) == 6:
            entry = [course_to_waku[c] for c in range(1, 7)]
    if entry is None and trailing_entry and all(trailing_entry):
        # stt が取れなかった場合は tkz 最終行から進入とスタート展示を補う
        entry = trailing_entry
        for waku, v in st_by_waku.items():
            boats.setdefault(waku, {}).update(v)
    return {"boats": boats, "entry": entry}


def parse_beforeinfo_html(html):
    """直前情報ページ（HTML）から直前情報をパースする。TSVのフォールバック。"""
    if "データがありません" in html:
        return {"boats": {}, "entry": None, "weather": None}
    soup = BeautifulSoup(html, "lxml")
    boats = {}
    main = None
    for t in soup.find_all("table", class_="is-w748"):
        main = t
        break
    if main is not None:
        rows = main.find_all("tr")
        # 1艇4行：行0に枠・氏名・体重・展示タイム・チルト
        for gi in range(6):
            base = 2 + gi * 4
            if base >= len(rows):
                break
            cells = rows[base].find_all(["td", "th"])
            if len(cells) < 6:
                continue
            waku = parse_int(norm_digits(cells[0].get_text(" ", strip=True)))
            name = norm_text(cells[2].get_text(" ", strip=True))
            weight = parse_float(cells[3].get_text(" ", strip=True))
            exh = parse_float(cells[4].get_text(" ", strip=True))
            tilt = parse_float(cells[5].get_text(" ", strip=True))
            if waku:
                boats[waku] = {
                    "name": name,
                    "exhibition_time": exh,
                    "weight": weight,
                    "tilt": norm_tilt(tilt),
                    "exhibition_st": None,
                    "exhibition_f": False,
                }
    entry = None
    for t in soup.find_all("table", class_="is-w238"):
        # スタート展示テーブルは行がコース順（上から1コース）に並び、
        # 番号・艇画像の数字が枠を表す（2Rの検証で判明。番号をコースと読むとずれる）。
        course_to_waku = {}
        st_by_waku = {}
        for ci, tr in enumerate(
                [tr for tr in t.find_all("tr")
                 if tr.find("div", class_="table1_boatImage1")]):
            div = tr.find("div", class_="table1_boatImage1")
            num = div.find("span", class_="table1_boatImage1Number")
            img = div.find("img", src=re.compile(r"img_boat2_(\d+)\.png"))
            tm = div.find("span", class_="table1_boatImage1Time")
            if not (num and img and tm):
                continue
            wm = re.search(r"img_boat2_(\d+)\.png", img["src"])
            waku = int(wm.group(1)) if wm else parse_int(
                num.get_text(" ", strip=True))
            raw = norm_text(tm.get_text(" ", strip=True))
            is_f = raw.startswith("F")
            st = parse_float(raw.lstrip("F"))
            course = ci + 1
            if waku:
                course_to_waku[course] = waku
                st_by_waku[waku] = {"exhibition_st": st, "exhibition_f": is_f}
        if len(course_to_waku) == 6:
            entry = [course_to_waku[c] for c in range(1, 7)]
        for waku, v in st_by_waku.items():
            boats.setdefault(waku, {}).update(v)
        break
    weather = parse_weather_block(soup)
    return {"boats": boats, "entry": entry, "weather": weather}


def parse_hhmm(s):
    """\"HHMM\" 形式（例: \"2240\"）を \"HH:MM\" にする。無効なら None。"""
    if s is None:
        return None
    t = norm_text(str(s)).replace(":", "").replace(" ", "")
    if len(t) != 4 or not t.isdigit():
        return None
    hh, mm = int(t[:2]), int(t[2:])
    if hh > 23 or mm > 59:
        return None
    return f"{hh:02d}:{mm:02d}"


def tide_direction(deadline, tide_times):
    """締切時刻と満潮・干潮時刻から潮の向きを判定する。
    'toward_high'（満潮に向かう＝追い潮）/ 'toward_low'（干潮に向かう＝向かい潮）。
    満潮・干潮はその日のうちに交互に来るため、直近の次のイベントで決まる。
    判定できない場合は None（でっち上げない）。"""
    if not tide_times or not deadline:
        return None
    high = tide_times.get("high")
    low = tide_times.get("low")
    if not high or not low:
        return None
    try:
        hh, mm = high.split(":")
        h = int(hh) * 60 + int(mm)
        lh, lm = low.split(":")
        low_min = int(lh) * 60 + int(lm)
        dh, dm = deadline.split(":")
        d = int(dh) * 60 + int(dm)
        if not (0 <= int(hh) <= 23 and 0 <= int(mm) <= 59
                and 0 <= int(lh) <= 23 and 0 <= int(lm) <= 59
                and 0 <= int(dh) <= 23 and 0 <= int(dm) <= 59):
            return None
    except (ValueError, AttributeError):
        return None
    if h == low_min:
        return None
    if h < low_min:
        # 満潮→干潮の間は干潮に向かう、それ以外は満潮に向かう
        return "toward_low" if h <= d < low_min else "toward_high"
    # 干潮→満潮の間は満潮に向かう、それ以外は干潮に向かう
    return "toward_high" if low_min <= d < h else "toward_low"


def parse_sui_tsv(text):
    """水面気象TSVの1行目をパースする。潮位時刻つき。無効なら None。
    テスト用に fetch（通信）と分離してある。"""
    if not text:
        return None
    fields = text.replace("\r\n", "\n").split("\n")[0].split("\t")
    if len(fields) < 7:
        return None
    wind_raw = norm_text(fields[3])
    wind_dir = wind_raw.split("(")[0].strip() or None
    # TSV の風向欄は「北　　(向い風)」のように方位＋場別ラベルが付く。
    # ラベルはその場のコース向きを反映した真の分類（向い風/追い風）で、
    # 方位コードからの全国一律分類（index.html の windClassOf）と食い違う場が
    # ある（2026-12-17確認：鳴門は北西=追い風、浜名湖は北=追い風、江戸川は
    # 北=向い風、大村は南=追い風。方位分類ではそれぞれ向かい風/横風/横風/横風）。
    # ラベルがあれば wind_class として残し、シムはそれを優先する。
    # ラベルが無い場合（横風はラベル無しのことがある）は None で、シムは
    # 方位分類にフォールバックする。
    wind_class = None
    m = re.search(r"\(([^)]*)\)", wind_raw)
    if m:
        label = m.group(1).strip()
        if "向い" in label:
            wind_class = "head"
        elif "追い" in label:
            wind_class = "tail"
        elif "横" in label:
            wind_class = "cross"
    cond_code = parse_int(fields[1])
    tide_times = None
    if len(fields) >= 9:
        low = parse_hhmm(fields[7])
        high = parse_hhmm(fields[8])
        if low and high and low != high:
            tide_times = {"low": low, "high": high}
    return {
        "temp": parse_float(fields[5]),
        "condition": "晴" if cond_code == 1 else None,
        "wind_speed": parse_int(fields[2]),
        "wind_dir": wind_dir,
        "wind_class": wind_class,
        "water_temp": parse_float(fields[6]),
        "wave": parse_int(fields[4]),
        "tide_times": tide_times,
        "_sui_raw": text.strip().split("\n")[0],
    }


def fetch_sui_weather(jcd, date, state):
    """boatcast の水面気象TSV（場単位・最新値）を1つ取得する。

    形式: 時刻\\t天候コード\\t風速\\t風向（向い風/追い風）\\t波高\\t気温\\t水温\\t干潮\\t満潮
    末尾の2欄は干潮・満潮時刻（HHMM）。2026-12-16 に丸亀で検証済み：
    当日の TSV は 2240（干潮）/ 1601（満潮）で、丸亀ボートレース場の
    潮見表（干潮 22:40・満潮 16:10）と一致した（干潮は完全一致、
    満潮は数分の差。地点・モデルの違いの範囲内）。
    例: 2039\\t1\\t3\\t北　　(向い風)\\t3\\t+10.0\\t+16.0\\t2150\\t1518
    天候コードは 1=晴のみ確認済み（他は未解読のため condition=None）。
    取得できない場合は None（呼び出し側は気象なしで進む）。
    """
    url = (f"{BASE_BOATCAST}/m_txt/{jcd}/"
           f"bc_sui_{date.strftime('%Y%m%d')}_{jcd}.txt")
    try:
        text, _ = fetch_text(url, state)
    except Exception:  # noqa: BLE001 - 気象は任意項目のため握る
        return None
    return parse_sui_tsv(text)


def fetch_beforeinfo(jcd, date, rno, state):
    """直前情報を取得する。TSV（boatcast）を主経路、HTMLをフォールバックにする。

    戻り値: (parsed, source, http_status)
    parsed は parse_beforeinfo_tsv / parse_beforeinfo_html と同じ形。
    両方とも取れなければ例外を投げる。
    """
    hd = date.strftime("%Y%m%d")
    rr = f"{rno:02d}"
    tkz_url = f"{BASE_BOATCAST}/hp_txt/{jcd}/bc_j_tkz_{hd}_{jcd}_{rr}.txt"
    stt_url = f"{BASE_BOATCAST}/hp_txt/{jcd}/bc_j_stt_{hd}_{jcd}_{rr}.txt"
    last_exc = None
    try:
        tkz_text, _ = fetch_text(tkz_url, state)
        try:
            stt_text, _ = fetch_text(stt_url, state)
        except Exception as e:  # noqa: BLE001 - stt無しでもtkzだけで進む
            last_exc = e
            stt_text = None
        parsed = parse_beforeinfo_tsv(tkz_text, stt_text)
        if parsed["boats"]:
            # stt が取れなかった場合は、進入とスタート展示だけHTML版から補う。
            if not parsed.get("entry"):
                try:
                    url = f"{BASE_PC}/beforeinfo?rno={rno}&jcd={jcd}&hd={hd}"
                    html, _ = fetch_race_page(url, state)
                    hparsed = parse_beforeinfo_html(html)
                    if hparsed.get("entry"):
                        parsed["entry"] = hparsed["entry"]
                    for waku, hv in hparsed.get("boats", {}).items():
                        if waku in parsed["boats"]:
                            if hv.get("exhibition_st") is not None:
                                parsed["boats"][waku]["exhibition_st"] = hv["exhibition_st"]
                                parsed["boats"][waku]["exhibition_f"] = hv["exhibition_f"]
                    if hparsed.get("weather"):
                        parsed["weather"] = hparsed["weather"]
                except Exception:  # noqa: BLE001 - 補完失敗時はTSV分だけで進む
                    pass
            # TSVには気象が無いため、気象だけHTML版から補うのは別経路で行う。
            # ここでは気象なしで返し、呼び出し側でHTMLフォールバック時に上書きする。
            parsed.setdefault("weather", None)
            return parsed, "boatcast-tsv", 200
    except Exception as e:  # noqa: BLE001 - HTMLフォールバックへ
        last_exc = e
    # HTMLフォールバック
    url = f"{BASE_PC}/beforeinfo?rno={rno}&jcd={jcd}&hd={hd}"
    html, status = fetch_race_page(url, state)
    parsed = parse_beforeinfo_html(html)
    return parsed, "boatrace-html", status


# ---------------------------------------------------------------------------
# パース・取得：オリジナル展示（boatcast bc_oriten、2026-12-31・P1）
# 取得＋記録だけ。シムのスコア化はしない（次のステップ）。
# ---------------------------------------------------------------------------

def _norm_oriten_item(name):
    """オリ展の項目名を正規化する（「直　線」→「直線」、「一　周」→「一周」）。

    ファイルの項目名には全角スペースが入ることがある（直　線・一　周）。
    学習記録のキーとして使うため空白を除く。半周ラップ・まわり足はそのまま。
    """
    return norm_text(str(name)).replace(" ", "")


def parse_oriten_tsv(text):
    """boatcast のオリジナル展示 TSV（bc_oriten）をパースする。

    形式（2026-12-31 桐生1Rで実物確認）:
        data=
        1\\t3
        半周ラップ\\tまわり足\\t直　線
        1\\t野田　　昇吾\\t18.21\\t4.81\\t7.43
        ...（6艇分）
    1行目はステータス行「<status>\\t<項目数>」。status "1"＝計測あり、
    "2"＝計測できず（水面状況や再展示などで計測不可）。2行目が項目名。
    項目は場によって違う（桐生は半周ラップ／まわり足／直線、多くは
    一周／まわり足／直線、住之江・徳山は一周／まわり足の2項目）。
    項目名はファイルのものをそのまま（正規化だけして）使うため、
    場ごとの対応表は持たない。計測できなかった艇の値は「-」→ None。

    戻り値: {"status": "1", "items": [項目名...],
              "boats": {waku: {"name": 氏名, "values": {項目名: 値}}}}
    status "2" の場合は {"status": "2", "items": [], "boats": {}}。
    ファイル無し・形式が読めない場合は None。
    """
    if not text:
        return None
    lines = text.replace("\r\n", "\n").split("\n")
    try:
        di = lines.index("data=")
    except ValueError:
        return None
    body = lines[di + 1:]
    if len(body) < 2:
        return None
    status_fields = body[0].split("\t")
    status = (status_fields[0] or "").strip()
    if status == "2":
        # 計測できず（ファイルはある）。「無い」と区別して記録する。
        return {"status": "2", "items": [], "boats": {}}
    if status != "1":
        return None
    try:
        n_items = int((status_fields[1] or "0").strip())
    except ValueError:
        return None
    if n_items <= 0:
        return None
    items = [_norm_oriten_item(f) for f in body[1].split("\t")[:n_items]]
    items = [it for it in items if it]
    if len(items) != n_items:
        return None
    boats = {}
    for line in body[2:2 + 6]:
        if not line.strip():
            continue
        f = line.split("\t")
        if len(f) < 2 + n_items:
            continue
        waku = parse_int(f[0])
        if not waku:
            continue
        values = {}
        for i, item in enumerate(items):
            values[item] = parse_float(f[2 + i])
        boats[waku] = {"name": norm_text(f[1]), "values": values}
    if not boats:
        return None
    return {"status": "1", "items": items, "boats": boats}


def fetch_oriten(jcd, date, rno, state):
    """オリジナル展示 TSV（bc_oriten）を1レース分取得する。

    URL: {BASE_BOATCAST}/txt/{jcd}/bc_oriten_{YYYYMMDD}_{jcd}_{RR}.txt
    （2026-12-31 に boatcast の OriginalDisplayData.js から確認。
    /hp_txt/ ではなく /txt/{jcd}/ 配下。/hp_txt/ の bc_j_oriten は存在しない）。

    取得できない場合（ファイル無し＝403、未公開、計測不可の前の段階）は
    None を返す。オリ展は任意項目のため、失敗しても例外を投げない。
    【重要】fetch_text は使わない。fetch_text は 403 を連続カウントに
    入れ、5回連続でポーリング全体を打ち切る。オリ展が無い場（大村など）
    や未公開のレースでは毎回 403 になるため、fetch_text 経由だと
    ポーリングが止まってしまう。ここでは requests.get を直接呼び、
    state（連続403カウント・打ち切りフラグ）には一切触らない。
    """
    if state is not None and getattr(state, "aborted", False):
        # 403連続で打ち切り済みの場合は取りに行かない（無駄な取得をしない）。
        return None
    hd = date.strftime("%Y%m%d")
    rr = f"{rno:02d}"
    url = f"{BASE_BOATCAST}/txt/{jcd}/bc_oriten_{hd}_{jcd}_{rr}.txt"
    try:
        resp = requests.get(url, headers=HEADERS, timeout=20)
        if resp.status_code != 200:
            return None
        raw = resp.content
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            text = raw.decode("shift_jis", errors="replace")
        return parse_oriten_tsv(text)
    except Exception:  # noqa: BLE001 - オリ展は任意項目のため握る
        return None


def apply_oriten(race, parsed):
    """パース済みのオリ展をレースJSONに反映する。

    race["oriten_status"] に "1"（計測あり）／"2"（計測できず）を入れ、
    race["oriten_items"] に項目名を入れる。各艇には b["oriten"] として
    {項目名: 値} を入れる。氏名が食い違う艇は枠ずれの恐れがあるため
    その艇だけ更新しない（tkz と同じ守り）。parsed が None の場合は
    何もせず False を返す。戻り値：反映したかどうか。
    """
    if parsed is None:
        return False
    race["oriten_status"] = parsed["status"]
    race["oriten_items"] = list(parsed.get("items") or [])
    if parsed["status"] != "1":
        return True
    pb = parsed.get("boats", {})
    for b in race.get("boats", []):
        p = pb.get(b["waku"], {})
        if p.get("name") and p["name"] != b["name"]:
            continue
        if p.get("values"):
            b["oriten"] = dict(p["values"])
    return True


# ---------------------------------------------------------------------------
# パース・取得：3連単オッズ（2026-12-17、修正6件目）
# ---------------------------------------------------------------------------

def parse_trifecta_odds_html(html):
    """boatrace.jp の3連単オッズページ（odds3t）をパースする。

    戻り値: {組合せ "1-2-3": オッズ(float)}。120通り（欠場時は60通り）。
    システムエラーページ・オッズ表が無い・組み合わせ数が少なすぎる場合は None。

    表の構造（2026-12-17、江戸川6Rで確認）:
    - thead に1着艇（1〜6号艇）が6グループ並ぶ。
    - tbody は20行。1行は6グループ分で、各グループは (2着艇, 3着艇, オッズ)
      の3セル。ただし2着艇のセルは rowspan=4 のため、4行に1回しか現れない
      （現れない行は (3着艇, オッズ) の2セルだけ）。
    - 1着艇はグループの位置（0〜5 → 1〜6号艇）で決まる。
    - オッズが「-」など数値でない組み合わせ（欠場艇絡み）は飛ばす。
    """
    if not html or "オッズ（3連単）" not in html:
        return None
    soup = BeautifulSoup(html, "html.parser")
    odds = {}
    second = {}  # グループ -> 現在の2着艇（rowspanの持ち越し）
    for table in soup.find_all("table"):
        tbody = table.find("tbody")
        if tbody is None:
            continue
        rows = tbody.find_all("tr")
        if len(rows) < 20:
            continue
        if not table.find("td", class_="oddsPoint"):
            continue
        for row in rows:
            cells = [norm_text(c.get_text(" ", strip=True))
                     for c in row.find_all(["td", "th"])]
            if len(cells) == 18:
                # 2着艇あり（4行に1回）
                for g in range(6):
                    b2, b3, o = cells[g * 3], cells[g * 3 + 1], cells[g * 3 + 2]
                    second[g] = b2
                    ov = parse_float(o)
                    if ov is not None:
                        odds[f"{g + 1}-{b2}-{b3}"] = ov
            elif len(cells) == 12:
                # 2着艇は持ち越し
                for g in range(6):
                    b3, o = cells[g * 2], cells[g * 2 + 1]
                    b2 = second.get(g)
                    if b2 is None:
                        continue
                    ov = parse_float(o)
                    if ov is not None:
                        odds[f"{g + 1}-{b2}-{b3}"] = ov
            # それ以外の行は無視
        break
    if len(odds) < ODDS_MIN_COMBOS:
        return None
    # 検証：同じ艇の重複が無いこと（キーの紐付けミスは全損につながるため）
    for combo in odds:
        parts = combo.split("-")
        if len(parts) != 3 or len(set(parts)) != 3:
            return None
    return odds


def fetch_trifecta_odds(jcd, date, rno, state):
    """3連単オッズを1レース分取得する。戻り値: {組合せ: オッズ}。
    取れなければ None（呼び出し側は前回値を保持する）。
    Open APIには事前オッズが無いため boatrace.jp の odds3t ページを使う。
    403が連続した場合は FetchAborted を投げ、呼び出し側は残りを打ち切る。
    """
    hd = date.strftime("%Y%m%d")
    url = f"{BASE_PC}/odds3t?rno={rno}&jcd={jcd}&hd={hd}"
    try:
        html, _status = fetch_race_page(url, state)
    except FetchAborted:
        raise
    except Exception:
        return None
    try:
        return parse_trifecta_odds_html(html)
    except Exception:
        return None


# ---------------------------------------------------------------------------
# パース：結果
# ---------------------------------------------------------------------------

# 決まり手の正規形（日本語）。tools/parse_raceresult.py の KIMARITE_MAP
# のキーと同じ集合。学習レコード・アプリ表示では日本語のまま使う
#（M1 レコードの result.kimarite が「抜き」など日本語のため）。
# parse_raceresult.py 側は同じ値を英字コードに写しているが、学習・表示
# では日本語がそのまま読めて集計しやすいためこちらを正とする。
# 値がこの集合に無い文字列の場合は「その他」に寄せる。
KIMARITE_JA = {"逃げ", "差し", "まくり", "まくり差し", "抜き", "恵まれ"}


def parse_kimarite_html(soup):
    """結果ページから決まり手を1つ取り出す。無ければ None。
    tools/parse_raceresult.py（lxml版）と同じ探し方：先頭行に「決まり手」
    を含むテーブルを探し、ヘッダー以外の最初のセルを取る。"""
    for table in soup.find_all("table"):
        rows = table.find_all("tr")
        if not rows:
            continue
        header = [norm_text(c.get_text(" ", strip=True))
                  for c in rows[0].find_all(["td", "th"])]
        if not any("決まり手" in c for c in header):
            continue
        for tr in rows[1:]:
            for cell in tr.find_all(["td", "th"]):
                text = norm_text(cell.get_text(" ", strip=True))
                if text and text != "決まり手":
                    return text if text in KIMARITE_JA else "その他"
        return None
    return None


def fetch_openapi_day(date_str, state):
    """Open API の日次ファイル（全24場・1日分）を1回だけ取って state に
    キャッシュする。戻り値: 日次JSONの dict。取れなければ None。
    1回の実行（＝1プロセス）で全場・全レースが同じファイルを共有するため、
    ポーリングの各 tick でも1回だけの取得で済む。
    Open API は GitHub Pages 配信のため、ここの失敗は boatrace.jp の
    403連続カウント（state.consecutive_403）には入れない。"""
    if date_str in state.open_api_cache:
        return state.open_api_cache[date_str]
    data = None
    ymd = date_str.replace("-", "")
    if date_str >= OPEN_API_V1_SINCE:
        url = f"{OPEN_API_BASE}/{date_str[:4]}/{ymd}.json"
    elif date_str >= OPEN_API_ARCHIVE_SINCE:
        url = f"{OPEN_API_ARCHIVE_BASE}/{date_str[:4]}/{ymd}.json"
    else:
        state.open_api_cache[date_str] = None
        return None
    last_exc = None
    for attempt in range(3):
        try:
            resp = requests.get(url, headers=HEADERS, timeout=30)
            if resp.status_code == 404:
                # 対象日が範囲外（まだ配信されていない等）。フォールバックへ。
                break
            resp.raise_for_status()
            data = resp.json()
            break
        except Exception as e:  # noqa: BLE001
            last_exc = e
            if attempt < 2:
                time.sleep(RETRY_SLEEP_SEC)
    if data is None and last_exc is not None:
        print(f"  openapi day fetch failed ({date_str}): {last_exc}")
    state.open_api_cache[date_str] = data
    return data


def parse_openapi_result(api_result):
    """Open API の result をアプリの result 形式に変換する。
    戻り値: {finish, trifecta, payout, kimarite, weather, start_times}。
    start_times は艇番順（1〜6）の本番STリスト。フライング等で ST が無い
    艇は null（2026-12-31：学習記録の start_times は常に null だったため、
    Open API の start_timing を入れる）。
    未終了（全艇の place_number が null）の場合は None。
    finish は place_number 順の艇番（entry_number）リスト。アプリの finish・
    trifecta は艇番で統一されている（公式の結果表の「枠」欄も艇番で、
    HTML パーサーも同じ欄を読む）。前付けでコースと艇番が違うレースでも、
    艇番で揃える。着順が付かない艇（フライング place=16、失格 place=7/9/10
    等、place が null）は末尾に回す。艇番は常に 1〜6 の順列になるため、
    末尾回しでも順列は崩れない。"""
    if not api_result:
        return None
    racers = api_result.get("racers") or {}
    if not racers:
        return None
    # 未終了：全艇の place_number が null
    if all((r or {}).get("place_number") is None for r in racers.values()):
        return None
    valid = []   # (place, entry)
    others = []  # (place_key, entry)
    for key, r in racers.items():
        r = r or {}
        place = r.get("place_number")
        entry = r.get("entry_number")
        if not isinstance(entry, int):
            try:
                entry = int(key)
            except (TypeError, ValueError):
                continue
        if isinstance(place, int) and 1 <= place <= 6:
            valid.append((place, entry))
        else:
            # place が null の艇は最後尾扱い（place_key=99）。
            place_key = place if isinstance(place, int) else 99
            others.append((place_key, entry))
    valid.sort(key=lambda x: x[0])
    finish = [e for _, e in valid]
    others.sort(key=lambda x: (x[0], x[1]))
    finish.extend(e for _, e in others)
    if len(finish) != 6 or sorted(finish) != [1, 2, 3, 4, 5, 6]:
        # 艇数が6でない等、想定外の形。でっち上げず None を返す。
        return None
    tri_list = (api_result.get("payouts") or {}).get("trifecta") or []
    tri = tri_list[0] if tri_list else {}
    trifecta = tri.get("combination")
    payout = tri.get("amount")
    kimarite = api_result.get("technique_number_source")
    if kimarite is not None and kimarite not in KIMARITE_SET:
        kimarite = "その他"
    weather = {
        "temp": api_result.get("air_temperature"),
        "condition": api_result.get("weather_number_source"),
        "wind_speed": api_result.get("wind_speed"),
        "wind_dir": api_result.get("wind_direction_number_source"),
        "water_temp": api_result.get("water_temperature"),
        "wave": api_result.get("wave_height"),
        "_asof": "",
    }
    # 本番ST（2026-12-31）：艇番順（1〜6）のリスト。キーと entry_number が
    # 食い違う場合に備え entry_number で引く。ST が無い艇は null。
    st_by_entry = {}
    for key, r in racers.items():
        r = r or {}
        entry = r.get("entry_number")
        if not isinstance(entry, int):
            try:
                entry = int(key)
            except (TypeError, ValueError):
                continue
        st = r.get("start_timing")
        st_by_entry[entry] = st if isinstance(st, (int, float)) else None
    start_times = [st_by_entry.get(e) for e in range(1, 7)]
    return {"finish": finish, "trifecta": trifecta, "payout": payout,
            "kimarite": kimarite, "weather": weather,
            "start_times": start_times}


def parse_raceresult_html(html):
    """結果ページをパースする。戻り値: {finish, trifecta, payout, kimarite, weather}。"""
    if "データがありません" in html:
        return None
    soup = BeautifulSoup(html, "lxml")
    tables = soup.find_all("table", class_="is-w495")
    if len(tables) < 3:
        raise ValueError("結果テーブルが見つからなかった")
    # 着順テーブル
    finish = []
    for tr in tables[0].find_all("tr")[1:]:
        cells = [c.get_text(" ", strip=True) for c in tr.find_all(["td", "th"])]
        if len(cells) >= 2:
            waku = parse_int(norm_digits(cells[1]))
            if waku:
                finish.append(waku)
    if len(finish) != 6:
        raise ValueError(f"着順が6艇分読めなかった（{len(finish)}艇）")
    # 払戻テーブル（3番目の is-w495）
    trifecta = None
    payout = None
    for tr in tables[2].find_all("tr"):
        cells = [c.get_text(" ", strip=True) for c in tr.find_all(["td", "th"])]
        if len(cells) >= 3 and norm_text(cells[0]) == "3連単":
            trifecta = norm_text(cells[1]).replace(" ", "")
            payout = parse_int(cells[2].replace("¥", "").replace(",", ""))
            break
    weather = parse_weather_block(soup)
    kimarite = parse_kimarite_html(soup)
    return {"finish": finish, "trifecta": trifecta, "payout": payout,
            "kimarite": kimarite, "weather": weather}


# ---------------------------------------------------------------------------
# 安全弁・前回値保持・診断
# ---------------------------------------------------------------------------

def validate_race_data(race):
    """安全弁。戻り値: (ok, problems)。

    - 6艇そろっているか、登録番号が数値か → 通らなければレース全体が無効
    - 展示タイムが 6.0〜7.5 の範囲内か → 外れていれば展示を null にする
    - 結果が1〜6の順列か、3連単が着順上位3艇と一致するか → 外れていれば結果を null にする
    通らない項目は「未取得」として明示し、デフォルト値を実測のように扱わない。
    """
    problems = []
    boats = race.get("boats", [])
    if len(boats) != 6:
        problems.append(f"艇数が6ではない（{len(boats)}艇）")
        return False, problems
    for b in boats:
        rid = b.get("racer_id")
        if not isinstance(rid, int) or rid <= 0:
            problems.append(f"枠{b.get('waku')}の登録番号が不正（{rid!r}）")
        if not b.get("name"):
            problems.append(f"枠{b.get('waku')}の選手名が空")
        wr = b.get("win_rate")
        if wr is not None and not (0.0 <= wr <= 10.0):
            problems.append(f"枠{b.get('waku')}の全国勝率が範囲外（{wr}）")
        et = b.get("exhibition_time")
        if et is not None and not (6.0 <= et <= 7.5):
            problems.append(f"枠{b.get('waku')}の展示タイムが範囲外（{et}）")
    if problems:
        return False, problems
    return True, problems


def sanitize_exhibition(race):
    """展示タイムの範囲外チェック：外れている艇の展示を null にする。"""
    for b in race.get("boats", []):
        et = b.get("exhibition_time")
        if et is not None and not (6.0 <= et <= 7.5):
            b["exhibition_time"] = None
            b["exhibition_st"] = None
            b["exhibition_f"] = False


def sanitize_result(race):
    """結果の整合チェック：着順が1〜6の順列でなければ結果を null にする。"""
    res = race.get("result")
    if not res:
        return
    fin = res.get("finish") or []
    if sorted(fin) != [1, 2, 3, 4, 5, 6]:
        race["result"] = None
        return
    tri = res.get("trifecta")
    expect = "-".join(str(x) for x in fin[:3])
    if tri and tri != expect:
        race["result"] = None
        return
    if res.get("payout") is not None and res["payout"] <= 0:
        race["result"] = None


def _venue_output_path(out_dir, jcd):
    return os.path.join(out_dir, f"races_today_{jcd}.json")


def load_previous_races(out_dir, date_str, jcd):
    """前回の出力JSONから同日・同場のレースを {rno: race} で返す。
    場別ファイル races_today_{jcd}.json を優先し、無ければ旧来の
    races_today.json（venue.jcd が一致する場合のみ）を読む。"""
    for path in (_venue_output_path(out_dir, jcd),
                 os.path.join(out_dir, "races_today.json")):
        try:
            with open(path, encoding="utf-8") as f:
                prev = json.load(f)
        except (OSError, ValueError):
            continue
        if prev.get("date") != date_str:
            continue
        venue = prev.get("venue") or {}
        if venue.get("jcd") != jcd:
            continue
        return {r["rno"]: r for r in prev.get("races", []) if "rno" in r}
    return {}


def load_previous_venue(out_dir, date_str, jcd):
    """前回の出力JSONから同日・同場の venue 辞書を返す。無ければ {}。
    潮位時刻（venue.tide_times）の前回値保持に使う。"""
    for path in (_venue_output_path(out_dir, jcd),
                 os.path.join(out_dir, "races_today.json")):
        try:
            with open(path, encoding="utf-8") as f:
                prev = json.load(f)
        except (OSError, ValueError):
            continue
        if prev.get("date") != date_str:
            continue
        venue = prev.get("venue") or {}
        if venue.get("jcd") != jcd:
            continue
        return venue
    return {}


def load_previous_weather(out_dir, date_str, jcd):
    """前回の出力JSONから同日・同場の気象を {rno: weather} で返す。"""
    races = load_previous_races(out_dir, date_str, jcd)
    return {rno: r.get("weather") for rno, r in races.items() if r.get("weather")}


def write_pipeline_diag(diag, out_dir):
    try:
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, "pipeline_diag.json"), "w", encoding="utf-8") as f:
            json.dump(diag, f, ensure_ascii=False, indent=2)
        print(f"pipeline diag written: {os.path.join(out_dir, 'pipeline_diag.json')}")
    except Exception as e:  # noqa: BLE001 - 診断の書き出し失敗で本処理を止めない
        print(f"pipeline diag write warning: {e}")


# ---------------------------------------------------------------------------
# ポーリングのハートビート（常駐ポーリングの警報用）
# ---------------------------------------------------------------------------
# data/pipeline_diag.json の "poll_heartbeat" に、ポーリング（beforeinfo
# モードの1反復）ごとの生死を記録する。ウォッチドッグ（別途 cron）が
# このファイルを raw.githubusercontent.com 経由で読んで判定する。
# しきい値（ユーザー決定 2026-12-16）:
#   第1段（ポーリングの生死）: last_poll_at / last_success_at が10分以上
#     更新なしなら警報。ポーリングは2分おきなので10分止まるのは5回連続の
#     取り損ねで、明らかにおかしい。
#   第2段（展示データの到着）: レースが差し迫っているのに新しい展示データ
#     （last_exhibition_at）が15分以上入らなければ警報。30分では1レース分
#     まるっと見逃してから鳴るため、2026-12-16のGemini監修レビューで
#     30分→15分に厳格化（たくみ承認）。レースが控えていない時間帯は鳴らさない。
#     加えて警告：next_deadline_at まで残り8分を切っているのにそのレースの
#     exhibition_fetched が false のまま、かつ last_poll_at が5分以上前。
# ハートビートのコミット頻度: データ変更時のコミットに同梱するほか、
# データ変更がなくても5分おきにコミットする（tools/commit_race_data.sh
# の --heartbeat が間引く）。リポジトリ上の last_poll_at は最大で約5分
# 遅れるため、第1段の10分判定には約4分の余裕がある。
# フィールド:
#   last_poll_at: 最後にポーリング反復が走った時刻（JST ISO。成功・失敗を問わず毎反復更新）
#   last_success_at: 最後に取得が成功した反復の時刻（JST ISO）
#   last_exhibition_at: 最後に本物の展示データ（プレースホルダ "-.--" ではない
#     展示タイム）が取得できた反復の時刻（JST ISO）
#   consecutive_failures: 連続失敗回数。成功した反復で0に戻る。日をまたいだら0から数え直す
#   last_error: 直近の失敗 {at, reason, http_status}。成功した反復で null に戻る
#   fetched: 直近の反復で取得対象になったレース [{jcd, rno, deadline}]
#   exhibition_fetched: 直近の反復で本物の展示データが入ったレース [{jcd, rno, deadline}]
#   next_deadline_at: 全開催場のうち最も近い締切（JST ISO）。当日分が全て終われば null
#   waiting_for_racelist: 出走表待ちであること（真のときのみ存在）。
#     出走表ファイルが無い tick では beforeinfo の fetch が走らず、代わりに
#     tools/poll_beforeinfo.sh の stamp_waiting_heartbeat が立てる。
#     ただし tick の終わりには出走表の自己修復（ensure-racelist モード）が
#     走るため、待機中でも update_race_data.py は出走表取得のために動く。
#     ensure-racelist はハートビートを作り直さない（前回のものを引き継ぐ）
#     ため、待機フラグは消えない。出走表が現れて通常 tick が走ると
#     build_poll_heartbeat がハートビートを作り直す際に落とす（待機終了）。
#     ウォッチドッグはこのフラグで「待機中」と「死亡」を区別する
#     （2026-12-17の修正）。
#   waiting_since: 待機が始まった時刻（JST ISO）。waiting_for_racelist が
#     真のときのみ存在。待機中は引き継ぐ（開始時刻を維持する）。
POLL_FAIL_THRESHOLD = 5  # 連続失敗がこの回数を超えたらポーリングジョブを失敗終了させる


def _iso_jst(dt):
    return dt.astimezone(JST).isoformat(timespec="seconds")


def load_previous_diag(out_dir):
    """既存の pipeline_diag.json を読む。無ければ {} を返す。"""
    try:
        with open(os.path.join(out_dir, "pipeline_diag.json"), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def build_poll_heartbeat(prev_hb, run_info, now_jst):
    """1反復分の実行結果から新しいハートビートを作る（純粋関数・テスト用）。
    prev_hb: 前回のハートビート（無ければ None）
    run_info: {"attempted": int, "succeeded": int,
               "fetched": [...], "exhibition_fetched": [...],
               "last_error": {reason, http_status} or None,
               "next_deadline_at": str or None}
    成功の定義: 取得を試みたレースが0件（窓に対象レースなし＝やることが無い）
    か、試みたうち1件以上が成功した反復。試みた全てが失敗した反復だけが失敗。
    """
    prev_hb = prev_hb or {}
    today = now_jst.date().isoformat()
    prev_date = None
    prev_last = prev_hb.get("last_poll_at")
    if prev_last:
        try:
            prev_date = datetime.datetime.fromisoformat(prev_last).date().isoformat()
        except ValueError:
            prev_date = None
    prev_failures = prev_hb.get("consecutive_failures", 0) if prev_date == today else 0
    success = run_info["attempted"] == 0 or run_info["succeeded"] > 0
    hb = {
        "last_poll_at": _iso_jst(now_jst),
        "last_success_at": None,
        "last_exhibition_at": None,
        "consecutive_failures": 0 if success else prev_failures + 1,
        "last_error": None,
        "fetched": run_info.get("fetched") or [],
        "exhibition_fetched": run_info.get("exhibition_fetched") or [],
        "next_deadline_at": run_info.get("next_deadline_at"),
    }
    if success:
        hb["last_success_at"] = _iso_jst(now_jst)
        hb["last_error"] = None
    else:
        hb["last_success_at"] = prev_hb.get("last_success_at")
        err = run_info.get("last_error") or {}
        hb["last_error"] = {
            "at": _iso_jst(now_jst),
            "reason": err.get("reason") or "beforeinfo取得に失敗",
            "http_status": err.get("http_status"),
        }
    if run_info.get("exhibition_fetched"):
        hb["last_exhibition_at"] = _iso_jst(now_jst)
    else:
        hb["last_exhibition_at"] = prev_hb.get("last_exhibition_at")
    return hb


def record_poll_failure(out_dir, reason, http_status=None, now_jst=None,
                        tick_start_epoch=None, force=False):
    """update_race_data.py がクラッシュ等でハートビートを書けなかった反復の
    失敗を、診断ファイルに追記する（ライブラリ関数。シェルから呼ぶ
    tools/record_poll_failure.py は同じロジックの独立実装で、こちらを
    import しない。update_race_data.py が壊れたときのための安全網のため）。
    tick_start_epoch（この反復の開始時刻・UNIX秒）が与えられた場合、
    last_poll_at がそれより新しければこの反復は記録済みなので何もしない。
    与えられていない場合は last_poll_at が120秒以内なら記録済みとみなす。
    force=True の場合はこの多重カウント防止を迂回する。取得は成功したが
    その後の push が失敗した反復（フェッチャーが成功ハートビートを書いた
    直後のため、通常の判定では「記録済み」と弾かれる）用。
    戻り値: （更新後の）ハートビート。
    """
    now_jst = now_jst or datetime.datetime.now(JST)
    prev_diag = load_previous_diag(out_dir)
    prev_hb = prev_diag.get("poll_heartbeat") or {}
    last = prev_hb.get("last_poll_at")
    if last and not force:
        try:
            last_dt = datetime.datetime.fromisoformat(last)
            if tick_start_epoch is not None:
                if last_dt.timestamp() >= tick_start_epoch:
                    return prev_hb  # 既にこの反復が記録済み
            elif (now_jst - last_dt).total_seconds() < 120:
                return prev_hb
        except ValueError:
            pass
    hb = build_poll_heartbeat(prev_hb, {
        "attempted": 1, "succeeded": 0,
        "fetched": prev_hb.get("fetched") or [],
        "exhibition_fetched": [],
        "last_error": {"reason": reason, "http_status": http_status},
        "next_deadline_at": prev_hb.get("next_deadline_at"),
    }, now_jst)
    prev_diag["poll_heartbeat"] = hb
    write_pipeline_diag(prev_diag, out_dir)
    return hb


def clean_race_for_output(race):
    """内部フィールド（_venue_title 等）を除いた M1 スキーマの race を返す。"""
    out = {k: v for k, v in race.items() if not k.startswith("_")}
    if out.get("weather"):
        out["weather"] = {k: v for k, v in out["weather"].items()
                          if not k.startswith("_")}
    return out


def build_output(date_str, venue, races, source_note):
    races_out = [clean_race_for_output(r) for r in sorted(races, key=lambda x: x["rno"])]
    notes = [
        "boatrace.jp 公式出走表・直前情報・結果から取得。カード類のデータは使っていない。",
        "潮位は boatcast の水面気象TSV の満潮・干潮時刻から判定（取れない場合は null）。",
        "今節成績は出走表発表時点のもの（当日の走りは含まない）。",
        "風向は直前情報・結果ページの風向アイコン（is-windN）から推定したもの。風の分類（wind_class）は boatcast 水面気象TSV の「（向い風）」「（追い風）」ラベルがあればそれを優先し、無ければ方位から判定する。",
    ]
    return {
        "date": date_str,
        "last_updated": datetime.datetime.now(JST).isoformat(timespec="seconds"),
        "notes": notes,
        "races": races_out,
        "source": source_note,
        "venue": venue,
    }


def _atomic_write_json(data, path):
    """JSONを一時ファイルに書いて検証してからアトミックに置換する。

    途中でプロセスが死んでも「ファイルはあるが中身が空／不完全」にならない
    ようにする（2026-12-17の出走表自己修復で導入。Gemini指摘）。
    検証：JSONとして読めること、日付が意図したものと一致すること、
    races / jcds が意図したものと一致すること（ある場合）。
    検証に失敗したら一時ファイルを消して例外を投げ、既存ファイルは残す。
    一時ファイル名に PID を入れて、04:00出走表ジョブとポーリングが同時に
    書いても衝突しないようにする。置換は os.replace（同一ファイルシステム上
    のアトミックなリネーム）で、並行する書き手がいてもファイルが途切れた
    状態にはならない（後勝ち）。
    """
    tmp_path = f"{path}.tmp.{os.getpid()}"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        with open(tmp_path, encoding="utf-8") as f:
            back = json.load(f)
        if back.get("date") != data.get("date"):
            raise ValueError(
                f"atomic write validation failed: date mismatch "
                f"({back.get('date')!r} != {data.get('date')!r})")
        d_races = data.get("races")
        if isinstance(d_races, list):
            b_races = back.get("races")
            if not isinstance(b_races, list) or len(b_races) != len(d_races):
                raise ValueError(
                    "atomic write validation failed: race count mismatch")
        d_jcds = data.get("jcds")
        if isinstance(d_jcds, list):
            if back.get("jcds") != d_jcds:
                raise ValueError(
                    "atomic write validation failed: jcds mismatch")
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def write_output(data, out_dir, filename="races_today.json"):
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, filename)
    _atomic_write_json(data, path)
    print(f"output written: {path} ({len(data['races'])} races)")


def _venue_only_empty_regression(new_venue, old_venue):
    """venue だけが違う場合に、それが「新しい方が空になっただけ」か判定する。

    holding 取得の一時的失敗などでタイトル・日目・グレードが空になると、
    venue が空に退化して毎回書き出しが発生する。それは内容の変化では
    ないので、無変更扱いにする（古い venue を残す）。
    """
    for key in ("title", "grade", "day", "nighter"):
        new_v = (new_venue or {}).get(key) or ""
        old_v = (old_venue or {}).get(key) or ""
        if new_v and new_v != old_v:
            return False
    return True


def write_output_if_changed(data, out_dir, filename="races_today.json"):
    """内容（日付・レース・venue）が前回と変わったときだけ書き出す。

    ポーリング（2分おき）の「変わったときだけ push」の土台。build_output は
    毎回 last_updated を現在時刻にするため、単純なファイル比較では毎回
    「変更あり」になってしまう。last_updated / notes / source は比較から外し、
    実データ（races・venue・date）だけを見る。変わらなければ古いファイル
    （古い last_updated のまま）を残し、False を返す。
    """
    path = os.path.join(out_dir, filename)
    try:
        with open(path, encoding="utf-8") as f:
            old = json.load(f)
    except (OSError, ValueError):
        old = None
    if old is not None:
        same = (
            data.get("date") == old.get("date")
            and data.get("races") == old.get("races")
        )
        if same:
            new_venue = data.get("venue") or {}
            old_venue = old.get("venue") or {}
            if new_venue == old_venue or _venue_only_empty_regression(
                new_venue, old_venue
            ):
                return False
    write_output(data, out_dir, filename)
    return True


def write_venues_today(out_dir, date_str):
    """当日分の場別ファイルがある場コードの一覧を data/venues_today.json に
    書き出す（アプリが開催場だけ読むためのマニフェスト。24場全部を
    fetch して 404 の嵐になるのを避ける）。
    既存マニフェストが同日なら和集合にする（場を分割して取得した run が
    あっても一覧が欠けないように）。変わらなければ書き出さない。
    どのモードでも呼ぶ（場別ファイルが現れた後の tick で一覧が自己修復
    されるように）。"""
    jcds = set()
    try:
        names = os.listdir(out_dir)
    except OSError:
        return False
    for name in names:
        if not name.startswith("races_today_") or not name.endswith(".json"):
            continue
        jcd = name[len("races_today_"):-len(".json")]
        if len(jcd) != 2 or not jcd.isdigit():
            continue
        try:
            with open(os.path.join(out_dir, name), encoding="utf-8") as f:
                d = json.load(f)
        except (OSError, ValueError):
            continue
        if d.get("date") == date_str and d.get("races"):
            jcds.add(jcd)
    if not jcds:
        return False
    manifest_path = os.path.join(out_dir, "venues_today.json")
    try:
        with open(manifest_path, encoding="utf-8") as f:
            old = json.load(f)
    except (OSError, ValueError):
        old = None
    if old and old.get("date") == date_str:
        jcds |= {c for c in (old.get("jcds") or []) if isinstance(c, str)}
    data = {"date": date_str, "jcds": sorted(jcds)}
    if old == data:
        return False
    os.makedirs(out_dir, exist_ok=True)
    _atomic_write_json(data, manifest_path)
    return True


# ---------------------------------------------------------------------------
# 場単位の更新
# ---------------------------------------------------------------------------

def _apply_result(race, res, diag, rno, source, http_status=None):
    """結果を race に入れる（Open API・HTML 共通）。
    race["result"] は {finish, payout, trifecta, kimarite, weather, start_times}、
    race["weather"] は weather から _asof を除いたもの。
    wind_class は結果の気象（Open API・HTML とも）には無いため、sui TSV 由来の
    既存値があれば保持する（2026-12-31：結果取得で上書きされて消え、学習記録
    2,507 件中 wind_class が 0 件だった）。start_times は Open API 経路でのみ
    入る（HTML 経路は None）。"""
    race["result"] = {"finish": res["finish"],
                      "payout": res["payout"],
                      "trifecta": res["trifecta"],
                      "kimarite": res.get("kimarite"),
                      "weather": res.get("weather"),
                      "start_times": res.get("start_times")}
    sanitize_result(race)
    if res.get("weather"):
        w = dict(res["weather"])
        w.pop("_asof", None)
        if w.get("wind_class") is None:
            old_wc = (race.get("weather") or {}).get("wind_class")
            if old_wc is not None:
                w["wind_class"] = old_wc
        race["weather"] = w
    diag(rno, "result", "ok" if race["result"] else "invalid_result",
         http_status=http_status,
         reason=(f"via {source}" if race["result"]
                 else "結果の整合チェックで null にした"))
    return bool(race["result"])


def fetch_result_for_race(race, jcd, hd, state, diag):
    """1レース分の結果を取って race["result"]（決まり手込み）に入れる。
    取れなければ result は None のまま（でっち上げない）。
    results モードと beforeinfo モード（ポーリング中の結果拾い）の両方で使う。
    戻り値: 結果が入ったかどうか。FetchAborted は呼び出し元へ伝える。
    主経路は Boatrace Open API。Open API の日次ファイルが取れないときだけ
    boatrace.jp HTML にフォールバックする。Open API のファイルは取れたが
    そのレースの結果がまだ無い場合（未終了）は、HTML には行かない
    （HTML は Actions から 403 で弾かれるため、無駄な 403 を増やさない）。"""
    rno = race["rno"]
    date_str = f"{hd[:4]}-{hd[4:6]}-{hd[6:8]}"
    # --- 主経路：Boatrace Open API ---
    day = fetch_openapi_day(date_str, state)
    if day is not None:
        jcd_key = str(int(jcd))
        api_race = ((day.get("programs") or {}).get("stadiums") or {}).get(
            jcd_key, {}).get("races", {}).get(str(rno))
        res = parse_openapi_result((api_race or {}).get("result"))
        if res is not None:
            return _apply_result(race, res, diag, rno, "openapi")
        # Open API のファイルはあるが結果がまだ無い（未終了）。
        diag(rno, "result", "no_data", reason="未確定（Open API に結果なし）")
        return False
    # --- フォールバック：boatrace.jp HTML ---
    url = f"{BASE_PC}/raceresult?rno={rno}&jcd={jcd}&hd={hd}"
    try:
        html, status = fetch_race_page(url, state)
        res = parse_raceresult_html(html)
        if res is None:
            diag(rno, "result", "no_data", http_status=status,
                 reason="未確定（データがありません）")
            return False
        return _apply_result(race, res, diag, rno, "html", http_status=status)
    except FetchAborted as e:
        diag(rno, "result", "aborted", reason=str(e))
        raise
    except Exception as e:  # noqa: BLE001
        diag(rno, "result", "failed",
             reason=f"{type(e).__name__}: {e}（前回値を保持）")
        return False


def recompute_prev_flags(races_sorted):
    """前走フラグを結果から再計算する（M1の手作業フラグと同一の定義）。
    races_sorted は rno 昇順のレース一覧。結果が入ったレースの次レースの
    prev_inside_win / prev_big_payout / night_temp_drop を更新する。"""
    first_temp = None
    for i, race in enumerate(races_sorted):
        w = race.get("weather") or {}
        if first_temp is None and w.get("temp") is not None:
            first_temp = w["temp"]
        if i == 0:
            race["prev_inside_win"] = False
            race["prev_big_payout"] = False
        else:
            prev = races_sorted[i - 1]
            pr = prev.get("result") or {}
            fin = pr.get("finish") or []
            race["prev_inside_win"] = bool(fin and fin[0] == 1)
            race["prev_big_payout"] = bool(
                pr.get("payout") is not None and pr["payout"] >= 10000)
        race["night_temp_drop"] = bool(
            race["rno"] >= 9 and first_temp is not None
            and w.get("temp") is not None and w["temp"] < first_temp)


def exhibition_complete(race):
    """展示が全艇分そろっているか。sanitize 済みの実測値
    （exhibition_time が全艇分ある）が揃っていれば True。
    プレースホルダ／範囲外は sanitize_exhibition で None に
    なっているため、None が1艇でもあれば未完了。"""
    boats = race.get("boats") or []
    if not boats:
        return False
    return all(b.get("exhibition_time") is not None for b in boats)


def _deadline_dt(race, now_jst):
    """レースの締切時刻（当日 JST の datetime）を返す。締切が無い／
    読めない場合は None。"""
    dl = race.get("deadline")
    if not dl:
        return None
    try:
        hh, mm = dl.split(":")
        return now_jst.replace(hour=int(hh), minute=int(mm),
                               second=0, microsecond=0)
    except (ValueError, AttributeError):
        return None


def race_work_status(race, now_jst):
    """1レースの beforeinfo 作業の要否と、次に作業が発生するまでの
    秒数を返す。戻り値: (needs_exhibition, needs_odds, needs_results,
    next_delay)。next_delay は次の作業までの秒数（0 = 今すぐ必要）。
    今日中に作業がもう発生しない場合は None。

    締切時刻ベースのスマート・ポーリング（2026-12-18）の判定に使う。
    窓の定義（現行の beforeinfo ロジックと同じ）：
    - 展示：締切20分前〜締切。展示は締切約9分前に公開され（2026年8月
      実測 n=4,757・中央値9.3分前）、一度出れば変わらないため、
      全艇分そろっていれば再取得しない。
    - オッズ：締切60分前〜締切。無ければ入ったとき、あれば更新間隔
      （締切10分より前は10分、10分以内は2分）で取り直す。
    - 結果：締切+3分〜+120分。結果が無ければ取りに行く。
    """
    dl_dt = _deadline_dt(race, now_jst)
    if dl_dt is None:
        return False, False, False, None
    delta_min = (dl_dt - now_jst).total_seconds() / 60.0  # +: 締切前, -: 締切後
    needs_ex = needs_odds = needs_res = False
    delays = []
    # 展示
    if not exhibition_complete(race):
        if 0 <= delta_min <= 20:
            needs_ex = True
            delays.append(0.0)
        elif delta_min > 20:
            delays.append((delta_min - 20) * 60.0)
    # オッズ（現行ループと同じく締切ちょうど delta=0 を含む）
    if 0 <= delta_min <= ODDS_WINDOW_MIN:
        odds_old = race.get("odds") or {}
        updated_at = odds_old.get("updated_at")
        age_min = None
        if isinstance(updated_at, str) and updated_at:
            try:
                age_min = (now_jst - datetime.datetime.fromisoformat(
                    updated_at)).total_seconds() / 60.0
            except ValueError:
                age_min = None
        refresh = (ODDS_REFRESH_NEAR_MIN if delta_min <= 10
                   else ODDS_REFRESH_MIN)
        if odds_old.get("trifecta") and age_min is not None \
                and age_min < refresh:
            # まだ新しい：次は updated_at + refresh
            delays.append(max(0.0, (refresh - age_min) * 60.0))
        else:
            needs_odds = True
            delays.append(0.0)
    elif delta_min > ODDS_WINDOW_MIN:
        delays.append((delta_min - ODDS_WINDOW_MIN) * 60.0)
    # 結果
    if race.get("result") is None:
        past_min = -delta_min
        if 3 <= past_min <= 120:
            needs_res = True
            delays.append(0.0)
        elif past_min < 3:
            delays.append((3 - past_min) * 60.0)
    if not delays:
        return needs_ex, needs_odds, needs_res, None
    return needs_ex, needs_odds, needs_res, min(delays)


def update_venue(jcd, date, mode, state, out_dir, holding=None, now_jst=None):
    """1場1日分の取得〜レース一覧の構築。戻り値: (races, venue_info, diag_venue)。

    mode: racelist / beforeinfo / results / all
    beforeinfo 単独モードでは締切20分以内のレースだけを対象にする。
    """
    date_str = date.strftime("%Y-%m-%d")
    hd = date.strftime("%Y%m%d")
    venue_name = JCD_NAME.get(jcd, jcd)
    prev = load_previous_races(out_dir, date_str, jcd)
    prev_venue = load_previous_venue(out_dir, date_str, jcd)
    # 潮位時刻は場ごと・日ごとに1回取れば十分。前回値を初期値にし、
    # beforeinfo で sui TSV から取れたら上書きする（取れなければ前回値のまま）。
    tide_times = prev_venue.get("tide_times") or None
    diag_races = {}
    races_by_rno = {}
    venue_title = ""
    day_label = ""

    def diag(rno, kind, status, http_status=None, reason=None):
        d = diag_races.setdefault(rno, {})
        d[kind] = {"status": status, "http_status": http_status, "reason": reason}

    # --- 出走表（racelist / all モード。beforeinfo 単独では既存JSONが無ければ取得） ---
    need_racelist = mode in ("racelist", "all")
    if mode == "beforeinfo" and not prev:
        need_racelist = True
    if need_racelist:
        for rno in range(1, 13):
            if state.aborted:
                diag(rno, "racelist", "aborted", reason="403連続で打ち切り")
                continue
            url = f"{BASE_PC}/racelist?rno={rno}&jcd={jcd}&hd={hd}"
            try:
                html, status = fetch_race_page(url, state)
                race = parse_racelist_html(html, jcd, rno)
                if race is None:
                    diag(rno, "racelist", "no_data", http_status=status,
                         reason="開催なし／未発表（データがありません）")
                    continue
                # 開催タイトル・何日目（1R目から取る）
                if not venue_title:
                    venue_title = race.pop("_venue_title")
                    day_label = race.pop("_day_label")
                else:
                    race.pop("_venue_title", None)
                    race.pop("_day_label", None)
                # 開催一覧JSONがあれば grade / 進入固定をそちらで補強する
                if holding and jcd in holding:
                    h = holding[jcd]
                    titles = h.get("race_titles", [])
                    fixed = h.get("entry_fixed", [])
                    if rno - 1 < len(titles):
                        race["_race_title"] = titles[rno - 1]
                    if rno - 1 < len(fixed):
                        race["fixed_entry"] = (fixed[rno - 1] == "1")
                race["grade"] = grade_from_title(race.get("_race_title", ""),
                                                 race.get("fixed_entry", False))
                # 前回値があれば展示・結果・気象を引き継ぐ（後で上書きされる）
                if rno in prev:
                    old = prev[rno]
                    for i, b in enumerate(race["boats"]):
                        ob = old["boats"][i] if i < len(old.get("boats", [])) else {}
                        for k in ("exhibition_time", "exhibition_st",
                                  "exhibition_f", "tilt"):
                            b[k] = ob.get(k, b.get(k))
                    race["weather"] = old.get("weather")
                    race["result"] = old.get("result")
                    race["odds"] = old.get("odds")
                    race["entry"] = old.get("entry", race["entry"])
                    race["prev_inside_win"] = old.get("prev_inside_win", False)
                    race["prev_big_payout"] = old.get("prev_big_payout", False)
                    race["night_temp_drop"] = old.get("night_temp_drop", False)
                    race["tide"] = old.get("tide")
                ok, problems = validate_race_data(race)
                if not ok:
                    diag(rno, "racelist", "invalid", http_status=status,
                         reason="; ".join(problems))
                    if rno in prev:
                        races_by_rno[rno] = prev[rno]
                        diag(rno, "racelist", "kept_previous",
                             reason="検証失敗のため前回値を保持: " + "; ".join(problems))
                    continue
                races_by_rno[rno] = race
                diag(rno, "racelist", "ok", http_status=status)
            except FetchAborted as e:
                diag(rno, "racelist", "aborted", reason=str(e))
                break
            except Exception as e:  # noqa: BLE001 - 1レースの失敗で全体を止めない
                diag(rno, "racelist", "failed", reason=f"{type(e).__name__}: {e}")
                if rno in prev:
                    races_by_rno[rno] = prev[rno]
                    diag(rno, "racelist", "kept_previous", reason=str(e))
            time.sleep(SLEEP_SEC)
    else:
        # beforeinfo / results 単独モード：既存JSONを土台にする
        races_by_rno = dict(prev)
        for rno, r in races_by_rno.items():
            diag(rno, "racelist", "skipped",
                 reason="既存JSONを土台にした（racelist未取得）")

    if not races_by_rno:
        return [], {"jcd": jcd, "name": venue_name, "title": venue_title}, {
            "name": venue_name, "status": "no_races", "races": diag_races}

    # 開催タイトルが未取得なら holding から補う。何日目も同様に、
    # HTML側で取れなかった場合（「初日」「最終日」は開催一覧JSONにしか無い
    # 場合がある）は holding の daily_title で補う。
    venue_grade = ""
    venue_nighter = ""
    if holding and jcd in holding:
        h = holding[jcd]
        if not venue_title:
            venue_title = h.get("title", "")
        if not day_label:
            day_label = h.get("daily_title", "")
        venue_grade = h.get("grade", "")
        venue_nighter = h.get("nighter", "")
    venue_title_full = f"{venue_title}・{day_label}" if day_label else venue_title

    def _finish():
        # 戻り値の組み立て（通常の末尾と同じ）。アイドル時の早期リターン用。
        # tide_times はクロージャで遅延評価されるため、sui 取得で更新された
        # 後の値も正しく拾う。
        _races = [races_by_rno[r] for r in sorted(races_by_rno.keys())]
        _venue = {"jcd": jcd, "name": venue_name, "title": venue_title_full,
                  "grade": venue_grade, "day": day_label, "nighter": venue_nighter,
                  "tide_times": tide_times}
        return _races, _venue, {"name": venue_name, "title": venue_title_full,
                                "status": "ok", "races": diag_races}

    # --- 直前情報（beforeinfo / all モード） ---
    if mode in ("beforeinfo", "all"):
        if mode == "beforeinfo":
            # スマート・ポーリング（2026-12-18）：この場に今 tick で必要な
            # 作業が一つも無く、潮位が全レース分そろっていれば、sui TSV の
            # 取得も含めてこの場の beforeinfo 処理をまるごとスキップする。
            # sui TSV は場ごと・日ごとに1回取れば十分な潮位時刻と最新気象を
            # 運ぶが、tick ごとに全場分を取ると1日約5,000リクエストになり、
            # boatcast 側の負荷と 403 の恐れを増やす。作業が無い tick は
            # 取得しない。潮位が未設定のレースがある場合は sui が必要なので
            # スキップしない（自己修復のため）。気象は窓内のレースにしか
            # 使わないため条件に入れない（窓外のレースの気象は None のまま
            # でもよい）。diag には何も残さない（窓外のレースと同じ扱い）。
            # ハートビートは main() が「試みたレース0件＝成功」として扱う。
            if now_jst is None:
                now_jst = datetime.datetime.now(JST)
            _idle = True
            for _r in races_by_rno.values():
                if _r.get("tide") is None:
                    _idle = False
                    break
                _ne, _no, _nr, _nd = race_work_status(_r, now_jst)
                if _ne or _no or _nr:
                    _idle = False
                    break
            if _idle:
                print(f"  {jcd}: idle — no work due this tick; "
                      "skipping sui+fetch")
                return _finish()
        # 場単位の最新気象（sui TSV）を1回だけ取る。気象は beforeinfo 単独の
        # ライブ運用で使い、all モードでは結果ページのレース別気象が後で入る
        # ため使わない。潮位時刻（tide_times）は両モードで使う。
        sui_weather = fetch_sui_weather(jcd, date, state)
        # --- 潮位：sui TSV の満潮・干潮時刻から各レースの向きを判定する。
        # 満潮・干潮時刻は場ごと・日ごとに1回取れば十分。取れなければ前回値。
        # 締切20分以内のレースだけでなく全レース分をここで決める（潮位時刻は
        # その日の分がまとめて分かるため）。
        if sui_weather is not None and sui_weather.get("tide_times"):
            tide_times = sui_weather["tide_times"]
        if tide_times:
            for r in races_by_rno.values():
                d = tide_direction(r.get("deadline"), tide_times)
                if d is not None:
                    r["tide"] = d
        target_rnos = sorted(races_by_rno.keys())
        if mode == "beforeinfo":
            # 締切20分以内のレースだけを対象にする
            if now_jst is None:
                now_jst = datetime.datetime.now(JST)
            kept = []
            for rno in target_rnos:
                dl = races_by_rno[rno].get("deadline")
                if not dl:
                    continue
                hh, mm = dl.split(":")
                dl_dt = now_jst.replace(hour=int(hh), minute=int(mm),
                                        second=0, microsecond=0)
                delta_min = (dl_dt - now_jst).total_seconds() / 60.0
                if 0 <= delta_min <= 20:
                    kept.append(rno)
            target_rnos = kept
        for rno in target_rnos:
            if state.aborted:
                diag(rno, "beforeinfo", "aborted", reason="403連続で打ち切り")
                continue
            race = races_by_rno[rno]
            if mode == "beforeinfo" and exhibition_complete(race):
                # 展示が全艇分そろっていれば再取得しない（スマート・ポーリング）。
                # 展示は締切約9分前に公開され、一度出れば変わらないため、
                # 窓内の毎 tick（最大10回）で取り直すのは無駄。
                # diag は ok とし、main() のハートビート集計では
                # exhibition_fetched に入る（展示データが最新であることの証拠）。
                # ただしオリ展だけまだ無い場合は、オリ展だけ取りに行く。
                # オリ展は展示タイムと同時刻に出るとは限らず、展示が揃った
                # tick ではまだ未公開のことがあるため。オリ展の取得は
                # fetch_oriten（任意項目・失敗してもポーリングを止めない）。
                if race.get("oriten_status") is None:
                    op = fetch_oriten(jcd, date, rno, state)
                    if op is not None:
                        apply_oriten(race, op)
                        diag(rno, "beforeinfo", "ok",
                             reason="展示取得済みのためスキップ・オリ展のみ追加取得")
                    else:
                        diag(rno, "beforeinfo", "ok",
                             reason="展示取得済みのためスキップ（オリ展なし）")
                else:
                    diag(rno, "beforeinfo", "ok",
                         reason="展示取得済みのためスキップ")
                continue
            try:
                parsed, source, status = fetch_beforeinfo(jcd, date, rno, state)
                pb = parsed.get("boats", {})
                for b in race["boats"]:
                    p = pb.get(b["waku"], {})
                    # 氏名が食い違う場合は枠ずれの恐れがあるためその艇は更新しない
                    if p.get("name") and p["name"] != b["name"]:
                        continue
                    if p.get("exhibition_time") is not None:
                        b["exhibition_time"] = p["exhibition_time"]
                    if p.get("exhibition_st") is not None:
                        b["exhibition_st"] = p["exhibition_st"]
                        b["exhibition_f"] = bool(p.get("exhibition_f"))
                    if p.get("tilt") is not None:
                        b["tilt"] = p["tilt"]
                if parsed.get("entry"):
                    race["entry"] = parsed["entry"]
                # 気象：結果の気象が未設定の場合のみ入れる。
                # ライブ運用では sui（場単位・最新値）を優先し、無ければ直前情報ページの気象を使う。
                if race.get("weather") is None:
                    if mode == "beforeinfo" and sui_weather is not None:
                        w = dict(sui_weather)
                        w.pop("_sui_raw", None)
                        w.pop("tide_times", None)
                        race["weather"] = w
                    elif parsed.get("weather"):
                        w = dict(parsed["weather"])
                        w.pop("_asof", None)
                        race["weather"] = w
                sanitize_exhibition(race)
                # オリジナル展示（2026-12-31・P1）：取得＋記録だけ（スコア化なし）。
                # 直前情報の取得に成功した tick で一緒に取る。失敗（ファイル無し・
                # 未公開・計測できず）は None になり、前回値を保持して進む。
                # fetch_oriten は 403 を連続カウントに入れないため、オリ展が
                # 無い場でもポーリングを止めない。
                oriten_note = "・オリ展なし"
                op = fetch_oriten(jcd, date, rno, state)
                if op is not None:
                    apply_oriten(race, op)
                    if op.get("status") == "1":
                        oriten_note = ("・オリ展あり（" +
                                       "/".join(op.get("items") or []) + "）")
                    else:
                        oriten_note = "・オリ展計測できず"
                elif race.get("oriten_status") == "1":
                    oriten_note = "・オリ展あり（前回値）"
                elif race.get("oriten_status") == "2":
                    oriten_note = "・オリ展計測できず（前回値）"
                # sanitize 後に数え直す（範囲外で null に戻された艇があれば除外）。
                # アプリは全艇分の展示タイムが揃ったときだけ展示スコアを使う
                # （scoreBoat は times.length === 6 を要求する）ため、部分的な
                # 展示データは「未取得」として扱い、exhibition_fetched にも
                # 載せない。氏名の食い違いで1艇だけ更新されなかった場合も同様。
                # 欠場などで艇数が6未満のレースは、その艇数分が揃えば ok。
                n_filled = sum(
                    1 for b in race["boats"]
                    if b.get("exhibition_time") is not None)
                n_boats = len(race["boats"])
                diag(rno, "beforeinfo",
                     "ok" if (n_boats > 0 and n_filled == n_boats)
                     else "no_exhibition",
                     http_status=status,
                     reason=f"via {source}（展示タイム取得 {n_filled}/{n_boats}艇）"
                            f"{oriten_note}")
            except FetchAborted as e:
                diag(rno, "beforeinfo", "aborted", reason=str(e))
                break
            except Exception as e:  # noqa: BLE001
                diag(rno, "beforeinfo", "failed",
                     reason=f"{type(e).__name__}: {e}（前回値を保持）")
            time.sleep(SLEEP_SEC)

        # --- 3連単オッズの取得（beforeinfo モードのみ。2026-12-17、修正6件目） ---
        # Open APIには事前オッズが無いため boatrace.jp の odds3t ページから取る。
        # 対象は締切60分以内で、オッズが無いか古いレースだけ。更新間隔は
        # 締切10分より前は10分、締切10分以内は2分（締切直前の変動に追従）。
        # 取得できなければ前回値を保持し、オッズ無しとして確率順にフォールバック
        # する（ポーリングを止めない）。オッズは買い目の並べ替えのみに使い、
        # シムの確率計算は変えない。
        if mode == "beforeinfo":
            if now_jst is None:
                now_jst = datetime.datetime.now(JST)
            for rno in sorted(races_by_rno.keys()):
                if state.aborted:
                    break
                race = races_by_rno[rno]
                dl = race.get("deadline")
                if not dl:
                    continue
                try:
                    hh, mm = dl.split(":")
                    dl_dt = now_jst.replace(hour=int(hh), minute=int(mm),
                                            second=0, microsecond=0)
                except (ValueError, AttributeError):
                    continue
                delta_min = (dl_dt - now_jst).total_seconds() / 60.0
                if delta_min < 0 or delta_min > ODDS_WINDOW_MIN:
                    continue
                odds_old = race.get("odds") or {}
                updated_at = odds_old.get("updated_at")
                age_min = None
                if isinstance(updated_at, str) and updated_at:
                    try:
                        age_min = (now_jst - datetime.datetime.fromisoformat(
                            updated_at)).total_seconds() / 60.0
                    except ValueError:
                        age_min = None
                refresh = (ODDS_REFRESH_NEAR_MIN if delta_min <= 10
                           else ODDS_REFRESH_MIN)
                if odds_old.get("trifecta") and age_min is not None \
                        and age_min < refresh:
                    continue
                try:
                    trifecta = fetch_trifecta_odds(jcd, date, rno, state)
                except FetchAborted as e:
                    diag(rno, "odds", "aborted", reason=str(e))
                    break
                except Exception as e:  # noqa: BLE001
                    diag(rno, "odds", "failed",
                         reason=f"{type(e).__name__}: {e}（前回値を保持）")
                    continue
                if trifecta:
                    race["odds"] = {
                        "trifecta": trifecta,
                        "updated_at": now_jst.isoformat(timespec="seconds"),
                    }
                    diag(rno, "odds", "ok", reason=f"{len(trifecta)}通り")
                else:
                    diag(rno, "odds", "no_odds",
                         reason="オッズ表が無い／パース失敗（前回値を保持）")
                time.sleep(SLEEP_SEC)

        # --- 結果の拾い（beforeinfo モードのみ。2026-12-16 17:10 の指摘の修正） ---
        # 22:00 の results ジョブだけでは日中は結果がアプリに出ないため、
        # ポーリングの各 tick で「締切を過ぎて結果がまだ無いレース」も取りに行く。
        # 対象は締切+3分以降（レースは締切から約2分、結果はその数分後に出る）。
        # 上限は締切+120分（2時間）。2026-12-18に+30分の上限を撤廃したが、
        # Gemini監修 2026-12-18 の指摘で上限を復活させた：中止・順延のレースや
        # データが来ないレースがあると、その日の終わりまで毎回リトライし続ける
        # ため。120分を超えた分は 22:00 の results ジョブが拾う。既に result
        # があるレースは取り直さない（手動の results run との上書き合戦に
        # ならないように）。締切前のレースの結果は取りに行かない。結果がまだ
        # 無いレースは次 tick でリトライされる（Open API の日次ファイルは
        # プロセス内でキャッシュされるため、1 tick あたりの取得は最大1回。
        # 負荷は小さい）。
        if mode == "beforeinfo":
            if now_jst is None:
                now_jst = datetime.datetime.now(JST)
            picked = False
            for rno in sorted(races_by_rno.keys()):
                if state.aborted:
                    break
                race = races_by_rno[rno]
                if race.get("result") is not None:
                    continue
                dl = race.get("deadline")
                if not dl:
                    continue
                try:
                    hh, mm = dl.split(":")
                    dl_dt = now_jst.replace(hour=int(hh), minute=int(mm),
                                            second=0, microsecond=0)
                except (ValueError, AttributeError):
                    continue
                delta_min = (now_jst - dl_dt).total_seconds() / 60.0
                if delta_min < 3 or delta_min > 120:
                    continue
                try:
                    if fetch_result_for_race(race, jcd, hd, state, diag):
                        picked = True
                except FetchAborted:
                    break
                time.sleep(SLEEP_SEC)
            if picked:
                # 結果が入ったら前走フラグを再計算する（次レースのシムが
                # 正しい prev_inside_win / prev_big_payout を使うため）。
                recompute_prev_flags([races_by_rno[r]
                                      for r in sorted(races_by_rno.keys())])

    # --- 結果（results / all モード） ---
    if mode in ("results", "all"):
        for rno in sorted(races_by_rno.keys()):
            if state.aborted:
                diag(rno, "result", "aborted", reason="403連続で打ち切り")
                continue
            try:
                fetch_result_for_race(races_by_rno[rno], jcd, hd, state, diag)
            except FetchAborted:
                break
            time.sleep(SLEEP_SEC)
        # 前走フラグを結果から再計算する（M1の手作業フラグと同一の定義）
        recompute_prev_flags([races_by_rno[r] for r in sorted(races_by_rno.keys())])

    return _finish()


# ---------------------------------------------------------------------------
# 出走表の自己修復（ensure-racelist モード）
# ---------------------------------------------------------------------------
# 2026-12-17朝の教訓：07:00の出走表の定時起動が発火せず、リポジトリに
# 今日分の出走表が無かった。ポーリング（run #16）は出走表待ちで3時間
# 空回りし、午前1Rの展示を取り逃した。GitHub Actions のスケジュール起動は
# best-effort で確約されない（12/16は18:00・19:00・22:00が不発、
# 12/17は07:00・08:00・09:00・10:00が不発で11:00だけ発火）。
# そこでポーリング自身を自律型にする：tools/poll_beforeinfo.sh が各 tick の
# 終わりに ensure-racelist を呼び、今日の開催場のうち出走表ファイルが
# 無い／不完全な場を1場だけ取得する（Gemini監修 2026-12-17）。
# 1回に1場だけなのは、ポーリングの tick（2分）をブロックしないため。
# 全場の取得はシェルが tick ごとに呼ぶことで進む。代表場（丸亀）を先に
# 取得して data/races_today.json を早く新しくする。
# 取得は update_venue(mode="racelist") と同じ経路（前回値保持あり）。
# 04:00ジョブと重なった場合の競合は、アトミックな書き込み
# （_atomic_write_json）と前回値保持で吸収する（後勝ちで安全。出走表は
# 日中に変わらず、展示データは前回値として引き継がれるため。push の競合は
# commit_race_data.sh が処理する）。
# 戻り値: 0 = 1場を取得して前進した／全場そろっている（やることが無い）。
#         1 = 取得に失敗した／前進しなかった（シェルは待機してリトライする）。

RACELIST_RACES_PER_DAY = 12  # 1場1日のレース数（出走表の完全性の判定に使う）


def _racelist_file_race_count(out_dir, date_str, jcd):
    """場別ファイルのレース数を返す。無効／日付不一致／レース無しなら 0。"""
    path = _venue_output_path(out_dir, jcd)
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return 0
    if d.get("date") != date_str:
        return 0
    races = d.get("races")
    if not isinstance(races, list):
        return 0
    return len(races)


def run_ensure_racelist(date, jcds, holding, state, out_dir, now_jst):
    """ensure-racelist モードの本体。戻り値はプロセスの終了コード。"""
    date_str = date.strftime("%Y-%m-%d")
    if not jcds:
        print("ensure-racelist: no venues for today")
        return 1
    # 代表場（丸亀が開催中なら丸亀）を先に取得する。それ以外は jcd 順。
    primary_jcd = "15" if "15" in jcds else jcds[0]
    ordered = [primary_jcd] + [c for c in jcds if c != primary_jcd]
    target = None
    for jcd in ordered:
        if _racelist_file_race_count(out_dir, date_str, jcd) < RACELIST_RACES_PER_DAY:
            target = jcd
            break
    if target is None:
        print(f"ensure-racelist: all {len(jcds)} venues have racelist for {date_str}")
        return 0
    prev_count = _racelist_file_race_count(out_dir, date_str, target)
    print(f"== ensure-racelist {target} {JCD_NAME.get(target, target)} "
          f"{date_str} (prev {prev_count} races) ==")
    prev_diag = load_previous_diag(out_dir)
    diag = {
        "generated_at": now_jst.isoformat(timespec="seconds"),
        "date": date_str,
        "mode": "ensure-racelist",
        "venues": {},
        "aborted_403": False,
    }
    # ハートビートは前回の診断ファイルから引き継ぐ（消さない。
    # beforeinfo モード以外では build_poll_heartbeat が走らないため）。
    prev_hb = prev_diag.get("poll_heartbeat")
    if prev_hb:
        diag["poll_heartbeat"] = prev_hb
    try:
        races, venue, vdiag = update_venue(
            target, date, "racelist", state, out_dir,
            holding=holding, now_jst=now_jst)
    except FetchAborted as e:
        print(f"  ensure-racelist aborted: {e}")
        diag["venues"][target] = {"name": JCD_NAME.get(target, target),
                                  "status": "aborted_403", "reason": str(e),
                                  "races": {}}
        diag["aborted_403"] = state.aborted
        write_pipeline_diag(diag, out_dir)
        return 1
    except Exception as e:  # noqa: BLE001 - 失敗は終了コードでシェルに伝える
        print(f"  ensure-racelist failed: {type(e).__name__}: {e}")
        diag["venues"][target] = {"name": JCD_NAME.get(target, target),
                                  "status": "failed",
                                  "reason": f"{type(e).__name__}: {e}",
                                  "races": {}}
        write_pipeline_diag(diag, out_dir)
        return 1
    diag["venues"][target] = vdiag
    new_count = len(races)
    if races:
        source_note = (
            "boatrace.jp 公式出走表・直前情報・結果"
            "（直前情報は race.boatcast.jp のTSVを主経路とし、"
            "取れない場合は公式HTMLにフォールバック）。"
            "カード類のデータは使っていない。"
        )
        data = build_output(date_str, venue, races, source_note)
        write_output_if_changed(data, out_dir, f"races_today_{target}.json")
        if target == primary_jcd:
            write_output_if_changed(data, out_dir, "races_today.json")
        write_venues_today(out_dir, date_str)
    diag["aborted_403"] = state.aborted
    diag["updated_races"] = new_count
    write_pipeline_diag(diag, out_dir)
    # 進捗：レース数が増えたら前進。増えなければ（403で同じ数しか取れない等）
    # 失敗扱いにしてシェルのバックオフに任せる。
    if new_count > prev_count:
        print(f"ensure-racelist: {target} {prev_count} -> {new_count} races")
        return 0
    print(f"ensure-racelist: {target} no progress "
          f"({prev_count} -> {new_count} races)")
    return 1


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def parse_args(argv=None):
    p = argparse.ArgumentParser(description="BoatRaceSim データ自動取得（M2）")
    p.add_argument("--mode", required=True,
                   choices=["racelist", "beforeinfo", "results", "all",
                            "ensure-racelist", "next-due"],
                   help="取得モード")
    p.add_argument("--date", default=None,
                   help="対象日 YYYY-MM-DD（省略時はレース日。04:00 JST で切り替わり）")
    p.add_argument("--jcd", default=None,
                   help="場コード（2桁）。カンマ区切りで複数指定可。"
                        "省略時は月間スケジュールから当日の開催場を全て取得する")
    p.add_argument("--out-dir", default=DATA_DIR,
                   help="出力先ディレクトリ（既定: data）。テスト時は別ディレクトリを指定する")
    return p.parse_args(argv)


def run_next_due(date, jcd_arg, out_dir, now_jst):
    """--mode next-due：ローカルの出走表ファイルだけを読んで、次に
    beforeinfo の作業が発生するまでの秒数を出す（通信なし）。
    標準出力の1行目に NEXT_DUE_SECONDS=<秒|none> を出す。none は
    今日分の出走表ファイルが無い／今日中に作業がもう発生しない場合。
    2行目に人が読める要約を出す。戻り値は終了コード（常に 0）。
    tools/poll_beforeinfo.sh が各 tick の終わりに呼んでログに出す
    （スマート・ポーリングの観測用。sleep 間隔の変更には使わない）。"""
    date_str = date.strftime("%Y-%m-%d")
    want = None
    if jcd_arg:
        want = {c.strip() for c in jcd_arg.split(",") if c.strip()}
    best = None  # (delay_seconds, jcd, rno)
    found = False
    try:
        names = sorted(os.listdir(out_dir))
    except OSError:
        names = []
    for name in names:
        if not name.startswith("races_today_") or not name.endswith(".json"):
            continue
        jcd = name[len("races_today_"):-len(".json")]
        if len(jcd) != 2 or not jcd.isdigit():
            continue
        if want is not None and jcd not in want:
            continue
        try:
            with open(os.path.join(out_dir, name), encoding="utf-8") as f:
                d = json.load(f)
        except (OSError, ValueError):
            continue
        if d.get("date") != date_str:
            continue
        found = True
        for race in d.get("races") or []:
            _ne, _no, _nr, delay = race_work_status(race, now_jst)
            if delay is None:
                continue
            if best is None or delay < best[0]:
                best = (delay, jcd, race.get("rno"))
    if not found:
        print("NEXT_DUE_SECONDS=none")
        print("# no race files for today")
        return 0
    if best is None:
        print("NEXT_DUE_SECONDS=none")
        print("# no work left today")
        return 0
    delay, jcd, rno = best
    print(f"NEXT_DUE_SECONDS={int(delay)}")
    print(f"# next work: venue {jcd} R{rno} in {int(delay)}s")
    return 0


def main(argv=None):
    args = parse_args(argv)
    now_jst = datetime.datetime.now(JST)
    # --date が無ければレース日（04:00 JST で切り替わり）を使う。
    # 00:00〜03:59 のポーリングは前日分として動き、新しい日の出走表は
    # 04:00 の racelist 実行まで取りに行かない。
    date = resolve_target_date(args.date, now_jst)
    date_str = date.strftime("%Y-%m-%d")
    state = FetchState()

    if args.mode == "next-due":
        # 通信なし：ローカルの出走表ファイルだけから次作業までの秒数を出す。
        # holding / スケジュールの取得（通信）はしない。
        return run_next_due(date, args.jcd, args.out_dir, now_jst)

    holding = {}
    try:
        holding = fetch_holding_list(date, state)
        if holding:
            print(f"holding list: {len(holding)} venues for {date_str}")
    except FetchAborted:
        print("holding list aborted (403連続)")

    if args.jcd:
        jcds = [c.strip() for c in args.jcd.split(",") if c.strip()]
    else:
        try:
            jcds = fetch_schedule(date, state)
            print(f"schedule: {len(jcds)} venues for {date_str}: {','.join(jcds)}")
        except FetchAborted:
            print("schedule fetch aborted (403連続)")
            jcds = []
        except Exception as e:  # noqa: BLE001 - holding へのフォールバック
            print(f"schedule fetch failed ({e}); holding list にフォールバック")
            jcds = sorted(holding.keys())
        if not jcds and holding:
            print("schedule が空のため holding list を使う")
            jcds = sorted(holding.keys())
    if not jcds:
        print("対象の開催場が見つからなかった")
        return 1

    if args.mode == "ensure-racelist":
        # 出走表の自己修復：1場だけ取得する（ポーリングの tick から呼ぶ）。
        # 開催場の解決（holding → スケジュール）は上で済ませてある。
        return run_ensure_racelist(date, jcds, holding, state,
                                   args.out_dir, now_jst)

    diag = {
        "generated_at": now_jst.isoformat(timespec="seconds"),
        "date": date_str,
        "mode": args.mode,
        "venues": {},
        "aborted_403": False,
    }
    # ハートビートは前回の診断ファイルから引き継ぐ（beforeinfo モード以外
    # の実行でも消さない。beforeinfo モードでは下で今反復の結果に更新する）。
    prev_diag = load_previous_diag(args.out_dir)
    prev_hb = prev_diag.get("poll_heartbeat")
    if prev_hb:
        diag["poll_heartbeat"] = prev_hb
    # 代表場：丸亀(15)が当日開催中なら丸亀、無ければ当日最初の開催場。
    # data/races_today.json は代表場のコピー（index.html が読む単一ファイル）。
    # 全ての場は data/races_today_{jcd}.json にも書き出し、互いを上書きしない。
    primary_jcd = "15" if "15" in jcds else jcds[0]
    updated = 0
    # ハートビート用の集計（beforeinfo モードのみ使う）
    hb_fetched = []
    hb_exhibition = []
    hb_attempted = 0
    hb_succeeded = 0
    hb_last_error = None
    hb_next_deadline = None
    for jcd in jcds:
        if state.aborted:
            diag["venues"][jcd] = {"name": JCD_NAME.get(jcd, jcd),
                                   "status": "aborted_403", "races": {}}
            if hb_last_error is None:
                hb_last_error = {"reason": "403連続で打ち切り",
                                 "http_status": 403}
            continue
        print(f"== {jcd} {JCD_NAME.get(jcd, jcd)} {date_str} mode={args.mode} ==")
        try:
            races, venue, vdiag = update_venue(
                jcd, date, args.mode, state, args.out_dir,
                holding=holding, now_jst=now_jst)
        except FetchAborted as e:
            print(f"  aborted: {e}")
            diag["venues"][jcd] = {"name": JCD_NAME.get(jcd, jcd),
                                   "status": "aborted_403",
                                   "reason": str(e), "races": {}}
            if hb_last_error is None:
                hb_last_error = {"reason": str(e), "http_status": 403}
            continue
        diag["venues"][jcd] = vdiag
        if args.mode == "beforeinfo":
            deadlines = {r["rno"]: r.get("deadline") for r in races}
            for rno, kinds in (vdiag.get("races") or {}).items():
                bi = kinds.get("beforeinfo")
                if not bi:
                    continue
                entry = {"jcd": jcd, "rno": rno,
                         "deadline": deadlines.get(rno)}
                hb_fetched.append(entry)
                hb_attempted += 1
                if bi.get("status") in ("ok", "no_exhibition"):
                    hb_succeeded += 1
                else:
                    hb_last_error = {
                        "reason": bi.get("reason") or bi.get("status"),
                        "http_status": bi.get("http_status")}
                if bi.get("status") == "ok":
                    hb_exhibition.append(entry)
            for r in races:
                dl = r.get("deadline")
                if not dl:
                    continue
                hh, mm = dl.split(":")
                dl_dt = now_jst.replace(hour=int(hh), minute=int(mm),
                                        second=0, microsecond=0)
                if dl_dt >= now_jst and (
                        hb_next_deadline is None or dl_dt < hb_next_deadline):
                    hb_next_deadline = dl_dt
        if races:
            source_note = (
                "boatrace.jp 公式出走表・直前情報・結果"
                "（直前情報は race.boatcast.jp のTSVを主経路とし、"
                "取れない場合は公式HTMLにフォールバック）。"
                "カード類のデータは使っていない。"
            )
            data = build_output(date_str, venue, races, source_note)
            # 内容が変わったときだけ書き出す（ポーリングの差分検出の土台。
            # 変わらなければ last_updated も古いまま残る）。
            write_output_if_changed(
                data, args.out_dir, f"races_today_{jcd}.json")
            if jcd == primary_jcd:
                write_output_if_changed(data, args.out_dir, "races_today.json")
            updated += len(races)
        else:
            print(f"  no races for {jcd} ({date_str})")
    diag["aborted_403"] = state.aborted
    diag["updated_races"] = updated
    # 開催場マニフェスト（アプリが開催場だけ読むための一覧）を更新する。
    # どのモードでも呼ぶ（場別ファイルが現れた後の tick で自己修復される）。
    write_venues_today(args.out_dir, date_str)
    if args.mode == "beforeinfo":
        diag["poll_heartbeat"] = build_poll_heartbeat(prev_hb, {
            "attempted": hb_attempted,
            "succeeded": hb_succeeded,
            "fetched": sorted(hb_fetched,
                              key=lambda x: (x["jcd"], x["rno"])),
            "exhibition_fetched": sorted(hb_exhibition,
                                         key=lambda x: (x["jcd"], x["rno"])),
            "last_error": hb_last_error,
            "next_deadline_at": (_iso_jst(hb_next_deadline)
                                 if hb_next_deadline else None),
        }, now_jst)
    write_pipeline_diag(diag, args.out_dir)
    print(f"done: {updated} races updated, aborted_403={state.aborted}")
    return 0 if updated > 0 else 1


if __name__ == "__main__":
    sys.exit(main())
