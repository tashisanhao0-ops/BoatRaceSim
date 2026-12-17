#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Open API の result → アプリの result 形式への変換テスト。

実行: python3 tools/test_openapi_result.py
前提: /tmp/openapi_20261216.json（2026-12-16 の Open API 日次ファイル）が
あること。無ければ curl で取ること。
  curl -s -o /tmp/openapi_20261216.json \
    https://boatraceopenapi.github.io/api/v1/2026/20261216.json
"""
import copy
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import update_race_data as u  # noqa: E402

FIXTURE = "/tmp/openapi_20261216.json"

PASS = 0
FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ok: {name}")
    else:
        FAIL += 1
        print(f"  NG: {name} {detail}")


def get_race(day, jcd, rno):
    return ((day.get("programs") or {}).get("stadiums") or {}).get(
        str(int(jcd)), {}).get("races", {}).get(str(rno))


def main():
    global PASS, FAIL
    with open(FIXTURE, encoding="utf-8") as f:
        day = json.load(f)

    print("== T1: 通常の終了レース（丸亀1R） ==")
    r = u.parse_openapi_result(get_race(day, "15", 1)["result"])
    check("finish が place 順の枠番", r["finish"] == [2, 3, 5, 4, 1, 6], r)
    check("trifecta", r["trifecta"] == "2-3-5", r)
    check("payout", r["payout"] == 2000, r)
    check("kimarite", r["kimarite"] == "抜き", r)
    check("weather.temp", r["weather"]["temp"] == 12, r["weather"])
    check("weather.condition", r["weather"]["condition"] == "曇り", r["weather"])
    check("weather.wind_speed", r["weather"]["wind_speed"] == 1, r["weather"])
    check("weather.wind_dir", r["weather"]["wind_dir"] == "北", r["weather"])
    check("weather.water_temp", r["weather"]["water_temp"] == 16, r["weather"])
    check("weather.wave", r["weather"]["wave"] == 1, r["weather"])
    check("weather._asof は空文字", r["weather"]["_asof"] == "", r["weather"])

    print("== T2: 丸亀5R（メイン担当が公式と照合済み） ==")
    r = u.parse_openapi_result(get_race(day, "15", 5)["result"])
    check("finish", r["finish"] == [3, 2, 1, 6, 5, 4], r)
    check("trifecta", r["trifecta"] == "3-2-1", r)
    check("payout", r["payout"] == 11610, r)
    check("kimarite", r["kimarite"] == "差し", r)

    print("== T3: 返還艇あり（フライング place=16）常滑5R ==")
    r = u.parse_openapi_result(get_race(day, "08", 5)["result"])
    check("finish は6艇の順列",
          sorted(r["finish"]) == [1, 2, 3, 4, 5, 6], r["finish"])
    check("上位3艇が trifecta と一致",
          r["finish"][:3] == [2, 3, 4], r["finish"])
    check("trifecta", r["trifecta"] == "2-3-4", r)
    check("payout", r["payout"] == 24990, r)
    check("フライング艇（6号艇）が末尾",
          r["finish"][-1] == 6, r["finish"])
    check("kimarite", r["kimarite"] == "差し", r)

    print("== T4: 失格艇あり（place=9）多摩川2R ==")
    r = u.parse_openapi_result(get_race(day, "05", 2)["result"])
    check("finish は6艇の順列",
          sorted(r["finish"]) == [1, 2, 3, 4, 5, 6], r["finish"])
    check("trifecta と上位3艇が一致",
          "-".join(str(x) for x in r["finish"][:3]) == r["trifecta"],
          r["finish"])
    check("失格艇（4号艇）が末尾",
          r["finish"][-1] == 4, r["finish"])

    print("== T5: 非完走艇が2艇（徳山8R：place 7 と 10） ==")
    r = u.parse_openapi_result(get_race(day, "18", 8)["result"])
    check("finish は6艇の順列",
          sorted(r["finish"]) == [1, 2, 3, 4, 5, 6], r["finish"])
    check("trifecta と上位3艇が一致",
          "-".join(str(x) for x in r["finish"][:3]) == r["trifecta"],
          r["finish"])
    check("非完走艇（4号艇・6号艇）が末尾2枠",
          r["finish"][-2:] == [4, 6], r["finish"])

    print("== T6: 未終了レースは None ==")
    # 2026-12-17 にフィクスチャを取り直したところ丸亀7Rは終了済みだったため、
    # フィクスチャの特定レースに依存せず、未終了の result を合成して確認する。
    # （未終了＝全艇の place_number が null。parse_openapi_result の定義。）
    src = copy.deepcopy(get_race(day, "15", 1)["result"])
    for racer in src["racers"].values():
        racer["place_number"] = None
        racer["place_number_source"] = None
    r = u.parse_openapi_result(src)
    check("未終了は None", r is None, r)

    print("== T7: 決まり手が未知の値 → その他 ==")
    src = copy.deepcopy(get_race(day, "15", 1)["result"])
    src["technique_number_source"] = "チルト0"
    r = u.parse_openapi_result(src)
    check("未知の決まり手はその他", r["kimarite"] == "その他", r["kimarite"])

    print("== T8: 3連単の払戻が無い場合 ==")
    src = copy.deepcopy(get_race(day, "15", 1)["result"])
    src["payouts"] = {}
    r = u.parse_openapi_result(src)
    check("trifecta は None", r["trifecta"] is None, r)
    check("payout は None", r["payout"] is None, r)
    check("finish は残る", r["finish"] == [2, 3, 5, 4, 1, 6], r)

    print("== T9: result 自体が無い場合 ==")
    check("None 入力は None", u.parse_openapi_result(None) is None)
    check("空 dict は None", u.parse_openapi_result({}) is None)

    print("== T10: fetch_openapi_day（ライブ） ==")
    state = u.FetchState()
    d = u.fetch_openapi_day("2026-12-16", state)
    check("当日ファイルが取れる", isinstance(d, dict) and "programs" in d)
    d2 = u.fetch_openapi_day("2026-12-16", state)
    check("2回目はキャッシュ（同一オブジェクト）", d2 is d)
    check("2019年は Open API の範囲外で None",
          u.fetch_openapi_day("2019-01-01", state) is None)
    d3 = u.fetch_openapi_day("2020-01-05", state)
    check("アーカイブ（2020年）が取れる",
          isinstance(d3, dict) and "programs" in d3)

    print("== T11: 手動 push（50448ae）と変換結果が一致 ==")
    # 50448ae の丸亀1R〜5Rの値と比べる（メイン担当が手動で入れた値）。
    expected = {
        1: ([2, 3, 5, 4, 1, 6], "2-3-5", 2000, "抜き"),
        2: ([1, 4, 3, 2, 6, 5], "1-4-3", 4110, "逃げ"),
        3: ([1, 4, 3, 6, 2, 5], "1-4-3", 8220, "逃げ"),
        4: ([1, 3, 6, 2, 5, 4], "1-3-6", 8100, "逃げ"),
        5: ([3, 2, 1, 6, 5, 4], "3-2-1", 11610, "差し"),
    }
    for rno, (fin, tri, pay, km) in expected.items():
        r = u.parse_openapi_result(get_race(day, "15", rno)["result"])
        check(f"丸亀{rno}R が手動 push と一致",
              r["finish"] == fin and r["trifecta"] == tri
              and r["payout"] == pay and r["kimarite"] == km, r)

    print(f"\nPASS {PASS} / FAIL {FAIL}")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
