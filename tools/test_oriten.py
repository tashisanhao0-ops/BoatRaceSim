#!/usr/bin/env python3
"""オリジナル展示（boatcast bc_oriten）の取得＋記録のテスト。

使い方: python3 tools/test_oriten.py（venv が要る場合は /tmp/boat-test-venv/bin/python）

背景：2026-12-31 の P1・3番。オリ展は 2・3着の主因（軸1着・ヒモ外れ）
への対策の最有力候補だが、まず取得・記録だけを行い、スコア化はしない。
URL は boatcast の OriginalDisplayData.js から確認した実物：
  https://race.boatcast.jp/txt/{jcd}/bc_oriten_{YYYYMMDD}_{jcd}_{RR}.txt
（/hp_txt/ の bc_j_oriten は存在しない。無いファイルは 403 になる）

検証すること（通信はモック。実ファイルの内容はフィクスチャに埋め込む）:
  T1 桐生1R（2026-12-31・実物）：半周ラップ／まわり足／直線の3項目。
     項目名の全角スペースは除いて記録する（「直　線」→「直線」）。
  T2 住之江1R（2026-12-31・実物）：一周／まわり足の2項目。項目数は
     ファイルのものをそのまま使う（場ごとの対応表は持たない）。
  T3 status "2"（計測できず）：items は空、boats は空、status "2"。
  T4 形式が読めない・空：None。
  T5 計測できなかった艇の値は「-」→ None。
  T6 apply_oriten：レースJSONに反映される。氏名が食い違う艇は
     枠ずれの恐れがあるためその艇だけ更新しない。
  T7 fetch_oriten：ファイル無し（403）でも例外を投げず None を返し、
     state の連続403カウント・打ち切りフラグに触らない。
     （オリ展が無い場でもポーリングが止まらないことの保証）
  T8 fetch_oriten：打ち切り済み（state.aborted）の場合は取りに行かない。
"""

import datetime
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import update_race_data as u  # noqa: E402

PASS = 0
FAIL = 0


def check(name, got, want):
    global PASS, FAIL
    ok = got == want
    if ok:
        PASS += 1
    else:
        FAIL += 1
    print(f"{'PASS' if ok else 'FAIL'} {name}: got={got!r} want={want!r}")


# --- フィクスチャ（実ファイルの内容をそのまま） ---
KIRYU_1R = (
    "data=\n"
    "1\t3\n"
    "半周ラップ\tまわり足\t直　線\n"
    "1\t野田　　昇吾\t18.21\t4.81\t7.43\n"
    "2\t庄司　樹良々\t18.55\t4.86\t7.52\n"
    "3\t吉川　　晴人\t18.54\t4.50\t7.50\n"
    "4\t安藤　　裕貴\t18.84\t4.73\t7.46\n"
    "5\t今泉　　　徹\t18.66\t4.67\t7.52\n"
    "6\t山川　　雄大\t18.62\t4.59\t7.50\n"
)

SUMINOE_1R = (
    "data=\n"
    "1\t2\n"
    "一　周\tまわり足\n"
    "1\t寺田　　千恵\t36.49\t11.03\n"
    "2\t黒澤　めぐみ\t37.54\t11.55\n"
    "3\t樋口　由加里\t37.32\t11.59\n"
    "4\t北村　　寧々\t37.33\t11.57\n"
    "5\t三嶌　さらら\t37.31\t11.35\n"
    "6\t山田　　理央\t36.96\t11.42\n"
)


def make_race():
    # 氏名は出走表パース済みの形（norm_text 済み・半角スペース1つ）で入れる。
    # 生の TSV の全角スペースとは一致しないため、ここでは正規化済みの名前を使う。
    names = ["野田 昇吾", "庄司 樹良々", "吉川 晴人",
             "安藤 裕貴", "今泉 徹", "山川 雄大"]
    return {"rno": 1, "boats": [
        {"waku": i + 1, "name": n} for i, n in enumerate(names)]}


def main():
    # T1 桐生（3項目）
    p1 = u.parse_oriten_tsv(KIRYU_1R)
    check("T1 status が 1", p1["status"], "1")
    check("T1 項目名（全角スペース除去）", p1["items"],
          ["半周ラップ", "まわり足", "直線"])
    check("T1 1枠の値", p1["boats"][1]["values"],
          {"半周ラップ": 18.21, "まわり足": 4.81, "直線": 7.43})
    check("T1 6艇分", sorted(p1["boats"].keys()), [1, 2, 3, 4, 5, 6])
    check("T1 3枠のまわり足が最速", p1["boats"][3]["values"]["まわり足"], 4.5)

    # T2 住之江（2項目）
    p2 = u.parse_oriten_tsv(SUMINOE_1R)
    check("T2 status が 1", p2["status"], "1")
    check("T2 項目名（2項目）", p2["items"], ["一周", "まわり足"])
    check("T2 1枠の値", p2["boats"][1]["values"],
          {"一周": 36.49, "まわり足": 11.03})

    # T3 計測できず
    p3 = u.parse_oriten_tsv("data=\n2\t3\n一周\tまわり足\t直線\n")
    check("T3 status 2", p3["status"], "2")
    check("T3 項目は空", p3["items"], [])
    check("T3 艇は空", p3["boats"], {})

    # T4 読めない
    check("T4 空文字は None", u.parse_oriten_tsv(""), None)
    check("T4 data= 無しは None", u.parse_oriten_tsv("1\t3\n一周\n"), None)
    check("T4 status 不明は None",
          u.parse_oriten_tsv("data=\n9\t3\n一周\tまわり足\t直線\n"), None)

    # T5 「-」は None
    p5 = u.parse_oriten_tsv(
        "data=\n1\t3\n半周ラップ\tまわり足\t直　線\n"
        "1\t野田　　昇吾\t18.21\t-\t7.43\n"
        "2\t庄司　樹良々\t18.55\t4.86\t7.52\n")
    check("T5 「-」は None",
          p5["boats"][1]["values"]["まわり足"], None)
    check("T5 他の値は残る",
          p5["boats"][1]["values"]["半周ラップ"], 18.21)

    # T6 apply_oriten
    race = make_race()
    check("T6 反映できる", u.apply_oriten(race, p1), True)
    check("T6 oriten_status が入る", race.get("oriten_status"), "1")
    check("T6 oriten_items が入る", race.get("oriten_items"),
          ["半周ラップ", "まわり足", "直線"])
    check("T6 1枠の oriten が入る", race["boats"][0].get("oriten"),
          {"半周ラップ": 18.21, "まわり足": 4.81, "直線": 7.43})
    race2 = make_race()
    race2["boats"][0]["name"] = "別人 太郎"
    u.apply_oriten(race2, p1)
    check("T6 氏名が違う艇は更新しない",
          race2["boats"][0].get("oriten"), None)
    check("T6 氏名が合う艇は更新される",
          race2["boats"][1].get("oriten") is not None, True)
    race3 = make_race()
    check("T6 status 2 も反映できる", u.apply_oriten(race3, p3), True)
    check("T6 status 2 の oriten_status", race3.get("oriten_status"), "2")
    check("T6 status 2 の oriten_items", race3.get("oriten_items"), [])
    check("T6 parsed None は何もしない",
          u.apply_oriten(make_race(), None), False)

    # T7/T8 fetch_oriten（requests.get をモック）
    orig_get = u.requests.get

    class FakeResp:
        def __init__(self, status_code, content):
            self.status_code = status_code
            self.content = content

    _last_url = [""]

    def fake_get_403(url, headers=None, timeout=None):
        _last_url[0] = url
        raise u.requests.HTTPError("403")

    state = u.FetchState()
    u.requests.get = fake_get_403
    try:
        got = u.fetch_oriten("24", datetime.date(2026, 12, 31), 1, state)
        check("T7 403でも None（例外なし）", got, None)
        check("T7 連続403カウントは増えない",
              state.consecutive_403, 0)
        check("T7 打ち切りフラグは立たない", state.aborted, False)
        # 403が5回連続しても打ち切られない（無い場の全レース分）
        for _ in range(5):
            u.fetch_oriten("24", datetime.date(2026, 12, 31), 1, state)
        check("T7 403を繰り返しても打ち切られない",
              state.aborted, False)
        check("T7 URL が /txt/{jcd}/ 配下",
              _last_url[0],
              "https://race.boatcast.jp/txt/24/bc_oriten_20261231_24_01.txt")
    finally:
        u.requests.get = orig_get

    def fake_get_ok_capture(url, headers=None, timeout=None):
        _last_url[0] = url
        return FakeResp(200, KIRYU_1R.encode("utf-8"))

    class FakeState:
        aborted = True

    u.requests.get = fake_get_ok_capture
    try:
        _last_url[0] = ""
        check("T8 打ち切り済みは取りに行かない",
              u.fetch_oriten("01", datetime.date(2026, 12, 31), 1,
                             FakeState()), None)
        check("T8 打ち切り済みはリクエストしない", _last_url[0], "")
        got2 = u.fetch_oriten("01", datetime.date(2026, 12, 31), 1,
                              u.FetchState())
        check("T8 正常時はパース結果が返る",
              got2["items"], ["半周ラップ", "まわり足", "直線"])
    finally:
        u.requests.get = orig_get

    print(f"\nPASS {PASS} / FAIL {FAIL}")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
