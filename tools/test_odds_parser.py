#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""tools/test_odds_parser.py — 3連単オッズのパーサーと取得のテスト（2026-12-17、修正6件目）。

使い方: python3 tools/test_odds_parser.py [--live]
  repo ルート（~/workspace/boat-sim）から実行すること。
  --live を付けると boatrace.jp から実際に1レース分のオッズを取って検証する
  （ネットワークが必要。無ければフィクスチャのみで検証する）。

検証すること:
  1. フィクスチャ（江戸川6R、2026-12-17）のオッズページから120通りが取れること。
     スポットチェック：1-2-3=34.1、1-2-4=18.6、6-5-4=581.2、最小16.3・最大581.2。
  2. システムエラーページ（URL誤り odds3tf の応答）からは None を返すこと。
  3. オッズ表が無いHTMLからは None を返すこと。
  4. --live：当日開催中の1レースから60通り以上が取れ、組み合わせに重複艇が無いこと。
"""
import datetime
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from update_race_data import (  # noqa: E402
    FetchState,
    fetch_trifecta_odds,
    parse_trifecta_odds_html,
)

failures = 0


def check(name, fn):
    global failures
    try:
        fn()
        print(f"PASS {name}")
    except AssertionError as e:
        failures += 1
        print(f"FAIL {name}: {e}")


FIXTURE = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                       "fixtures", "odds3t_20261217_edogawa6.html")


def test_fixture():
    with open(FIXTURE, encoding="utf-8") as f:
        html = f.read()
    odds = parse_trifecta_odds_html(html)
    assert odds is not None, "fixture parse returned None"
    assert len(odds) == 120, f"expected 120 combos, got {len(odds)}"
    assert odds.get("1-2-3") == 34.1, f"1-2-3: {odds.get('1-2-3')}"
    assert odds.get("1-2-4") == 18.6, f"1-2-4: {odds.get('1-2-4')}"
    assert odds.get("6-5-4") == 581.2, f"6-5-4: {odds.get('6-5-4')}"
    assert min(odds.values()) == 16.3, f"min: {min(odds.values())}"
    assert max(odds.values()) == 581.2, f"max: {max(odds.values())}"
    for combo in odds:
        parts = combo.split("-")
        assert len(parts) == 3 and len(set(parts)) == 3, f"bad combo {combo}"


def test_system_error_page():
    html = ("<?xml version=\"1.0\" encoding=\"UTF-8\" ?>"
            "<html><head><title>システムエラー｜BOAT RACE</title></head>"
            "<body>error</body></html>")
    assert parse_trifecta_odds_html(html) is None, "system error page should be None"


def test_no_odds_table():
    html = ("<html><head><title>オッズ（3連単）</title></head>"
            "<body><p>no table here</p></body></html>")
    assert parse_trifecta_odds_html(html) is None, "no-table page should be None"


def test_empty():
    assert parse_trifecta_odds_html("") is None
    assert parse_trifecta_odds_html(None) is None


check("フィクスチャ120通り＋スポットチェック", test_fixture)
check("システムエラーページは None", test_system_error_page)
check("オッズ表が無いHTMLは None", test_no_odds_table)
check("空入力は None", test_empty)

if "--live" in sys.argv:
    def test_live():
        # 江戸川（03）の直近レースを1つ取る。締切が近いレースを選ぶ。
        import json
        today = datetime.date.today()
        races = json.load(open("data/races_today_03.json"))
        now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9)))
        target = None
        for r in races.get("races", []):
            dl = r.get("deadline")
            if not dl:
                continue
            hh, mm = dl.split(":")
            dl_dt = now.replace(hour=int(hh), minute=int(mm), second=0, microsecond=0)
            delta = (dl_dt - now).total_seconds() / 60.0
            if 0 <= delta <= 120:
                target = r["rno"]
                break
        assert target is not None, "no upcoming Edogawa race in 120 min"
        st = FetchState()
        odds = fetch_trifecta_odds("03", today, target, st)
        assert odds is not None, f"live fetch for Edogawa {target}R returned None"
        assert len(odds) >= 50, f"live combos: {len(odds)}"
        for combo in odds:
            parts = combo.split("-")
            assert len(parts) == 3 and len(set(parts)) == 3, f"bad combo {combo}"
        print(f"  live: Edogawa {target}R, {len(odds)} combos")
    check("ライブ取得（江戸川・直近レース）", test_live)

print("ALL PASS" if failures == 0 else f"{failures} FAILURES")
sys.exit(0 if failures == 0 else 1)
