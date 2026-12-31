#!/usr/bin/env python3
"""番組種別の判定（優勝戦・準優勝戦の区別）のテスト。

使い方: python3 tools/test_program_grade.py
（venv が要る場合は /tmp/boat-test-venv/bin/python）

背景：2026-12-31 の P2・9番。番組種別（優勝戦・準優勝戦・一般戦）を
学習記録に残すにあたり、既存の3箇所の判定に同じ順序バグがあった。
「準優勝戦」は「優勝戦」を部分文字列に含むため、「優勝戦」を先に
判定すると準優勝戦が優勝戦に誤分類される。2026-12-31の調査で、
学習記録2,507件中108件（記録上の優勝戦144件のうち75%）がこの
誤分類で、Open API subtitle との照合で判明した（実物の boatcast
開催一覧JSONでも 2026-12-21 蒲郡 9R/10R/11R のタイトルが
「準優勝戦」であることを確認済み）。

検証すること（通信なし）:
  T1 grade_from_title（update_race_data.py）：準優勝戦が優勝戦に
     誤分類されないこと。予選・予選選抜・特賞→予選、固有タイトル→
     予選・企画、進入固定の suffix も維持されること。
  T2 parse_raceresult（tools/parse_raceresult.py）：結果ページの
     レース名からの判定も同じ順序であること。
  T3 grade_from_subtitle（tools/backfill_results.py）：Open API の
     subtitle からの判定も同じ順序であること。
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import update_race_data as u  # noqa: E402
from tools.parse_raceresult import parse_raceresult  # noqa: E402
from tools.backfill_results import grade_from_subtitle  # noqa: E402

PASS = 0
FAIL = 0


def check(name, got, want):
    global PASS, FAIL
    if got == want:
        PASS += 1
        print(f"PASS {name}")
    else:
        FAIL += 1
        print(f"FAIL {name}: got {got!r}, want {want!r}")


# ---- T1: grade_from_title ----
check("T1-1 準優勝戦は準優勝戦", u.grade_from_title("準優勝戦", False), "準優勝戦")
check("T1-2 準優（略称）も準優勝戦", u.grade_from_title("準優", False), "準優勝戦")
check("T1-3 優勝戦は優勝戦", u.grade_from_title("優勝戦", False), "優勝戦")
check("T1-4 予選は予選", u.grade_from_title("予選", False), "予選")
check("T1-5 予選選抜は予選選抜", u.grade_from_title("予選選抜", False), "予選選抜")
check("T1-6 特賞は予選", u.grade_from_title("特賞", False), "予選")
check("T1-7 固有タイトルは予選・企画", u.grade_from_title("一般戦", False), "予選・企画")
check("T1-8 空タイトルは予選", u.grade_from_title("", False), "予選")
check("T1-9 進入固定の suffix が付く", u.grade_from_title("準優勝戦", True), "準優勝戦（進入固定）")
check("T1-10 優勝戦＋進入固定", u.grade_from_title("優勝戦", True), "優勝戦（進入固定）")

# ---- T2: parse_raceresult（結果ページのレース名） ----
def _html(race_name):
    # lxml は charset 宣言が無いと UTF-8 を誤読するため meta を付ける。
    return ("<html><head><meta charset=\"utf-8\"></head>"
            "<body><h2>テスト開催</h2>"
            f"<h3>{race_name} 1800m</h3></body></html>")

check("T2-1 結果ページの準優勝戦", parse_raceresult(_html("準優勝戦"), "07", "2026-12-21", 10)["grade"], "準優勝戦")
check("T2-2 結果ページの優勝戦", parse_raceresult(_html("優勝戦"), "07", "2026-12-21", 12)["grade"], "優勝戦")
check("T2-3 結果ページの予選", parse_raceresult(_html("予選"), "07", "2026-12-21", 1)["grade"], "予選")
check("T2-4 結果ページの一般戦は企画", parse_raceresult(_html("一般戦"), "07", "2026-12-21", 1)["grade"], "企画")
check("T2-5 結果ページの特賞は予選", parse_raceresult(_html("予選特賞"), "07", "2026-12-21", 1)["grade"], "予選")

# ---- T3: grade_from_subtitle（Open API subtitle） ----
check("T3-1 subtitle の準優勝戦", grade_from_subtitle("準優勝戦"), "準優勝戦")
check("T3-2 subtitle の優勝戦", grade_from_subtitle("優勝戦"), "優勝戦")
check("T3-3 subtitle の予選特賞は予選", grade_from_subtitle("予選特賞"), "予選")
check("T3-4 subtitle の予選は予選", grade_from_subtitle("予選"), "予選")
check("T3-5 subtitle のドリームは企画", grade_from_subtitle("ドリーム"), "企画")
check("T3-6 subtitle の一般戦は企画", grade_from_subtitle("一般戦"), "企画")
check("T3-7 subtitle 空は企画", grade_from_subtitle(""), "企画")
check("T3-8 subtitle None は企画", grade_from_subtitle(None), "企画")

print(f"{PASS} passed, {FAIL} failed")
sys.exit(0 if FAIL == 0 else 1)
