#!/usr/bin/env python3
"""Merge per-venue trial-base tables into data/venues.json.

Reads: venue_base_final.json (in goals/ai/hidden_files, 2-year Open API
aggregation 2024-01-01..2026-12-15) + data/venues.json (current).

Adds per venue (existing fields are preserved verbatim, so the escape
baseline course['1'].win_rate does NOT move):
  - course['2'..'6']: {win, win_rate, quinella, quinella_rate,
    trio, trio_rate}
      win: full + partial races (winner determinable even with a
      disqualified boat); rate denominator = races_seen.
      quinella/trio: full races only; rate denominator = races_full_n.
  - kimarite_by_course: {course: {escape, sashi, makuri, makurizashi,
    nuki, other}} counts, full + partial races.
  - trial_base: {weights, not1_n, not1_share, maezuke_n}
  - races_seen, races_full_n (new transparency fields)
Summary gains a note; existing summary numbers are kept.

Usage: python3 tools/update_venues_trial_base.py [--final <path>]
Writes data/venues.json in place. Keeps a backup at
~/workspace/goals/ai/hidden_files/venues_before_trial_base.json
on first run (does not overwrite an existing backup).
"""
import json
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_FINAL = os.path.expanduser(
    "~/workspace/goals/ai/hidden_files/venue_base_final.json")
BACKUP = os.path.expanduser(
    "~/workspace/goals/ai/hidden_files/venues_before_trial_base.json")


def main():
    final_path = DEFAULT_FINAL
    for i, a in enumerate(sys.argv[1:]):
        if a == "--final":
            final_path = sys.argv[i + 2]
    final = json.load(open(final_path, encoding="utf-8"))
    vpath = os.path.join(ROOT, "data", "venues.json")
    venues_doc = json.load(open(vpath, encoding="utf-8"))
    if not os.path.exists(BACKUP):
        shutil.copy2(vpath, BACKUP)
        print(f"backup -> {BACKUP}")

    fmap = {v["jcd"]: v for v in final["venues"]}
    for v in venues_doc["venues"]:
        f = fmap[v["jcd"]]
        n_seen = f["races_seen"]
        n_full = f["races_n"]
        v["races_seen"] = n_seen
        v["races_full_n"] = n_full
        for c in range(1, 7):
            cs = str(c)
            win = f["win_by_course"][cs]
            q = f["quinella_by_course"][cs]
            t = f["trio_by_course"][cs]
            entry = {"win": win,
                     "win_rate": round(win / n_seen, 4) if n_seen else None,
                     "quinella": q,
                     "quinella_rate": round(q / n_full, 4) if n_full else None,
                     "trio": t,
                     "trio_rate": round(t / n_full, 4) if n_full else None}
            if cs == "1":
                # preserve the existing course-1 record verbatim
                # (escape baseline must not move in this trial)
                old = v["course"]["1"]
                entry = {"win": old["win"], "win_rate": old["win_rate"],
                         "quinella": q,
                         "quinella_rate": round(q / n_full, 4)
                         if n_full else None,
                         "trio": t,
                         "trio_rate": round(t / n_full, 4)
                         if n_full else None}
            v["course"][cs] = entry
        v["kimarite_by_course"] = f["kimarite_by_course"]
        v["trial_base"] = {
            "weights": f["shrunk_weight"],
            "not1_n": f["not1_n"],
            "not1_share": f["not1_share"],
            "maezuke_n": f["maezuke_n"],
            "method": ("P(win course | winner waku!=1), shrunk toward "
                       "national with K=500; course 1 from national "
                       "mae-zuke ratio 2.423 x base[3]; rescaled to sum "
                       "1.302. 2y Open API 2024-01-01..2026-12-15."),
        }
    s = venues_doc.get("summary", {})
    notes = s.get("notes", [])
    notes.append(
        "trial_base (2026-12-31): 場別コース別入着率の反映。trial() の逃げ失敗"
        "時ベース重みを場別化。条件付けは勝ち艇≠1号艇での勝ちコース分布"
        "（逃げ失敗＝1号艇が勝たなかった時。決まり手≠逃げでの条件付けでは"
        "ない：1号艇も差し・まくりで勝ち、2コース艇も逃げで勝つため）。"
        "nが小さいセルは全国値に K=500 で寄せ、合計が従来の 1.302 になる"
        "よう正規化。1コース重みは前付け（0.71%）が薄いため全国の前付け内"
        "比率（1コース勝率46.2% / 3コース勝率19.1% = 2.423）から算出。"
        "win は失格艇のあるレースも含む（勝ち艇が特定できる分）。"
        "quinella/trio は全艇の着順が揃ったレースのみ。")
    s["notes"] = notes
    venues_doc["summary"] = s
    with open(vpath, "w", encoding="utf-8") as f:
        json.dump(venues_doc, f, ensure_ascii=False, indent=2)
    print(f"updated {vpath}: {len(venues_doc['venues'])} venues, "
          f"trial_base + course 2-6 + kimarite_by_course added")
    # sanity: course-1 win_rate untouched
    old = json.load(open(BACKUP, encoding="utf-8"))
    oldv = {v["jcd"]: v for v in old["venues"]}
    for v in venues_doc["venues"]:
        assert v["course"]["1"]["win_rate"] == \
            oldv[v["jcd"]]["course"]["1"]["win_rate"], v["jcd"]
    print("course['1'].win_rate preserved for all 24 venues")


if __name__ == "__main__":
    main()
