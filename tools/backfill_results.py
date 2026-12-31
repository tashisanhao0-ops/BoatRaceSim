"""Backfill race results for M3 (all 24 venues) via the Boatrace Open API.

Usage (one process per venue range; run up to 4 in parallel):
    python3 backfill_results.py --range 01-06
    python3 backfill_results.py --range 07-12
    python3 backfill_results.py --range 13-18
    python3 backfill_results.py --range 19-24

Optional:
    --from 2026-10-17 --to 2026-12-16   (defaults cover the full window)
    --interval 2.0                       (seconds between day-file fetches)

Source (changed 2026-12-17): Boatrace Open API day files
(https://boatraceopenapi.github.io/api/v1/{YYYY}/{YYYYMMDD}.json), one
file per day holding all 24 venues. Previously this script fetched
boatrace.jp raceresult HTML pages (12 requests per venue-day), but
boatrace.jp returns intermittent 403 (WAF) from this VM and from
GitHub Actions, so the backfill only progressed in bursts and kept
stopping on 3 persistent 403 episodes. The Open API is GitHub Pages
(static JSON), so no 403s. The main fetcher already uses the same
source (update_race_data.py fetch_openapi_day / parse_openapi_result,
commit 0a2b7c1); this script reuses parse_openapi_result so the
finish / trifecta / payout / kimarite conversion is identical.

Behaviour:
- For each venue (jcd) and each day (newest first), fetch the Open API
  day file once per process (in-memory cache shared across the venues
  of the range). One fetch per day replaces 12 HTML fetches.
- Venue absent from the day file's stadiums (or no races) -> the day
  has no races, skip it (no_race).
- Otherwise convert races 1-12 from the day file. A race missing from
  the file, or with no finished result, counts as no_data. Two
  consecutive no_data after data existed means the day was cancelled
  mid-way; the day is kept as-is.
- Interval between day-file fetches is 2s per process (politeness;
  the Open API is a static host, but do not hammer it).
- Transient errors (timeout / 5xx / connection / 404): the day file
  is retried twice, then that venue-day is recorded as failed and the
  process moves on. Three consecutive venue-days with such errors
  stop the process (checkpoint + exit); the 30-min watchdog relaunches
  it later. No forced hammering.
- Checkpoint file tools/checkpoints/backfill_{LO}-{HI}.json is updated
  after every venue-day. "days" holds only completed days (ok /
  no_race); failed days go to "errors" and are RETRIED on resume.
  A partially fetched day is saved with complete:false and resumed
  race-by-race, so work is never re-fetched. Checkpoints written by
  the old boatrace.jp version are reused as-is (same format).
- Raw output: data/results/jcd{JJ}/{YYYYMMDD}.json (one file per
  venue-day). Per-race records keep the same shape as
  tools/parse_raceresult.py produced (finish / entry / winner_course /
  kimarite / weather / grade / trifecta / payout), plus
  "source": "openapi". index.html / races_today.json untouched.
- No push. Only the Open API is used; boatrace.jp is not fetched.
"""
import argparse
import json
import os
import sys
import time
from datetime import date, timedelta

import requests

TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(TOOLS_DIR)
sys.path.insert(0, ROOT)
sys.path.insert(0, TOOLS_DIR)
from update_race_data import parse_openapi_result  # noqa: E402

OPEN_API_BASE = "https://boatraceopenapi.github.io/api/v1"
OPEN_API_ARCHIVE_BASE = "https://boatraceopenapi.github.io/api-archive/v1"
OPEN_API_V1_SINCE = "2025-01-01"        # v1 covers 2025-01-01 to present
OPEN_API_ARCHIVE_SINCE = "2020-01-01"   # archive covers 2020-01-01 to 2024-12-31

VENUE_NAMES = {
    "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島",
    "05": "多摩川", "06": "浜名湖", "07": "蒲郡", "08": "常滑",
    "09": "津", "10": "三国", "11": "びわこ", "12": "住之江",
    "13": "尼崎", "14": "鳴門", "15": "丸亀", "16": "児島",
    "17": "宮島", "18": "徳山", "19": "下関", "20": "若松",
    "21": "芦屋", "22": "福岡", "23": "唐津", "24": "大村",
}

# Same mapping as tools/parse_raceresult.py KIMARITE_MAP (Japanese -> code).
KIMARITE_MAP = {
    "逃げ": "escape",
    "差し": "sashi",
    "まくり": "makuri",
    "まくり差し": "makurizashi",
    "抜き": "nuki",
    "恵まれ": "other",
}

CHECKPOINT_DIR = os.path.join(TOOLS_DIR, "checkpoints")
RESULTS_DIR = os.path.join(ROOT, "data", "results")

MAX_RETRIES = 2          # retries for a failed day-file fetch (3 attempts)
RETRY_SLEEP_SEC = 5      # seconds between fetch retries
MAX_ERROR_DAY_STREAK = 3  # consecutive failed venue-days -> stop process
REQUEST_TIMEOUT = 60


def make_session():
    s = requests.Session()
    s.headers.update({
        "User-Agent": "BoatRaceSim-backfill/1.0",
        "Accept": "application/json",
    })
    return s


def fetch_openapi_day(date_str, cache, session, interval):
    """Fetch one Open API day file (all venues). Cached per process so
    each day is fetched at most once per range process. Returns the day
    dict, or None if unavailable (404 / persistent error after retries).
    Sleeps `interval` after a real HTTP fetch (not on cache hits)."""
    if date_str in cache:
        return cache[date_str]
    ymd = date_str.replace("-", "")
    if date_str >= OPEN_API_V1_SINCE:
        url = f"{OPEN_API_BASE}/{date_str[:4]}/{ymd}.json"
    elif date_str >= OPEN_API_ARCHIVE_SINCE:
        url = f"{OPEN_API_ARCHIVE_BASE}/{date_str[:4]}/{ymd}.json"
    else:
        cache[date_str] = None
        return None
    data = None
    last_exc = None
    for attempt in range(MAX_RETRIES + 1):
        try:
            resp = session.get(url, timeout=REQUEST_TIMEOUT)
            if resp.status_code == 404:
                print(f"  [openapi] 404 (no day file): {url}", flush=True)
                break
            resp.raise_for_status()
            data = resp.json()
            break
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            print(f"  [openapi] attempt {attempt + 1} failed "
                  f"({date_str}): {exc}", flush=True)
            if attempt < MAX_RETRIES:
                time.sleep(RETRY_SLEEP_SEC)
    if data is None and last_exc is not None:
        print(f"  [openapi] day fetch failed ({date_str}): {last_exc}",
              flush=True)
    cache[date_str] = data
    time.sleep(interval)
    return data


def grade_from_subtitle(subtitle):
    """Same grade rule as tools/parse_raceresult.py (from the race
    name): 優勝戦 / 準優勝戦 > 予選 (予選 / 特賞) > other named races
    are 企画. 「準優勝戦」は「優勝戦」を部分文字列に含むため、準優の
    判定を先にする（逆の順序だと準優勝戦が優勝戦に誤分類される）。"""
    s = subtitle or ""
    if "準優勝戦" in s or "準優" in s:
        return "準優勝戦"
    if "優勝戦" in s:
        return "優勝戦"
    if "予選" in s or "特賞" in s:
        return "予選"
    return "企画"


def convert_openapi_race(api_race, jcd, date_str, rno):
    """Convert one Open API race into the backfill record format (same
    shape as tools/parse_raceresult.py produces). Returns None if the
    race has no finished result (unfinished / cancelled)."""
    result = (api_race or {}).get("result")
    if not result:
        return None
    parsed = parse_openapi_result(result)
    if parsed is None:
        return None
    finish = parsed["finish"]
    res_racers = result.get("racers") or {}

    # entry: waku (entry_number) in course order (course_number asc).
    by_course = []
    for r in res_racers.values():
        if not r:
            continue
        e = r.get("entry_number")
        c = r.get("course_number")
        if isinstance(e, int):
            by_course.append((c is None, c if isinstance(c, int) else 99, e))
    by_course.sort()
    entry = [e for _, _, e in by_course]

    racers = {}
    st = {}
    st_raw = {}
    for r in res_racers.values():
        if not r:
            continue
        e = r.get("entry_number")
        if not isinstance(e, int):
            continue
        racers[str(e)] = {"racer_id": r.get("number"),
                          "name": r.get("name"),
                          "time": None}
        s = r.get("start_timing")
        if isinstance(s, (int, float)):
            # Old HTML parser stored the absolute value and put the
            # F/L marker in st_raw; keep that shape.
            st[str(e)] = abs(float(s))
        src = r.get("start_timing_source")
        if isinstance(src, str) and src[:1] in ("F", "L"):
            st_raw[str(e)] = src

    winner_course = None
    if finish and len(entry) == 6:
        try:
            winner_course = entry.index(finish[0]) + 1
        except ValueError:
            winner_course = None

    subtitle = (api_race or {}).get("subtitle") or ""
    kimarite_raw = result.get("technique_number_source")
    weather = {
        "temp": result.get("air_temperature"),
        "condition": result.get("weather_number_source"),
        "wind_speed": result.get("wind_speed"),
        "wind_dir_code": result.get("wind_direction_number"),
        "water_temp": result.get("water_temperature"),
        "wave": result.get("wave_height"),
        "wind_dir_label": result.get("wind_direction_number_source"),
    }
    refunds = result.get("refunds")
    if isinstance(refunds, list):
        refunds = ", ".join(str(x) for x in refunds) if refunds else None
    elif refunds:
        refunds = str(refunds)
    else:
        refunds = None

    rec = {
        "jcd": str(jcd).zfill(2),
        "date": date_str,
        "rno": int(rno),
        "no_data": False,
        "event_title": (api_race or {}).get("title"),
        "distance": (api_race or {}).get("distance"),
        "race_name": subtitle,
        "grade": grade_from_subtitle(subtitle),
        "finish": finish,
        "racers": racers,
        "incomplete": len(finish) != 6,
        "entry": entry,
        "st": st,
        "winner_course": winner_course,
        "trifecta": parsed.get("trifecta"),
        "payout": parsed.get("payout"),
        "trifecta_popularity": None,
        "kimarite_raw": kimarite_raw,
        "kimarite": KIMARITE_MAP.get(kimarite_raw, "other")
        if kimarite_raw else None,
        "weather": weather,
        "refunds": refunds,
        "notes": result.get("remarks"),
        "source": "openapi",
    }
    if st_raw:
        rec["st_raw"] = st_raw
    return rec


def save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def save_checkpoint(path, ckpt):
    ckpt["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S+09:00",
                                       time.localtime())
    save_json(path, ckpt)


def daterange_newest_first(d_from, d_to):
    d = d_to
    while d >= d_from:
        yield d
        d -= timedelta(days=1)


def load_day_file(out_path):
    if os.path.exists(out_path):
        with open(out_path, encoding="utf-8") as f:
            return json.load(f)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--range", required=True, help="e.g. 01-06")
    ap.add_argument("--from", dest="d_from", default="2026-10-17")
    ap.add_argument("--to", dest="d_to", default="2026-12-16")
    ap.add_argument("--interval", type=float, default=2.0)
    args = ap.parse_args()

    lo, hi = args.range.split("-")
    jcds = [f"{i:02d}" for i in range(int(lo), int(hi) + 1)]
    d_from = date.fromisoformat(args.d_from)
    d_to = date.fromisoformat(args.d_to)
    interval = args.interval

    os.makedirs(CHECKPOINT_DIR, exist_ok=True)
    ckpt_path = os.path.join(CHECKPOINT_DIR, f"backfill_{lo}-{hi}.json")
    if os.path.exists(ckpt_path):
        with open(ckpt_path, encoding="utf-8") as f:
            ckpt = json.load(f)
    else:
        ckpt = {"range": args.range, "jcds": jcds,
                "from": args.d_from, "to": args.d_to,
                "started_at": time.strftime("%Y-%m-%dT%H:%M:%S+09:00",
                                            time.localtime()),
                "days": {}, "errors": {}, "stopped": None}
    ckpt.setdefault("days", {})
    ckpt.setdefault("errors", {})
    if ckpt.get("stopped"):
        print(f"[{args.range}] previous run stopped: {ckpt['stopped']}; "
              f"resuming remaining days.")
        ckpt["stopped"] = None
        ckpt["resumed_at"] = time.strftime("%Y-%m-%dT%H:%M:%S+09:00",
                                           time.localtime())

    session = make_session()
    day_cache = {}

    t_start = time.time()
    error_day_streak = 0
    n_requests = 0

    try:
        for jcd in jcds:
            for day in daterange_newest_first(d_from, d_to):
                key = f"{jcd}:{day.isoformat()}"
                if key in ckpt["days"]:
                    continue  # completed day (resume support)
                hd = day.strftime("%Y%m%d")
                day_rec = {"status": None, "races": 0, "http_status": None,
                           "errors": []}
                out_dir = os.path.join(RESULTS_DIR, f"jcd{jcd}")
                os.makedirs(out_dir, exist_ok=True)
                out_path = os.path.join(out_dir, f"{hd}.json")

                # A complete day file (possibly written by another
                # range's process, e.g. a smoke test) needs no refetch.
                existing_full = load_day_file(out_path)
                if existing_full and existing_full.get("complete") and \
                        len(existing_full.get("races", [])) == 12:
                    ckpt["days"][key] = {
                        "status": "ok",
                        "races": 12, "http_status": 200, "errors": [],
                        "note": "reused complete day file"}
                    save_checkpoint(ckpt_path, ckpt)
                    continue

                # Resume a partially fetched day race-by-race.
                existing = load_day_file(out_path)
                have = {}
                if existing and not existing.get("complete", True):
                    have = {r["rno"]: r for r in existing.get("races", [])}
                races = dict(have)
                day_error = False
                day_data = fetch_openapi_day(day.isoformat(), day_cache,
                                             session, interval)
                n_requests += 1
                if day_data is None:
                    day_rec["status"] = "http_error"
                    day_rec["errors"].append(
                        "openapi day file unavailable")
                    day_error = True
                else:
                    day_rec["http_status"] = 200
                    stadiums = (day_data.get("programs") or {}).get(
                        "stadiums") or {}
                    venue = stadiums.get(str(int(jcd)))
                    venue_races = (venue or {}).get("races") or {}
                    if not venue_races:
                        day_rec["status"] = "no_race"
                    else:
                        no_data_streak = 0
                        for rno in range(1, 13):
                            if rno in races:
                                continue
                            api_race = venue_races.get(str(rno))
                            if api_race is None:
                                no_data_streak += 1
                                day_rec["errors"].append(
                                    f"R{rno}: no_data (missing from "
                                    f"openapi)")
                                if no_data_streak >= 2:
                                    day_rec["status"] = "ok"
                                    day_rec["errors"].append(
                                        "day cancelled after "
                                        f"R{rno - 1}")
                                    break
                                continue
                            rec = convert_openapi_race(
                                api_race, jcd, day.isoformat(), rno)
                            if rec is None:
                                no_data_streak += 1
                                day_rec["errors"].append(
                                    f"R{rno}: no_data (unfinished)")
                                if no_data_streak >= 2:
                                    day_rec["status"] = "ok"
                                    day_rec["errors"].append(
                                        "day cancelled after "
                                        f"R{rno - 1}")
                                    break
                                continue
                            no_data_streak = 0
                            races[rno] = rec
                        else:
                            day_rec["status"] = "ok"

                if day_rec["status"] is None:
                    day_rec["status"] = "ok" if races else "http_error"
                day_rec["races"] = len(races)
                complete = day_rec["status"] == "ok" and \
                    len(races) == 12
                if day_rec["status"] == "ok" and not complete:
                    # cancelled day: ok but fewer than 12 races
                    complete = len(races) > 0 and \
                        "cancelled" in " ".join(day_rec["errors"])
                if races:
                    save_json(out_path, {
                        "jcd": jcd, "name": VENUE_NAMES[jcd],
                        "date": day.isoformat(),
                        "complete": bool(complete),
                        "races": [races[r] for r in sorted(races)]})
                if day_rec["status"] in ("ok", "no_race"):
                    ckpt["days"][key] = day_rec
                    ckpt["errors"].pop(key, None)
                else:
                    ckpt["errors"][key] = day_rec
                save_checkpoint(ckpt_path, ckpt)

                error_day_streak = error_day_streak + 1 if day_error else 0
                if error_day_streak >= MAX_ERROR_DAY_STREAK:
                    ckpt["stopped"] = {
                        "reason": "error_streak",
                        "detail": f"{MAX_ERROR_DAY_STREAK} consecutive "
                                  f"venue-days with errors",
                        "at_jcd": jcd, "at_date": day.isoformat(),
                        "requests": n_requests,
                        "elapsed_sec": round(time.time() - t_start, 1)}
                    save_checkpoint(ckpt_path, ckpt)
                    print(f"[{args.range}] STOPPED: error streak at "
                          f"{jcd} {day}")
                    return 3
                if day_rec["status"] == "ok":
                    print(f"[{args.range}] {jcd} {day} ok "
                          f"({day_rec['races']} races)", flush=True)
                elif day_rec["status"] == "no_race":
                    print(f"[{args.range}] {jcd} {day} no_race", flush=True)
    finally:
        ckpt["last_run"] = {
            "requests": n_requests,
            "elapsed_sec": round(time.time() - t_start, 1),
            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%S+09:00",
                                         time.localtime())}
        save_checkpoint(ckpt_path, ckpt)

    print(f"[{args.range}] DONE: {n_requests} requests in "
          f"{time.time() - t_start:.0f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
