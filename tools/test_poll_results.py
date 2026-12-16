#!/usr/bin/env python3
"""ポーリング中の結果拾い（beforeinfo モード）のテスト。

使い方: python3 tools/test_poll_results.py

背景：2026-12-16 17:10 に「永遠に結果のとこ表示されんで」と指摘された。
原因は、結果は 22:00 の results ジョブでしか取っておらず、2分おきの
ポーリングは直前情報（展示）だけを取っていたため。日中はレースが終わっても
結果がアプリに出なかった。このテストは、ポーリングの各 tick で終わった
ばかりのレースの結果が拾われることを確かめる。

検証すること（通信は全てモック。VM からは boatrace.jp が 403 のため）:
  T1 17:10 の丸亀（1R 15:21・2R 15:45・3R 16:08・4R 16:35・5R 17:00・
     6R 17:25）で、締切+10分の 5R だけ結果が入り、決まり手も入る。
     1R（結果あり）は取り直さない。2〜4R（+30分超）は 22:00 ジョブ任せで
     取りに行かない。6R（締切前）は取りに行かない。
  T2 境界：締切+3分ちょうど（17:03）は取りに行く。
  T3 境界：締切+31分（17:31）は取りに行かない。
  T4 結果が入ったレースの次レースの前走フラグが再計算される
     （5R の勝ち馬 3・払戻 17,010円 → 6R は prev_inside_win=False、
     prev_big_payout=True）。
"""
import datetime
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import update_race_data as u  # noqa: E402

failures = 0


def check(name, got, want):
    global failures
    ok = got == want
    if not ok:
        failures += 1
    print(f"{'PASS' if ok else 'FAIL'} {name}: got={got!r} want={want!r}")


# --- フィクスチャ ---
# tools/test_kimarite_fetcher.py と同じ最小の結果ページHTML。
# 着順 [3,1,6,2,4,5]、3連単 3-1-6、¥17,010、決まり手 まくり差し。
RESULT_HTML = """<html><body>
<table class="is-w495"><tr><th>着順</th><th>枠</th></tr>
<tr><td>1</td><td>3</td></tr><tr><td>2</td><td>1</td></tr>
<tr><td>3</td><td>6</td></tr><tr><td>4</td><td>2</td></tr>
<tr><td>5</td><td>4</td></tr><tr><td>6</td><td>5</td></tr></table>
<table class="is-w495"><tr><th>スタート情報</th></tr><tr><td>1</td></tr></table>
<table class="is-w495"><tr><th>勝式</th><th>組番</th><th>払戻金</th></tr>
<tr><td>3連単</td><td>3-1-6</td><td>¥17,010</td></tr></table>
<table><tr><th>決まり手</th></tr><tr><td>まくり差し</td></tr></table>
</body></html>"""

DEADLINES = {1: "15:21", 2: "15:45", 3: "16:08", 4: "16:35", 5: "17:00", 6: "17:25"}


def make_race(rno, result=None):
    return {
        "rno": rno, "deadline": DEADLINES[rno], "grade": "", "entry": "1-2-3-4-5-6",
        "boats": [
            {"waku": w, "name": f"選手{w}", "class": "B1",
             "motor_quinella": 30.0, "win_rate": 5.0,
             "exhibition_time": None, "exhibition_st": None,
             "exhibition_f": False, "tilt": None}
            for w in range(1, 7)
        ],
        "weather": {"temp": 12.0, "condition": "晴", "wind_speed": 3,
                    "wind_dir": "東", "water_temp": 16.0, "wave": 3},
        "result": result, "prev_inside_win": False, "prev_big_payout": False,
        "night_temp_drop": False, "tide": "toward_low",
    }


def run_poll(now_hhmm):
    """フィクスチャの場ファイルを作り、beforeinfo モードで 1 tick 回す。
    戻り値: (races_by_rno, fetch_calls, diag)。"""
    tmp = tempfile.mkdtemp()
    races = [make_race(r) for r in range(1, 7)]
    # 1R は結果あり（手動の results run が入れた想定）。取り直してはいけない。
    races[0]["result"] = {"finish": [1, 2, 3, 4, 5, 6], "payout": 500,
                         "trifecta": "1-2-3", "kimarite": "逃げ"}
    with open(os.path.join(tmp, "races_today_15.json"), "w", encoding="utf-8") as f:
        json.dump({"date": "2026-12-16",
                   "venue": {"jcd": "15", "name": "丸亀", "title": "", "tide_times": None},
                   "races": races}, f, ensure_ascii=False)
    fetch_calls = []
    orig_fetch_race_page = u.fetch_race_page
    orig_fetch_beforeinfo = u.fetch_beforeinfo
    orig_fetch_sui = u.fetch_sui_weather
    orig_sleep = u.time.sleep
    u.fetch_race_page = lambda url, state: (
        fetch_calls.append(url) or (RESULT_HTML, 200)
    ) if "raceresult" in url else (_ for _ in ()).throw(
        AssertionError(f"unexpected fetch_race_page: {url}"))
    u.fetch_beforeinfo = lambda jcd, date, rno, state: (
        {"boats": {}, "entry": None, "weather": None}, "stub", 200)
    u.fetch_sui_weather = lambda jcd, date, state: None
    u.time.sleep = lambda s: None
    try:
        now = datetime.datetime(2026, 12, 16, int(now_hhmm[:2]), int(now_hhmm[3:]),
                                tzinfo=u.JST)
        races_out, _venue, diag = u.update_venue(
            "15", datetime.date(2026, 12, 16), "beforeinfo",
            u.FetchState(), tmp, now_jst=now)
    finally:
        u.fetch_race_page = orig_fetch_race_page
        u.fetch_beforeinfo = orig_fetch_beforeinfo
        u.fetch_sui_weather = orig_fetch_sui
        u.time.sleep = orig_sleep
    return {r["rno"]: r for r in races_out}, fetch_calls, diag


# --- T1: 17:10 の tick ---
races, calls, diag = run_poll("17:10")
check("T1 5R に結果が入る", races[5]["result"] is not None, True)
check("T1 5R 着順", races[5]["result"]["finish"], [3, 1, 6, 2, 4, 5])
check("T1 5R 3連単", races[5]["result"]["trifecta"], "3-1-6")
check("T1 5R 払戻", races[5]["result"]["payout"], 17010)
check("T1 5R 決まり手", races[5]["result"]["kimarite"], "まくり差し")
check("T1 1R は取り直さない（結果が変わらない）",
      races[1]["result"]["trifecta"], "1-2-3")
check("T1 2R は結果なし（+85分・22:00任せ）", races[2]["result"], None)
check("T1 3R は結果なし（+62分）", races[3]["result"], None)
check("T1 4R は結果なし（+35分）", races[4]["result"], None)
check("T1 6R は結果なし（締切前）", races[6]["result"], None)
check("T1 結果ページの取得は 5R の1回だけ", len(calls), 1)
check("T1 取得したのは 5R の結果ページ", "rno=5" in calls[0] if calls else False, True)
check("T1 5R の diag は ok", diag["races"][5]["result"]["status"], "ok")

# --- T4: 前走フラグの再計算 ---
check("T4 6R prev_inside_win=False（5R の勝ち馬は3枠）",
      races[6]["prev_inside_win"], False)
check("T4 6R prev_big_payout=True（5R 17,010円 ≥ 10,000円）",
      races[6]["prev_big_payout"], True)

# --- T2: 境界 +3分 ---
# 17:03 では 5R（+3分）だけでなく 4R（+28分）も窓の中に入る。
races2, calls2, _ = run_poll("17:03")
check("T2 +3分ちょうどは取りに行く", races2[5]["result"] is not None, True)
check("T2 4R も窓の中（+28分）で取りに行く", races2[4]["result"] is not None, True)
check("T2 取得は 4R・5R の2回", len(calls2), 2)
check("T2 取得したのは 4R・5R", sorted("rno=4" in c or "rno=5" in c for c in calls2), [True, True])

# --- T3: 境界 +31分 ---
# 17:31 では 5R（+31分）は窓の外だが、6R（+6分）は窓の中に入る。
races3, calls3, _ = run_poll("17:31")
check("T3 +31分は取りに行かない", races3[5]["result"], None)
check("T3 6R は窓の中（+6分）で取りに行く", races3[6]["result"] is not None, True)
check("T3 取得は 6R の1回", len(calls3), 1)
check("T3 取得したのは 6R", "rno=6" in calls3[0] if calls3 else False, True)

print("ALL PASS" if failures == 0 else f"{failures} FAILURES")
sys.exit(0 if failures == 0 else 1)
