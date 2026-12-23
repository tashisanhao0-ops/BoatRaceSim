#!/usr/bin/env python3
"""レース日（04:00 JST で切り替わり）のテスト。

使い方: python3 tools/test_race_day.py

背景：2026-12-23 00:50 JST、深夜のポーリングが暦の新日で出走表を取って
new-date ファイルを書き、アプリが新日に切り替わって前日の結果が見えなく
なった（徳山のファイルが date=2026-12-23 で書き換わった）。友達からの
要望「2時頃まで結果を見たい」に対応し、レース日は 04:00 JST で切り替わる
ことにした。00:00〜03:59 は前日をレース日とし、04:00 以降は当日とする。
新しい日の出走表は 04:00 JST の racelist 実行で初めて取りに行く。

検証すること（通信なし）:
  R1 03:59 JST は前日がレース日
  R2 04:00 JST は当日がレース日
  R3 00:00 JST は前日がレース日
  R4 22:00 JST は当日がレース日
  R5 12:00 JST は当日がレース日
  R6 月またぎ：2027-01-01 02:30 JST は 2026-12-31 がレース日
  R7 --date の明示指定はカットオフより優先する
  R8 race_day()（引数なし）は date を返す
  R9 04:00 ちょうどの racelist 実行が新しい日を向く（hour==4 は当日扱い）
"""
import datetime
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import update_race_data as u  # noqa: E402

failures = 0


def check(name, got, want):
    global failures
    ok = got == want
    if not ok:
        failures += 1
    print(f"{'PASS' if ok else 'FAIL'} {name}: got={got!r} want={want!r}")


def jst(y, m, d, hh, mm=0):
    return datetime.datetime(y, m, d, hh, mm, tzinfo=u.JST)


D = datetime.date

# R1 03:59 JST は前日がレース日
check("R1 03:59 -> prev day", u.race_day(jst(2026, 12, 23, 3, 59)), D(2026, 12, 22))
# R2 04:00 JST は当日がレース日
check("R2 04:00 -> today", u.race_day(jst(2026, 12, 23, 4, 0)), D(2026, 12, 23))
# R3 00:00 JST は前日がレース日
check("R3 00:00 -> prev day", u.race_day(jst(2026, 12, 23, 0, 0)), D(2026, 12, 22))
# R4 22:00 JST は当日がレース日
check("R4 22:00 -> today", u.race_day(jst(2026, 12, 23, 22, 0)), D(2026, 12, 23))
# R5 12:00 JST は当日がレース日
check("R5 12:00 -> today", u.race_day(jst(2026, 12, 23, 12, 0)), D(2026, 12, 23))
# R6 月またぎ：2027-01-01 02:30 JST は 2026-12-31 がレース日
check("R6 2027-01-01 02:30 -> 2026-12-31",
      u.race_day(jst(2027, 1, 1, 2, 30)), D(2026, 12, 31))
# R7 --date の明示指定はカットオフより優先する
check("R7 explicit --date wins at 02:00",
      u.resolve_target_date("2026-12-23", jst(2026, 12, 23, 2, 0)), D(2026, 12, 23))
check("R7 explicit --date wins at 04:00",
      u.resolve_target_date("2026-12-20", jst(2026, 12, 23, 4, 0)), D(2026, 12, 20))
check("R7 no --date at 02:00 -> prev day",
      u.resolve_target_date(None, jst(2026, 12, 23, 2, 0)), D(2026, 12, 22))
check("R7 no --date at 04:00 -> today",
      u.resolve_target_date(None, jst(2026, 12, 23, 4, 0)), D(2026, 12, 23))
# R8 race_day()（引数なし）は date を返す
got = u.race_day()
check("R8 race_day() returns date", isinstance(got, datetime.date), True)
# R9 04:00 ちょうどの racelist 実行が新しい日を向く（hour==4 は当日扱い）
check("R9 racelist at 04:00 -> new day",
      u.resolve_target_date(None, jst(2026, 12, 24, 4, 0)), D(2026, 12, 24))

print("ALL PASS" if failures == 0 else f"{failures} FAILURES")
sys.exit(0 if failures == 0 else 1)
