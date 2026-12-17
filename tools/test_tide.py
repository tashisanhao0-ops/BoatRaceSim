#!/usr/bin/env python3
"""潮位（tide）のテスト。

使い方: python3 tools/test_tide.py

検証すること:
  T1 parse_hhmm：HHMM → HH:MM。無効値は None。
  T2 parse_sui_tsv：boatcast 水面気象TSV の末尾2欄（干潮・満潮）を
     tide_times として取る。実物の行（2026-12-16 丸亀・江戸川・大村・鳴門）を
     フィクスチャにする。
  T3 tide_direction：丸亀 12/16（満潮 16:01・干潮 22:40）で、締切時刻から
     向きが正しく出る。1R 15:21・2R 15:45 は満潮に向かう（toward_high）、
     3R 16:08 以降は干潮に向かう（toward_low）。逆パターン（干潮→満潮）も。
  T4 判定できない場合は None（でっち上げない）。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from update_race_data import parse_hhmm, parse_sui_tsv, tide_direction  # noqa: E402

failures = 0


def check(name, got, want):
    global failures
    ok = got == want
    if not ok:
        failures += 1
    print(f"{'PASS' if ok else 'FAIL'} {name}: got={got!r} want={want!r}")


# --- T1 ---
check("HHMM 2240", parse_hhmm("2240"), "22:40")
check("HHMM 1601", parse_hhmm("1601"), "16:01")
check("HHMM 0529", parse_hhmm("0529"), "05:29")
check("無効 2460", parse_hhmm("2460"), None)
check("無効 3桁", parse_hhmm("240"), None)
check("無効 None", parse_hhmm(None), None)
check("無効 空文字", parse_hhmm(""), None)

# --- T2: 実物の TSV 行 ---
# 2026-12-16 に VM から取得した boatcast 水面気象TSV（1行目）。
rows = {
    "15": "1637\t2\t3\t東　　(追い風)\t3\t+12.0\t+16.0\t2240\t1601",
    "03": "1603\t2\t5\t北　　(向い風)\t3\t+7.0\t+19.0\t1705\t1007",
    "24": "1628\t3\t1\t南　　(追い風)\t1\t+13.0\t+17.0\t2300\t1646",
    "14": "1414\t2\t1\t北西　(追い風)\t1\t+11.0\t+16.0\t0529\t1254",
}
# 丸亀 12/16 の潮見表（独立ソース：丸亀ボートレース場の潮見表は
# 干潮 22:40・満潮 16:10。TSV は干潮 22:40・満潮 16:01）。
check("丸亀 tide_times", parse_sui_tsv(rows["15"])["tide_times"],
      {"low": "22:40", "high": "16:01"})
check("江戸川 tide_times", parse_sui_tsv(rows["03"])["tide_times"],
      {"low": "17:05", "high": "10:07"})
check("大村 tide_times", parse_sui_tsv(rows["24"])["tide_times"],
      {"low": "23:00", "high": "16:46"})
check("鳴門 tide_times", parse_sui_tsv(rows["14"])["tide_times"],
      {"low": "05:29", "high": "12:54"})
check("丸亀 気象も取れる", parse_sui_tsv(rows["15"])["temp"], 12.0)
# T2b wind_class：TSV の場別ラベル（向い風/追い風）を保持する。
# 方位コードからの全国一律分類と食い違う場があるため、ラベルが真の分類。
# 丸亀 東(追い風)=tail は方位分類とも一致。江戸川 北(向い風)=head・
# 大村 南(追い風)=tail・鳴門 北西(追い風)=tail は方位分類（横風/横風/
# 向かい風）と食い違う。ラベル無し（横風相当）は None で方位分類に
# フォールバックする。
check("丸亀 wind_class", parse_sui_tsv(rows["15"])["wind_class"], "tail")
check("丸亀 wind_dir", parse_sui_tsv(rows["15"])["wind_dir"], "東")
check("江戸川 wind_class", parse_sui_tsv(rows["03"])["wind_class"], "head")
check("大村 wind_class", parse_sui_tsv(rows["24"])["wind_class"], "tail")
check("鳴門 wind_class", parse_sui_tsv(rows["14"])["wind_class"], "tail")
check("ラベル無し wind_class", parse_sui_tsv("1637\t2\t3\t東\t3\t+12.0\t+16.0")["wind_class"], None)
# 12/15 の docstring の例（丸亀：干潮 21:50・満潮 15:18。ユーザーの
# 「満潮 ~15:29」と一致する範囲）。
old_row = "2039\t1\t3\t北　　(向い風)\t3\t+10.0\t+16.0\t2150\t1518"
check("12/15 丸亀 tide_times", parse_sui_tsv(old_row)["tide_times"],
      {"low": "21:50", "high": "15:18"})
# 潮位欄なし（7欄だけ）の旧形式でも気象は取れ、tide_times は None。
check("潮位欄なし", parse_sui_tsv("1637\t2\t3\t東\t3\t+12.0\t+16.0")["tide_times"], None)
check("空行", parse_sui_tsv(""), None)

# --- T3: 丸亀 12/16（満潮 16:01・干潮 22:40） ---
tt = {"low": "22:40", "high": "16:01"}
check("1R 15:21 → toward_high（満潮に向かう）", tide_direction("15:21", tt), "toward_high")
check("2R 15:45 → toward_high", tide_direction("15:45", tt), "toward_high")
check("3R 16:08 → toward_low（干潮に向かう）", tide_direction("16:08", tt), "toward_low")
check("9R 18:47 → toward_low", tide_direction("18:47", tt), "toward_low")
check("12R 20:35 → toward_low", tide_direction("20:35", tt), "toward_low")
# 逆パターン（干潮 14:00・満潮 20:00）
tt2 = {"low": "14:00", "high": "20:00"}
check("逆 13:00 → toward_low", tide_direction("13:00", tt2), "toward_low")
check("逆 15:00 → toward_high", tide_direction("15:00", tt2), "toward_high")
check("逆 20:30 → toward_low", tide_direction("20:30", tt2), "toward_low")

# --- T4 ---
check("tide_times なし", tide_direction("15:21", None), None)
check("満潮なし", tide_direction("15:21", {"low": "22:40"}), None)
check("締切なし", tide_direction(None, tt), None)
check("満潮＝干潮", tide_direction("15:21", {"low": "16:01", "high": "16:01"}), None)
check("不正な時刻", tide_direction("25:00", tt), None)

print("ALL PASS" if failures == 0 else f"{failures} FAILURES")
sys.exit(0 if failures == 0 else 1)
