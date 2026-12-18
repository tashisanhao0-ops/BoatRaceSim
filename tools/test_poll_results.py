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
     6R 17:25）で、締切+3分以降の結果が無いレース（2〜5R）すべてに
     結果が入り、決まり手も入る。1R（結果あり）は取り直さない。
     6R（締切前）は取りに行かない。
     （2026-12-18：+30分の上限を撤廃し、後にGemini監修の指摘で
     +120分（2時間）の上限に変更。ポーリング停止時の取りこぼしを
     次回 tick で埋めつつ、中止・順延レースの無限リトライを防ぐ。
     120分を超えた分は 22:00 ジョブ任せ）
  T2 境界：締切+3分ちょうど（17:03）は取りに行く。
  T3 境界：締切+31分（17:31）も120分以内なので取りに行く
     （旧+30分上限では窓の外だった）。
  T4 結果が入ったレースの次レースの前走フラグが再計算される
     （5R の勝ち馬 3・払戻 17,010円 → 6R は prev_inside_win=False、
     prev_big_payout=True）。
  T5 境界：締切+120分を超えたレース（18:00の2Rは+135分）は
     取りに行かない（22:00ジョブ任せ）。

結果の取得は Open API 経路をモックする（2026-12-16 commit 0a2b7c1 で
boatrace.jp HTML から Open API に切り替わったため、旧版の
fetch_race_page モックでは結果が入らなくなっていた。2026-12-17 修正）。
fetch_openapi_day が合成の日次ファイルを返し、fetch_result_for_race の
呼び出しを数えて「どのレースを取りに行ったか」を検証する。
fetch_race_page は厳密に禁止（呼ばれたら AssertionError）し、HTML
フォールバックに落ちていないことを保証する。オッズ取得もモックする。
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
# Open API 日次ファイル（合成）。丸亀（jcd 15）の全レースに、旧HTML
# フィクスチャと同じ結果を入れる：着順 [3,1,6,2,4,5]、3連単 3-1-6、
# ¥17,010、決まり手 まくり差し。parse_openapi_result の入力形に合わせる。
def make_openapi_day():
    races = {}
    for rno in range(1, 7):
        racers = {}
        # place -> entry の対応：1着=3枠、2着=1枠、3着=6枠、4着=2枠、
        # 5着=4枠、6着=5枠。finish は place 順の entry で [3,1,6,2,4,5]。
        for place, entry in [(1, 3), (2, 1), (3, 6), (4, 2), (5, 4), (6, 5)]:
            racers[str(entry)] = {"place_number": place, "entry_number": entry}
        races[str(rno)] = {
            "result": {
                "racers": racers,
                "payouts": {"trifecta": [{"combination": "3-1-6",
                                           "amount": 17010}]},
                "technique_number_source": "まくり差し",
                "air_temperature": 12,
                "weather_number_source": "晴",
                "wind_speed": 3,
                "wind_direction_number_source": "東",
                "water_temperature": 16,
                "wave_height": 3,
            }
        }
    return {"programs": {"stadiums": {"15": {"races": races}}}}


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
    戻り値: (races_by_rno, result_calls, diag)。
    result_calls は fetch_result_for_race が呼ばれたレース番号の列
    （窓ロジックの検証用。Open API は日次ファイル1回で済むため、取得
    回数ではレースを数えられない）。"""
    tmp = tempfile.mkdtemp()
    races = [make_race(r) for r in range(1, 7)]
    # 1R は結果あり（手動の results run が入れた想定）。取り直してはいけない。
    races[0]["result"] = {"finish": [1, 2, 3, 4, 5, 6], "payout": 500,
                         "trifecta": "1-2-3", "kimarite": "逃げ"}
    with open(os.path.join(tmp, "races_today_15.json"), "w", encoding="utf-8") as f:
        json.dump({"date": "2026-12-16",
                   "venue": {"jcd": "15", "name": "丸亀", "title": "", "tide_times": None},
                   "races": races}, f, ensure_ascii=False)
    result_calls = []
    orig_fetch_openapi_day = u.fetch_openapi_day
    orig_fetch_result = u.fetch_result_for_race
    orig_fetch_race_page = u.fetch_race_page
    orig_fetch_beforeinfo = u.fetch_beforeinfo
    orig_fetch_sui = u.fetch_sui_weather
    orig_fetch_odds = u.fetch_trifecta_odds
    orig_sleep = u.time.sleep

    def counting_fetch_result(race, jcd, hd, state, diag):
        result_calls.append(race["rno"])
        return orig_fetch_result(race, jcd, hd, state, diag)

    u.fetch_openapi_day = lambda date_str, state: make_openapi_day()
    u.fetch_result_for_race = counting_fetch_result
    u.fetch_race_page = lambda url, state: (_ for _ in ()).throw(
        AssertionError(f"unexpected fetch_race_page (HTML fallback): {url}"))
    u.fetch_beforeinfo = lambda jcd, date, rno, state: (
        {"boats": {}, "entry": None, "weather": None}, "stub", 200)
    u.fetch_sui_weather = lambda jcd, date, state: None
    u.fetch_trifecta_odds = lambda jcd, date, rno, state: None
    u.time.sleep = lambda s: None
    try:
        now = datetime.datetime(2026, 12, 16, int(now_hhmm[:2]), int(now_hhmm[3:]),
                                tzinfo=u.JST)
        races_out, _venue, diag = u.update_venue(
            "15", datetime.date(2026, 12, 16), "beforeinfo",
            u.FetchState(), tmp, now_jst=now)
    finally:
        u.fetch_openapi_day = orig_fetch_openapi_day
        u.fetch_result_for_race = orig_fetch_result
        u.fetch_race_page = orig_fetch_race_page
        u.fetch_beforeinfo = orig_fetch_beforeinfo
        u.fetch_sui_weather = orig_fetch_sui
        u.fetch_trifecta_odds = orig_fetch_odds
        u.time.sleep = orig_sleep
    return {r["rno"]: r for r in races_out}, result_calls, diag


# --- T1: 17:10 の tick ---
races, calls, diag = run_poll("17:10")
check("T1 5R に結果が入る", races[5]["result"] is not None, True)
check("T1 5R 着順", races[5]["result"]["finish"], [3, 1, 6, 2, 4, 5])
check("T1 5R 3連単", races[5]["result"]["trifecta"], "3-1-6")
check("T1 5R 払戻", races[5]["result"]["payout"], 17010)
check("T1 5R 決まり手", races[5]["result"]["kimarite"], "まくり差し")
check("T1 1R は取り直さない（結果が変わらない）",
      races[1]["result"]["trifecta"], "1-2-3")
check("T1 2R も結果が入る（+85分・120分以内）", races[2]["result"] is not None, True)
check("T1 3R も結果が入る（+62分）", races[3]["result"] is not None, True)
check("T1 4R も結果が入る（+35分）", races[4]["result"] is not None, True)
check("T1 6R は結果なし（締切前）", races[6]["result"], None)
check("T1 結果の取得は 2〜5R の4回", calls, [2, 3, 4, 5])
check("T1 5R の diag は ok", diag["races"][5]["result"]["status"], "ok")

# --- T4: 前走フラグの再計算 ---
check("T4 6R prev_inside_win=False（5R の勝ち馬は3枠）",
      races[6]["prev_inside_win"], False)
check("T4 6R prev_big_payout=True（5R 17,010円 ≥ 10,000円）",
      races[6]["prev_big_payout"], True)

# --- T2: 境界 +3分 ---
# 17:03 では 5R（+3分）だけでなく 4R（+28分）も窓の中に入る。
# 120分以内なので 2R（+78分）・3R（+55分）も取りに行く。
races2, calls2, _ = run_poll("17:03")
check("T2 +3分ちょうどは取りに行く", races2[5]["result"] is not None, True)
check("T2 4R も窓の中（+28分）で取りに行く", races2[4]["result"] is not None, True)
check("T2 2R・3R も120分以内で取りに行く",
      races2[2]["result"] is not None and races2[3]["result"] is not None, True)
check("T2 取得は 2〜5R の4回", calls2, [2, 3, 4, 5])

# --- T3: 境界 +31分 ---
# 17:31 では 5R（+31分）も120分以内なので取りに行く。6R（+6分）も窓の中。
# 2〜4R も同様に取りに行く。
races3, calls3, _ = run_poll("17:31")
check("T3 +31分も取りに行く（120分以内）", races3[5]["result"] is not None, True)
check("T3 6R は窓の中（+6分）で取りに行く", races3[6]["result"] is not None, True)
check("T3 取得は 2〜6R の5回", calls3, [2, 3, 4, 5, 6])

# --- T5: 境界 +120分 ---
# 18:00 では 2R（15:45 → +135分）は120分を超えているため取りに行かない
# （22:00ジョブ任せ）。3R（+112分）・4R（+85分）・5R（+60分）・
# 6R（+35分）は120分以内なので取りに行く。
races5, calls5, _ = run_poll("18:00")
check("T5 2R は+135分で取りに行かない", races5[2]["result"], None)
check("T5 3R は+112分で取りに行く", races5[3]["result"] is not None, True)
check("T5 4R・5R・6R も取りに行く",
      races5[4]["result"] is not None and races5[5]["result"] is not None
      and races5[6]["result"] is not None, True)
check("T5 取得は 3〜6R の4回", calls5, [3, 4, 5, 6])

print("ALL PASS" if failures == 0 else f"{failures} FAILURES")
sys.exit(0 if failures == 0 else 1)
