"""Parser for boatrace.jp official raceresult (PC) pages.

URL: https://boatrace.jp/owpc/pc/race/raceresult?rno={1-12}&jcd={01-24}&hd={YYYYMMDD}

Extracts: finish order (by waku), entry order (waku by course),
winner's course, kimarite, trifecta combo + payout, race grade
(予選 / 準優勝戦 / 優勝戦 / 企画), weather (wind speed/dir, temp,
wave height), ST per waku, refunds, notes.

Only stdlib + lxml + requests are used. No card-site data anywhere.
"""
import re
from lxml import html as lxml_html

FULL2HALF = str.maketrans("０１２３４５６７８９", "0123456789")

KIMARITE_MAP = {
    "逃げ": "escape",
    "差し": "sashi",
    "まくり": "makuri",
    "まくり差し": "makurizashi",
    "抜き": "nuki",
    "恵まれ": "other",
}

GRADE_NOTE = "特賞レースは予選扱い、named race(かけうどん等)は企画扱い"


def _clean(s):
    return " ".join((s or "").split())


def _to_int(s):
    s = _clean(s).translate(FULL2HALF)
    m = re.search(r"\d+", s)
    return int(m.group(0)) if m else None


def _to_float(s):
    s = _clean(s).replace("℃", "").replace("m", "").replace("cm", "")
    m = re.search(r"\d+(?:\.\d+)?", s)
    return float(m.group(0)) if m else None


def _table_rows(table):
    rows = []
    for tr in table.iter("tr"):
        cells = [_clean(" ".join(c.itertext())) for c in tr.iter()
                 if c.tag in ("th", "td")]
        if cells:
            rows.append(cells)
    return rows


def _find_table(root, header_text):
    for t in root.iter("table"):
        rows = _table_rows(t)
        if rows and any(header_text in c for c in rows[0]):
            return t, rows
    return None, None


def parse_raceresult(html_text, jcd, date, rno):
    """Parse one raceresult page. Returns a dict; no_data=True if the
    page says データがありません (no races held that day)."""
    rec = {"jcd": str(jcd).zfill(2), "date": date, "rno": int(rno),
           "no_data": False}
    if isinstance(html_text, bytes):
        html_text = html_text.decode("utf-8", errors="replace")
    if "データがありません" in html_text:
        rec["no_data"] = True
        return rec

    root = lxml_html.fromstring(html_text.encode("utf-8"))

    # --- event title / race name / distance / grade ---
    h2 = root.find(".//h2")
    if h2 is not None:
        rec["event_title"] = _clean(" ".join(h2.itertext()))
    h3 = root.find(".//h3")
    race_name = ""
    if h3 is not None:
        h3t = _clean(" ".join(h3.itertext()))
        m = re.search(r"(\d+)\s*m", h3t)
        if m:
            rec["distance"] = int(m.group(1))
            race_name = h3t[:m.start()].strip()
        else:
            race_name = h3t
    rec["race_name"] = race_name
    # 優勝戦/準優勝戦 > 予選(特賞レース含む) > それ以外の named race は企画。
    # 「準優勝戦」は「優勝戦」を部分文字列に含むため、準優の判定を先にする
    # （逆の順序だと準優勝戦が優勝戦に誤分類される。2026-12-31に
    # grade_from_title と同じ誤りだったと判明）。
    if "準優勝戦" in race_name:
        grade = "準優勝戦"
    elif "優勝戦" in race_name:
        grade = "優勝戦"
    elif "予選" in race_name or "特賞" in race_name:
        grade = "予選"
    else:
        grade = "企画"
    rec["grade"] = grade

    # --- finish table: 着 | 枠 | racer | time ---
    _, rows = _find_table(root, "着")
    finish = []
    racers = {}
    incomplete = False
    if rows:
        for cells in rows[1:]:
            if len(cells) < 4:
                continue
            rank = _to_int(cells[0])
            waku = _to_int(cells[1])
            if rank is None or waku is None:
                incomplete = True
                continue
            m = re.search(r"(\d{4})\s*(.+)", _clean(cells[2]))
            racer_id = int(m.group(1)) if m else None
            name = m.group(2).strip() if m else _clean(cells[2])
            racers[waku] = {"racer_id": racer_id, "name": name,
                            "time": _clean(cells[3]) or None}
            finish.append((rank, waku))
    finish.sort()
    rec["finish"] = [w for _, w in finish]
    rec["racers"] = racers
    if len(rec["finish"]) != 6:
        incomplete = True
    rec["incomplete"] = incomplete

    # --- start table: rows in course order, number = waku, time = ST ---
    _, rows = _find_table(root, "スタート情報")
    entry = []
    st = {}
    st_raw = {}
    if rows:
        for cells in rows[1:]:
            if not cells:
                continue
            text = cells[0]
            waku = _to_int(text)
            if waku is None:
                continue
            entry.append(waku)
            m = re.search(r"([FL])?\s*\.(\d+)", text)
            if m:
                st[waku] = float("0." + m.group(2))
                if m.group(1):
                    st_raw[waku] = m.group(1) + "." + m.group(2)
            else:
                st[waku] = None
                st_raw[waku] = _clean(text)
    rec["entry"] = entry
    rec["st"] = st
    if entry and rec["finish"]:
        try:
            rec["winner_course"] = entry.index(rec["finish"][0]) + 1
        except ValueError:
            rec["winner_course"] = None
    else:
        rec["winner_course"] = None

    # --- payouts: 3連単 row ---
    _, rows = _find_table(root, "勝式")
    rec["trifecta"] = None
    rec["payout"] = None
    rec["trifecta_popularity"] = None
    if rows:
        for cells in rows[1:]:
            if cells and cells[0] == "3連単" and len(cells) >= 3:
                combo = cells[1].replace(" ", "").replace("－", "-")
                rec["trifecta"] = combo
                rec["payout"] = _to_int(cells[2].replace("¥", "")
                                        .replace(",", ""))
                rec["trifecta_popularity"] = _to_int(cells[3]) \
                    if len(cells) > 3 else None
                break

    # --- kimarite ---
    _, rows = _find_table(root, "決まり手")
    kimarite_raw = None
    if rows:
        for cells in rows[1:]:
            for c in cells:
                if c and c != "決まり手":
                    kimarite_raw = c
                    break
            if kimarite_raw:
                break
    rec["kimarite_raw"] = kimarite_raw
    rec["kimarite"] = KIMARITE_MAP.get(kimarite_raw, "other") \
        if kimarite_raw else None

    # --- weather ---
    weather = {}
    wdiv = root.find(".//div[@class='weather1']")
    if wdiv is not None:
        for unit in wdiv.iter("div"):
            cls = unit.get("class") or ""
            if "weather1_bodyUnit" not in cls:
                continue
            title = unit.find(".//span[@class='weather1_bodyUnitLabelTitle']")
            data = unit.find(".//span[@class='weather1_bodyUnitLabelData']")
            t = _clean(title.text) if title is not None else ""
            d = _clean(data.text) if data is not None else ""
            if "is-weather" in cls:
                weather["condition"] = t or None
            elif t == "気温":
                weather["temp"] = _to_float(d)
            elif t == "風速":
                weather["wind_speed"] = _to_float(d)
            elif t == "水温":
                weather["water_temp"] = _to_float(d)
            elif t == "波高":
                weather["wave"] = _to_float(d)
            if "is-windDirection" in cls:
                img = unit.find(".//p")
                if img is not None:
                    m = re.search(r"is-wind(\d+)", img.get("class") or "")
                    if m:
                        weather["wind_dir_code"] = int(m.group(1))
        stand = wdiv.find(".//div[@class='weather1_stand']")
        if stand is not None:
            weather["wind_dir_label"] = _clean(" ".join(stand.itertext())) \
                or None
    rec["weather"] = weather

    # --- refunds / notes ---
    _, rows = _find_table(root, "返還")
    if rows:
        txt = _clean(" ".join(c for r in rows[1:] for c in r if c))
        rec["refunds"] = txt or None
    _, rows = _find_table(root, "備考")
    if rows:
        txt = _clean(" ".join(c for r in rows[1:] for c in r if c))
        rec["notes"] = txt or None

    return rec
