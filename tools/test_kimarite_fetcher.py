#!/usr/bin/env python3
"""parse_raceresult_html の決まり手パースのテスト。

使い方: python3 tools/test_kimarite_fetcher.py

本物の結果ページは VM から 403 で取れないため、実ページと同じ構造の
最小フィクスチャで検証する。決まり手テーブルの探し方は
tools/parse_raceresult.py（lxml版・バックフィルで実績あり）と同じ：
先頭行に「決まり手」を含むテーブルを探し、ヘッダー以外の最初のセルを取る。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from update_race_data import parse_raceresult_html  # noqa: E402


def fixture(kimarite_value=None, kimarite_table_class=None):
    """最小の結果ページHTML。着順 [3,1,6,2,4,5]、3連単 3-1-6、¥17,010。"""
    kimarite_table = ""
    if kimarite_value is not None:
        cls = f' class="{kimarite_table_class}"' if kimarite_table_class else ""
        kimarite_table = (
            f"<table{cls}><tr><th>決まり手</th></tr>"
            f"<tr><td>{kimarite_value}</td></tr></table>"
        )
    finish_rows = "".join(
        f"<tr><td>{i}</td><td>{w}</td></tr>"
        for i, w in enumerate([3, 1, 6, 2, 4, 5], start=1)
    )
    return f"""<html><body>
<table class="is-w495"><tr><th>着順</th><th>枠</th></tr>{finish_rows}</table>
<table class="is-w495"><tr><th>スタート情報</th></tr><tr><td>1</td></tr></table>
<table class="is-w495"><tr><th>勝式</th><th>組番</th><th>払戻金</th></tr>
<tr><td>3連単</td><td>3-1-6</td><td>¥17,010</td></tr></table>
{kimarite_table}
</body></html>"""


def check(name, got, want):
    ok = got == want
    print(f"{'PASS' if ok else 'FAIL'} {name}: got={got!r} want={want!r}")
    return ok


def main():
    all_ok = True
    # 1. 決まり手あり（クラスなしテーブル）→ そのまま返る
    res = parse_raceresult_html(fixture("まくり差し"))
    all_ok &= check("まくり差し", res["kimarite"], "まくり差し")
    all_ok &= check("着順", res["finish"], [3, 1, 6, 2, 4, 5])
    all_ok &= check("3連単", res["trifecta"], "3-1-6")
    all_ok &= check("払戻", res["payout"], 17010)
    # 2. 正規形の各値がそのまま返る
    for v in ["逃げ", "差し", "まくり", "まくり差し", "抜き", "恵まれ"]:
        res = parse_raceresult_html(fixture(v))
        all_ok &= check(f"正規形 {v}", res["kimarite"], v)
    # 3. 未知の値は「その他」に寄せる
    res = parse_raceresult_html(fixture("追い抜き"))
    all_ok &= check("未知の値→その他", res["kimarite"], "その他")
    # 4. 決まり手テーブルなし → None（結果自体は取れる）
    res = parse_raceresult_html(fixture(None))
    all_ok &= check("テーブルなし→None", res["kimarite"], None)
    all_ok &= check("テーブルなしでも着順", res["finish"], [3, 1, 6, 2, 4, 5])
    # 5. 決まり手テーブルが is-w495 でも（4番目の表）、着順・払戻が壊れない
    res = parse_raceresult_html(fixture("逃げ", kimarite_table_class="is-w495"))
    all_ok &= check("is-w495でも決まり手", res["kimarite"], "逃げ")
    all_ok &= check("is-w495でも着順", res["finish"], [3, 1, 6, 2, 4, 5])
    all_ok &= check("is-w495でも3連単", res["trifecta"], "3-1-6")
    print("ALL PASS" if all_ok else "FAILURES")
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
