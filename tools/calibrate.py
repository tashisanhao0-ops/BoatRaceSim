#!/usr/bin/env python3
"""BoatRaceSim M4 較正レポート生成。

data/boat_learning.json を読んで次を計算し、標準出力と
data/calibration_report.json に出す。
  - 較正曲線：予測1着率の帯別（0-10%・10-20%・…・50%以上）の実績勝率
  - 3連単的中率・回収率
  - 枠別（1〜6枠）の予測1着率平均 vs 実績勝率（1号艇への寄りすぎの点検）
  - Brierスコア（1着率予測の二乗誤差平均。参考値）
  - 場別：的中率・回収率（場ごとの当たりやすさを見る）
  - 決まり手別：決まり手ごとのレース数・的中率（どう勝ったか）
  - 負け方別：loss_type ごとの件数（どう負けたか）
  - 1号艇の強さの帯別：予測1着率 vs 実績勝率を、1号艇のモーター2連率の
    帯別と予測1着率の帯別で分けて出す。1号艇への寄りすぎの直し方は
    「1号艇の勝率を一律に下げる」ことではない。インが本当に有利なとき
    （強い1号艇・良いモーター）とそうでないとき（弱い1号艇・悪いモーター）
    を区別できるようにするのが目標で、この帯別のズレが逃げ率の写像を
    どう直すべきかの判断材料になる（2026-12-16 たくみの指摘）。

較正の判断：
  - 目標は丸亀300レース・全場1,000レース（設計書§6.2）。
  - それに満たない場合は「較正には不十分」と明記し、係数提案はしない。
  - 係数の変更は、目標到達時のレビュー（その後は週次）で人間が決める。
    自動で係数を書き換えることはない。
  - このスクリプトは毎晩 22:00 の学習追記の後に回す（docs/OPERATIONS.md §5）。

使い方：
  python3 tools/calibrate.py [--input data/boat_learning.json]
                             [--output data/calibration_report.json]
"""
import argparse
import json
import os
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TARGET_MARUGAME = 300
TARGET_ALL = 1000

# 予測1着率の帯（下限, 上限, 表示名）。最後の帯は 0.5 以上。
BANDS = [
    (0.00, 0.10, "0-10%"),
    (0.10, 0.20, "10-20%"),
    (0.20, 0.30, "20-30%"),
    (0.30, 0.40, "30-40%"),
    (0.40, 0.50, "40-50%"),
    (0.50, 1.01, "50%以上"),
]

# 1号艇の強さの帯（モーター2連率）。M1 レコードには boat1 が無いため
# 「不明」に寄せる。
MOTOR_BANDS = [
    (0, 30, "モーター2連率 30%未満"),
    (30, 40, "30〜40%"),
    (40, 101, "40%以上"),
]

# 1号艇の強さの帯（予測1着率）。全レコードにある win_prob['1'] で分ける。
PRED1_BANDS = [
    (0.00, 0.40, "予測1着率 40%未満"),
    (0.40, 0.50, "40〜50%"),
    (0.50, 0.60, "50〜60%"),
    (0.60, 1.01, "60%以上"),
]


def _band_label(bands, v):
    for lo, hi, label in bands:
        if lo <= v < hi:
            return label
    return bands[-1][2]


def _boat1_band_rows(records, key_fn, bands, unknown_label="不明"):
    """1号艇の強さの帯別に、予測1着率の平均と実績1着率を出す。
    key_fn(record) -> 帯分けに使う値（None なら unknown_label へ）。"""
    groups = {}
    for r in records:
        v = key_fn(r)
        label = unknown_label if v is None else _band_label(bands, v)
        g = groups.setdefault(label, {"n": 0, "pred_sum": 0.0, "wins": 0})
        p1 = r.get("prediction", {}).get("win_prob", {}).get("1")
        if p1 is None:
            continue
        winner = (r.get("result", {}).get("finish") or [None])[0]
        g["n"] += 1
        g["pred_sum"] += p1
        if winner == 1:
            g["wins"] += 1
    order = [label for _, _, label in bands] + [unknown_label]
    rows = []
    for label in order:
        g = groups.get(label)
        if not g or not g["n"]:
            continue
        mean_pred = g["pred_sum"] / g["n"]
        actual = g["wins"] / g["n"]
        rows.append({
            "band": label, "n_races": g["n"],
            "mean_pred_1win": round(mean_pred, 4),
            "actual_1win_rate": round(actual, 4),
            "gap": round(actual - mean_pred, 4),
        })
    return rows


def band_of(p):
    for lo, hi, label in BANDS:
        if lo <= p < hi:
            return label
    return "50%以上"


def load_learning(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def calibrate(data):
    records = data.get("records", [])
    n = len(records)
    hits = sum(1 for r in records if r.get("hit"))
    cost = sum(r.get("cost", 0) for r in records)
    payout = sum(r.get("payout_received", 0) for r in records)

    # --- 較正曲線（帯別） ---
    curve = []
    for _lo, _hi, label in BANDS:
        boats = []  # (pred, won)
        for r in records:
            win_prob = r.get("prediction", {}).get("win_prob", {})
            winner = (r.get("result", {}).get("finish") or [None])[0]
            for waku, p in win_prob.items():
                if band_of(p) == label:
                    boats.append((p, int(waku) == winner))
        if boats:
            mean_pred = sum(p for p, _ in boats) / len(boats)
            actual = sum(w for _, w in boats) / len(boats)
            curve.append({
                "band": label, "n_boats": len(boats),
                "wins": sum(w for _, w in boats),
                "mean_pred": round(mean_pred, 4),
                "actual_win_rate": round(actual, 4),
                "gap": round(actual - mean_pred, 4),
            })
        else:
            curve.append({
                "band": label, "n_boats": 0, "wins": 0,
                "mean_pred": None, "actual_win_rate": None, "gap": None,
            })

    # --- 枠別：予測1着率平均 vs 実績勝率 ---
    by_waku = []
    for waku in range(1, 7):
        preds = [r["prediction"]["win_prob"][str(waku)] for r in records
                 if str(waku) in r.get("prediction", {}).get("win_prob", {})]
        wins = sum(1 for r in records
                   if (r.get("result", {}).get("finish") or [None])[0] == waku)
        by_waku.append({
            "waku": waku,
            "n_races": len(preds),
            "mean_pred_win": round(sum(preds) / len(preds), 4) if preds else None,
            "actual_wins": wins,
            "actual_win_rate": round(wins / len(records), 4) if records else None,
        })

    # --- Brierスコア（1着率予測の二乗誤差平均） ---
    sq = []
    for r in records:
        winner = (r.get("result", {}).get("finish") or [None])[0]
        for waku, p in r.get("prediction", {}).get("win_prob", {}).items():
            sq.append((p - (1 if int(waku) == winner else 0)) ** 2)
    brier = round(sum(sq) / len(sq), 4) if sq else None

    # --- 場別：的中率・回収率 ---
    by_venue = {}
    for r in records:
        key = f"{r.get('jcd', '?')} {r.get('venue', '?')}"
        v = by_venue.setdefault(key, {"races": 0, "hits": 0,
                                      "total_cost": 0, "total_payout": 0})
        v["races"] += 1
        if r.get("hit"):
            v["hits"] += 1
        v["total_cost"] += r.get("cost", 0)
        v["total_payout"] += r.get("payout_received", 0)
    for v in by_venue.values():
        v["hit_rate"] = round(v["hits"] / v["races"], 4) if v["races"] else None
        v["recovery_rate"] = (round(v["total_payout"] / v["total_cost"], 4)
                              if v["total_cost"] else None)

    # --- 決まり手別：決まり手ごとのレース数・的中率（どう勝ったか） ---
    by_kimarite = {}
    for r in records:
        km = (r.get("result", {}) or {}).get("kimarite") or "不明"
        k = by_kimarite.setdefault(km, {"races": 0, "hits": 0})
        k["races"] += 1
        if r.get("hit"):
            k["hits"] += 1
    for k in by_kimarite.values():
        k["hit_rate"] = round(k["hits"] / k["races"], 4) if k["races"] else None

    # --- 負け方別：loss_type ごとの件数（どう負けたか） ---
    loss_types = {}
    for r in records:
        lt = r.get("loss_type") or "不明"
        loss_types[lt] = loss_types.get(lt, 0) + 1

    # --- 1号艇の強さの帯別：予測1着率 vs 実績勝率 ---
    # 強い1号艇のときは予測も実績も高く、弱い1号艇のときは両方とも低いのが正しい。
    # 帯別のズレが、逃げ率の写像（場の1コース勝率±10pt）をどう直すべきかの材料になる。
    boat1_bands = {
        "by_motor": _boat1_band_rows(
            records,
            lambda r: (r.get("prediction", {}) or {}).get("boat1", {}).get("motor_quinella"),
            MOTOR_BANDS),
        "by_pred_1win": _boat1_band_rows(
            records,
            lambda r: (r.get("prediction", {}) or {}).get("win_prob", {}).get("1"),
            PRED1_BANDS),
    }

    # --- 較正の十分性 ---
    marugame_n = sum(1 for r in records if r.get("jcd") == "15")
    sufficient = marugame_n >= TARGET_MARUGAME or n >= TARGET_ALL
    if sufficient:
        verdict = "較正可能（目標レース数に到達）"
    else:
        verdict = (
            f"較正には不十分（目標：丸亀{TARGET_MARUGAME}レース・全場{TARGET_ALL}レース。"
            f"現在：全{n}レース・丸亀{marugame_n}レース）"
        )

    report = {
        "generated": "tools/calibrate.py（M4）",
        "races_n": n,
        "by_venue": by_venue,
        "by_kimarite": by_kimarite,
        "loss_types": loss_types,
        "trifecta": {
            "hits": hits,
            "hit_rate": round(hits / n, 4) if n else None,
        },
        "recovery": {
            "total_cost": cost,
            "total_payout": payout,
            "recovery_rate": round(payout / cost, 4) if cost else None,
            "note": "nが小さい間の回収率は偶然のブレが大きく、期待値ではない。",
        },
        "calibration_curve": curve,
        "by_waku": by_waku,
        "boat1_bands": boat1_bands,
        "brier_score_win_prob": brier,
        "sufficiency": {
            "sufficient": sufficient,
            "verdict": verdict,
            "targets": {"marugame": TARGET_MARUGAME, "all_venues": TARGET_ALL},
        },
        # 係数提案はデータが十分なときも自動では出さない。目標到達時のレビュー
        # （その後は週次）で人間が決める。
        "coefficient_proposals": [],
        "proposal_note": (
            "係数提案なし。データが不十分な間は提案しない。"
            "目標レース数に到達した後も、係数の変更は目標到達時のレビュー"
            "（その後は週次）で人間が決め、このスクリプトが自動で係数を"
            "書き換えることはない（設計書§6.2・docs/OPERATIONS.md参照）。"
        ),
    }
    return report


def render_text(report):
    lines = []
    lines.append("== BoatRaceSim 較正レポート ==")
    lines.append(f"対象レース数: {report['races_n']}")
    for key, v in report["by_venue"].items():
        lines.append(f"  {key}: {v['hits']}/{v['races']} 的中率 {v['hit_rate']} "
                     f"回収率 {v['recovery_rate']}")
    lines.append("")
    lines.append(f"3連単的中率: {report['trifecta']['hits']}/{report['races_n']} "
                 f"= {report['trifecta']['hit_rate']}")
    rec = report["recovery"]
    lines.append(f"回収率: {rec['total_payout']} / {rec['total_cost']} "
                 f"= {rec['recovery_rate']}（{rec['note']}）")
    lines.append("")
    lines.append("-- 決まり手別（どう勝ったか） --")
    for km, k in report["by_kimarite"].items():
        lines.append(f"  {km}: {k['hits']}/{k['races']} 的中率 {k['hit_rate']}")
    lines.append("")
    lines.append(f"-- 負け方別（どう負けたか） --")
    for lt, c in report["loss_types"].items():
        lines.append(f"  {lt}: {c}")
    lines.append("")
    lines.append("-- 較正曲線（予測1着率の帯別：実績勝率） --")
    lines.append("帯       艇数  勝数  予測平均  実績勝率   差（実績−予測）")
    for row in report["calibration_curve"]:
        mp = f"{row['mean_pred']:.3f}" if row["mean_pred"] is not None else "  —  "
        ar = f"{row['actual_win_rate']:.3f}" if row["actual_win_rate"] is not None else "  —  "
        gp = f"{row['gap']:+.3f}" if row["gap"] is not None else "  —  "
        lines.append(f"{row['band']:>8} {row['n_boats']:>5} {row['wins']:>5}  {mp}  {ar}  {gp}")
    lines.append("")
    lines.append("-- 枠別：予測1着率平均 vs 実績勝率 --")
    for row in report["by_waku"]:
        lines.append(
            f"{row['waku']}枠: 予測平均 {row['mean_pred_win']} / "
            f"実績 {row['actual_wins']}/{row['n_races']} "
            f"= {row['actual_win_rate']}")
    lines.append("")
    lines.append("-- 1号艇の強さの帯別：予測1着率 vs 実績勝率 --")
    lines.append("強い1号艇ほど予測・実績ともに高いのが正しい。帯別のズレが")
    lines.append("逃げ率の写像（場の1コース勝率±10pt）をどう直すかの材料になる。")
    for section, title in (("by_motor", "モーター2連率の帯別"),
                           ("by_pred_1win", "予測1着率の帯別")):
        lines.append(f"[{title}]")
        for row in report["boat1_bands"][section]:
            lines.append(
                f"  {row['band']}: {row['n_races']}レース "
                f"予測平均 {row['mean_pred_1win']} / 実績 {row['actual_1win_rate']} "
                f"差 {row['gap']:+.3f}")
    lines.append("")
    lines.append(f"Brierスコア（1着率）: {report['brier_score_win_prob']}")
    lines.append("")
    lines.append(f"判定: {report['sufficiency']['verdict']}")
    lines.append(report["proposal_note"])
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description="BoatRaceSim 較正レポート生成")
    ap.add_argument("--input", default=os.path.join(BASE, "data/boat_learning.json"))
    ap.add_argument("--output", default=os.path.join(BASE, "data/calibration_report.json"))
    args = ap.parse_args(argv)
    if not os.path.exists(args.input):
        print(f"学習ファイルがありません: {args.input}", file=sys.stderr)
        return 1
    data = load_learning(args.input)
    report = calibrate(data)
    print(render_text(report))
    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print(f"\nレポートを書き出しました: {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
