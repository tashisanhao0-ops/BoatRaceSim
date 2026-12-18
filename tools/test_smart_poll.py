#!/usr/bin/env python3
"""締切時刻ベースのスマート・ポーリング（2026-12-18）のテスト。

使い方: python3 tools/test_smart_poll.py

背景：GitHub Actions の定時起動が信頼できず、ポーリングが止まる。
ポーリング自体も2分おきに全場分の sui TSV・展示・オッズを取っており、
無駄なリクエストが多い。締切時刻ベースで「必要な作業だけ」を取ると、
boatcast / boatrace.jp へのリクエストを減らせる。

検証すること（通信は全てモック）:
  S1 展示が全艇分そろったレースは beforeinfo を再取得しない
     （fetch_beforeinfo が呼ばれない）。diag は ok（スキップ理由つき）で、
     ハートビート集計では exhibition_fetched に入る扱い。
  S2 展示が未完了のレースは窓内なら取得する。
  S3 今 tick で作業が無く、潮位が全レース分そろった場は sui TSV も
     含めてスキップする（fetch_sui_weather が呼ばれない）。
  S4 潮位が未設定のレースがある場は sui を取る（自己修復のため）。
  S5 next-due：14:00 の丸亀で次作業は 1R のオッズ窓（14:21）まで 1260秒。
  S6 next-due：全ての窓を過ぎたら none。
  S7 race_work_status の境界：展示窓は締切20分前に開く、オッズ窓は
     締切60分前に開く、結果は締切+3分〜+120分。
"""
import datetime
import io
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


DEADLINES = {1: "15:21", 2: "15:45", 3: "16:08", 4: "16:35", 5: "17:00", 6: "17:25"}


def make_boat(w, exhibition_time=None):
    return {"waku": w, "name": f"選手{w}", "class": "B1",
            "motor_quinella": 30.0, "win_rate": 5.0,
            "exhibition_time": exhibition_time, "exhibition_st": None,
            "exhibition_f": False, "tilt": None}


def make_race(rno, result=None, tide="toward_low", exhibition_time=None):
    return {
        "rno": rno, "deadline": DEADLINES[rno], "grade": "", "entry": "1-2-3-4-5-6",
        "boats": [make_boat(w, exhibition_time) for w in range(1, 7)],
        "weather": {"temp": 12.0, "condition": "晴", "wind_speed": 3,
                    "wind_dir": "東", "water_temp": 16.0, "wave": 3},
        "result": result, "prev_inside_win": False, "prev_big_payout": False,
        "night_temp_drop": False, "tide": tide,
    }


def write_fixture(tmp, races, tide_times=None):
    with open(os.path.join(tmp, "races_today_15.json"), "w", encoding="utf-8") as f:
        json.dump({"date": "2026-12-16",
                   "venue": {"jcd": "15", "name": "丸亀", "title": "",
                             "tide_times": tide_times},
                   "races": races}, f, ensure_ascii=False)


class MockedFetch:
    """update_venue の通信関数を差し替える。呼び出し回数を数える。"""

    def __init__(self):
        self.beforeinfo_calls = []
        self.sui_calls = []
        self.odds_calls = []
        self.result_calls = []
        self.sui_return = None
        self._orig = {}

    def __enter__(self):
        self._orig["fetch_beforeinfo"] = u.fetch_beforeinfo
        self._orig["fetch_sui_weather"] = u.fetch_sui_weather
        self._orig["fetch_trifecta_odds"] = u.fetch_trifecta_odds
        self._orig["fetch_result_for_race"] = u.fetch_result_for_race
        self._orig["fetch_race_page"] = u.fetch_race_page
        self._orig["sleep"] = u.time.sleep

        def fake_beforeinfo(jcd, date, rno, state):
            self.beforeinfo_calls.append(rno)
            return {"boats": {}, "entry": None, "weather": None}, "stub", 200

        def fake_sui(jcd, date, state):
            self.sui_calls.append(jcd)
            return self.sui_return

        def fake_odds(jcd, date, rno, state):
            self.odds_calls.append(rno)
            return None

        def fake_result(race, jcd, hd, state, diag):
            self.result_calls.append(race["rno"])
            return False

        u.fetch_beforeinfo = fake_beforeinfo
        u.fetch_sui_weather = fake_sui
        u.fetch_trifecta_odds = fake_odds
        u.fetch_result_for_race = fake_result
        u.fetch_race_page = lambda url, state: (_ for _ in ()).throw(
            AssertionError(f"unexpected fetch_race_page: {url}"))
        u.time.sleep = lambda s: None
        return self

    def __exit__(self, *exc):
        u.fetch_beforeinfo = self._orig["fetch_beforeinfo"]
        u.fetch_sui_weather = self._orig["fetch_sui_weather"]
        u.fetch_trifecta_odds = self._orig["fetch_trifecta_odds"]
        u.fetch_result_for_race = self._orig["fetch_result_for_race"]
        u.fetch_race_page = self._orig["fetch_race_page"]
        u.time.sleep = self._orig["sleep"]
        return False


def run_tick(now_hhmm, races):
    """フィクスチャを書いて beforeinfo を1 tick 回す。戻り値:
    (races_by_rno, diag, mocked)。"""
    tmp = tempfile.mkdtemp()
    write_fixture(tmp, races)
    mocked = MockedFetch()
    mocked.__enter__()
    try:
        now = datetime.datetime(2026, 12, 16, int(now_hhmm[:2]), int(now_hhmm[3:]),
                                tzinfo=u.JST)
        races_out, _venue, diag = u.update_venue(
            "15", datetime.date(2026, 12, 16), "beforeinfo",
            u.FetchState(), tmp, now_jst=now)
    finally:
        mocked.__exit__()
    return {r["rno"]: r for r in races_out}, diag, mocked


# --- S1: 展示がそろったレースは再取得しない ---
# 17:10、6R（締切17:25、窓内）の展示が全艇分そろっている。
# 1〜5R には結果を入れて結果拾いの邪魔をしない（5R は+10分で窓内だが
# 結果ありのため取りに行かない）。
races_s1 = [make_race(r, exhibition_time=6.8 if r == 6 else None) for r in range(1, 7)]
for r in races_s1[:5]:
    r["result"] = {"finish": [1, 2, 3, 4, 5, 6], "payout": 500,
                   "trifecta": "1-2-3", "kimarite": "逃げ"}
out1, diag1, m1 = run_tick("17:10", races_s1)
check("S1 展示完了の6Rは fetch_beforeinfo されない", m1.beforeinfo_calls, [])
check("S1 6R の diag は ok（スキップ）",
      diag1["races"][6]["beforeinfo"]["status"], "ok")
check("S1 6R の diag 理由にスキップとある",
      "スキップ" in diag1["races"][6]["beforeinfo"]["reason"], True)

# --- S2: 展示が未完了のレースは窓内なら取得する ---
races_s2 = [make_race(r) for r in range(1, 7)]
for r in races_s2[:5]:
    r["result"] = {"finish": [1, 2, 3, 4, 5, 6], "payout": 500,
                   "trifecta": "1-2-3", "kimarite": "逃げ"}
out2, diag2, m2 = run_tick("17:10", races_s2)
check("S2 展示未完了の6Rは fetch_beforeinfo される", m2.beforeinfo_calls, [6])
check("S2 6R の diag は no_exhibition（モックが空を返すため）",
      diag2["races"][6]["beforeinfo"]["status"], "no_exhibition")

# --- S3: 作業が無い場は sui も含めてスキップ ---
# 14:00、全レースの締切は81分以上先。展示窓（20分）・オッズ窓（60分）・
# 結果窓（締切後）のいずれにも入らない。潮位は全レース分そろっている。
races_s3 = [make_race(r) for r in range(1, 7)]
out3, diag3, m3 = run_tick("14:00", races_s3)
check("S3 アイドルな場は sui を取らない", m3.sui_calls, [])
check("S3 アイドルな場は展示を取らない", m3.beforeinfo_calls, [])
check("S3 アイドルな場はオッズを取らない", m3.odds_calls, [])
check("S3 アイドルな場は結果を取らない", m3.result_calls, [])
check("S3 レースは前回値のまま返る", len(out3), 6)

# --- S4: 潮位が未設定なら sui を取る（自己修復） ---
races_s4 = [make_race(r, tide=None) for r in range(1, 7)]
out4, diag4, m4 = run_tick("14:00", races_s4)
check("S4 潮位未設定の場は sui を取る", m4.sui_calls, ["15"])

# --- S5: next-due（14:00 の丸亀） ---
# 1R 締切15:21：オッズ窓は14:21（1260秒後）、展示窓は15:01（3660秒後）。
# 結果はまだ無い。最小は1260秒。
tmp5 = tempfile.mkdtemp()
write_fixture(tmp5, [make_race(r) for r in range(1, 7)])
buf = io.StringIO()
old_stdout = sys.stdout
sys.stdout = buf
try:
    rc = u.run_next_due(datetime.date(2026, 12, 16), None, tmp5,
                        datetime.datetime(2026, 12, 16, 14, 0, tzinfo=u.JST))
finally:
    sys.stdout = old_stdout
first_line = buf.getvalue().splitlines()[0]
check("S5 next-due は 1260秒（1R オッズ窓 14:21）", first_line,
      "NEXT_DUE_SECONDS=1260")
check("S5 next-due の終了コード", rc, 0)

# --- S6: next-due（全ての窓を過ぎたら none） ---
# 23:00、最終締切17:25の+120分（19:25）も過ぎている。
buf6 = io.StringIO()
sys.stdout = buf6
try:
    rc6 = u.run_next_due(datetime.date(2026, 12, 16), None, tmp5,
                         datetime.datetime(2026, 12, 16, 23, 0, tzinfo=u.JST))
finally:
    sys.stdout = old_stdout
check("S6 窓を過ぎたら next-due は none",
      buf6.getvalue().splitlines()[0], "NEXT_DUE_SECONDS=none")

# --- S7: race_work_status の境界 ---
JST = u.JST


def race_at(deadline, **kw):
    r = make_race(1, **kw)
    r["deadline"] = deadline
    return r


# 展示窓：締切20分前に開く（オッズは fresh にして分離する）
ne, _no, _nr, d = u.race_work_status(race_at("15:21"), datetime.datetime(2026, 12, 16, 15, 1, tzinfo=JST))
check("S7a 締切20分前ちょうどは展示が必要", (ne, d), (True, 0.0))
_r7b = race_at("15:21")
_r7b["odds"] = {"trifecta": {"1-2-3": 10.0},
                "updated_at": "2026-12-16T15:00:00+09:00"}
ne, _no, _nr, d = u.race_work_status(_r7b, datetime.datetime(2026, 12, 16, 15, 0, tzinfo=JST))
check("S7b 締切21分前は展示不要・60秒後", (ne, d), (False, 60.0))
# オッズ窓：締切60分前に開く
_ne, no, _nr, d = u.race_work_status(race_at("15:21"), datetime.datetime(2026, 12, 16, 14, 21, tzinfo=JST))
check("S7c 締切60分前ちょうどはオッズが必要", (no, d), (True, 0.0))
_ne, no, _nr, d = u.race_work_status(race_at("15:21"), datetime.datetime(2026, 12, 16, 14, 20, tzinfo=JST))
check("S7d 締切61分前はオッズ不要・60秒後", (no, d), (False, 60.0))
# 結果窓：締切+3分〜+120分
_ne, _no, nr, d = u.race_work_status(race_at("17:00"), datetime.datetime(2026, 12, 16, 17, 3, tzinfo=JST))
check("S7e 締切+3分ちょうどは結果が必要", (nr, d), (True, 0.0))
_ne, _no, nr, d = u.race_work_status(race_at("17:00"), datetime.datetime(2026, 12, 16, 17, 2, tzinfo=JST))
check("S7f 締切+2分は結果不要・60秒後", (nr, d), (False, 60.0))
_ne, _no, nr, d = u.race_work_status(race_at("17:00"), datetime.datetime(2026, 12, 16, 19, 0, tzinfo=JST))
check("S7g 締切+120分ちょうどは結果が必要", (nr, d), (True, 0.0))
_ne, _no, nr, d = u.race_work_status(race_at("17:00"), datetime.datetime(2026, 12, 16, 19, 1, tzinfo=JST))
check("S7h 締切+121分は結果不要・なし", (nr, d), (False, None))
# 展示完了なら展示窓でも不要（オッズ・結果も窓外なら遅延なし）
r_done = race_at("15:21", exhibition_time=6.8)
r_done["result"] = {"finish": [1, 2, 3, 4, 5, 6]}
ne, no, nr, d = u.race_work_status(r_done, datetime.datetime(2026, 12, 16, 15, 10, tzinfo=JST))
check("S7i 展示完了・結果ありなら展示不要（オッズは窓内で必要）",
      (ne, nr), (False, False))
check("S7j 展示完了でもオッズは窓内なら必要", no, True)

print("ALL PASS" if failures == 0 else f"{failures} FAILURES")
sys.exit(0 if failures == 0 else 1)
