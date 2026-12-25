#!/usr/bin/env python3
"""tools/send_push_notifications.py — プッシュ通知の送信トリガー（2026-12-24）。

GitHub Actions のポーリング run が各 tick の終わりに呼ぶ（失敗しても
ポーリングは止めない。呼び出し側は `|| true` で呼ぶこと）。
data/push_targets.json（tools/compute_push_targets.js が当日分を作る）と
当日の data/races_today_{jcd}.json を読み、送信タイミングが来た対象
レースについて Vercel の /api/send-push に POST する。実際の送信
（購読への配信・重複防止）は Vercel 側が行う。

送信タイミング（ユーザー決定：同じ場の前のレースが終わった時）：
  - R>1：前のレース（R-1）の result がレースファイルに入っている、
    または現在時刻が前レースの締切+6分を過ぎている、のどちらか早い方。
    結果の拾いは Boatrace Open API 経由で 10〜30分遅れることがある
    ため（OPERATIONS.md §4）、結果データだけを待つと次レースの締切に
    間に合わない恐れがある。締切+6分は「レースは約2分・結果はその数分後」
    の実測からの値で、tick は2分おきなので通知は締切+6〜8分に出る。
    締切間隔は 2026-12-24 実測で最小23分・中央値29分・最大40分
    （154区間）のため、次レースの締切まで中央値で約21〜23分残る。
  - R1：前のレースが無いため、締切30分前になったら送る。
  - 締切を過ぎたレースには送らない（間に合わなかった分は送らない）。
  - 通知文は展示前の予想であることを明記する（展示は締切約9分前に出る
    ため、通知の時点では展示はまだ入っていない）。

重複防止：Vercel 側が dedupKey（date|jcd|rno）で SET NX（TTL 48時間）
  し、2回目以降は送らない。このスクリプトは毎 tick 同じ対象を呼び
  続けてよく、冪等である。

使い方:
  python3 tools/send_push_notifications.py [--date YYYY-MM-DD]
    [--data-dir data] [--targets data/push_targets.json]
    [--push-url https://boatrace-ai-proxy.vercel.app/api/send-push]
    [--now HH:MM] [--dry-run]
  --now はテスト用（JSTの時刻を固定する）。--dry-run は POST せず
  送信対象だけ表示する。PUSH_TRIGGER_SECRET は環境変数で渡す
  （GitHub Secrets。無ければ何も送らず終了コード 0 で終える）。
"""
import datetime
import json
import os
import sys
import urllib.request

PUSH_URL_DEFAULT = "https://boatrace-ai-proxy.vercel.app/api/send-push"
APP_URL = "https://tashisanhao0-ops.github.io/BoatRaceSim/"
PREV_RESULT_GRACE_MINUTES = 6   # 前レース締切+6分で「終わった」とみなす
R1_NOTIFY_BEFORE_MINUTES = 30   # R1 は締切30分前に送る


def race_day_jst(now=None):
    """レース日（04:00 JST で切り替わる。update_race_data.py と同じ扱い）。"""
    now = now or datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9)))
    date = now.date()
    if now.hour < 4:
        date = date - datetime.timedelta(days=1)
    return date.isoformat()


def deadline_minutes(deadline):
    """'HH:MM' -> その日の分（0-1439）。読めなければ None。"""
    try:
        hh, mm = deadline.split(":")
        return int(hh) * 60 + int(mm)
    except (ValueError, AttributeError):
        return None


def dedup_key(date_str, target):
    return f"{date_str}|{target['jcd']}|{target['rno']}"


def reason_text(reasons, featured_type):
    """通知文に入れる理由（A: トップ40%以上、B: 今日の注目レース）。"""
    parts = []
    if "top40" in reasons:
        parts.append("トップの買い目40%以上")
    if featured_type == "confident":
        parts.append("今日の注目レース（自信）")
    elif featured_type == "rough":
        parts.append("今日の注目レース（荒れ）")
    return "・".join(parts) if parts else "注目レース"


def build_notification(target):
    """通知ペイロード（api/send-push.js と同じ形）。"""
    top_pct = (target["topProb"] * 100) if target.get("topProb") is not None else None
    top_txt = f"{target.get('topCombo') or '—'} {top_pct:.1f}%" if top_pct is not None else "—"
    body = (f"トップ {top_txt}／{reason_text(target.get('reasons', []), target.get('featuredType'))}"
            f"／展示前の予想です")
    return {
        "title": f"{target['venue']} {target['rno']}R（締切{target['deadline']}）",
        "body": body,
        "url": f"{APP_URL}?jcd={target['jcd']}&rno={target['rno']}",
        "tag": f"boatrace-{target['jcd']}-{target['rno']}",
    }


def prev_race_result_present(races, rno):
    """前のレース（R-1）の result（3連単）がレースファイルに入っているか。"""
    for r in races or []:
        if r.get("rno") == rno - 1:
            res = r.get("result") or {}
            return bool(res.get("trifecta"))
    return False


def is_due(target, races, now_minutes):
    """送信タイミングが来たか。races は同じ場の当日レース一覧。"""
    dl = deadline_minutes(target.get("deadline"))
    if dl is None:
        return False
    if now_minutes >= dl:
        return False  # 締切を過ぎたレースには送らない
    rno = target["rno"]
    if rno <= 1:
        # R1：前のレースが無いため締切30分前から送る。
        return now_minutes >= dl - R1_NOTIFY_BEFORE_MINUTES
    prev_dl = None
    for r in races or []:
        if r.get("rno") == rno - 1:
            prev_dl = deadline_minutes(r.get("deadline"))
            break
    if prev_race_result_present(races, rno):
        return True
    if prev_dl is not None and now_minutes >= prev_dl + PREV_RESULT_GRACE_MINUTES:
        return True
    return False


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def main(argv):
    args = {"date": None, "data_dir": "data",
            "targets": "data/push_targets.json",
            "push_url": PUSH_URL_DEFAULT, "now": None, "dry_run": False}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--date":
            i += 1; args["date"] = argv[i]
        elif a == "--data-dir":
            i += 1; args["data_dir"] = argv[i]
        elif a == "--targets":
            i += 1; args["targets"] = argv[i]
        elif a == "--push-url":
            i += 1; args["push_url"] = argv[i]
        elif a == "--now":
            i += 1; args["now"] = argv[i]
        elif a == "--dry-run":
            args["dry_run"] = True
        else:
            print(f"unknown arg: {a}", file=sys.stderr)
            return 2
        i += 1

    jst = datetime.timezone(datetime.timedelta(hours=9))
    now_dt = datetime.datetime.now(jst)
    date_str = args["date"] or race_day_jst(now_dt)
    if args["now"]:
        now_minutes = deadline_minutes(args["now"])
        if now_minutes is None:
            print(f"bad --now: {args['now']}", file=sys.stderr)
            return 2
    else:
        now_minutes = now_dt.hour * 60 + now_dt.minute

    try:
        targets_doc = load_json(args["targets"])
    except FileNotFoundError:
        print(f"no targets file: {args['targets']} (skip)")
        return 0
    except Exception as e:
        print(f"targets file unreadable: {e}", file=sys.stderr)
        return 0
    if targets_doc.get("date") != date_str:
        print(f"targets file is for {targets_doc.get('date')}, today is {date_str} (skip)")
        return 0
    targets = targets_doc.get("targets", [])

    # 場ごとの当日レース一覧（前レースの結果・締切を見るため）。
    races_by_jcd = {}
    for t in targets:
        jcd = t["jcd"]
        if jcd in races_by_jcd:
            continue
        try:
            d = load_json(os.path.join(args["data_dir"], f"races_today_{jcd}.json"))
        except Exception:
            d = {}
        races_by_jcd[jcd] = d.get("races", []) if d.get("date") == date_str else []

    secret = os.environ.get("PUSH_TRIGGER_SECRET")
    due = []
    for t in targets:
        if is_due(t, races_by_jcd.get(t["jcd"], []), now_minutes):
            due.append(t)
    print(f"date={date_str} targets={len(targets)} due={len(due)}")
    for t in due:
        print(f"  due: {t['venue']} {t['rno']}R deadline={t['deadline']} "
              f"top={t.get('topCombo')} {t.get('topProb')} reasons={t.get('reasons')}")
    if args["dry_run"]:
        print("(dry-run: POST していない)")
        return 0
    if not secret:
        print("PUSH_TRIGGER_SECRET が無いため送らない（skip）")
        return 0
    sent = 0
    for t in due:
        payload = json.dumps({
            "secret": secret,
            "dedupKey": dedup_key(date_str, t),
            "notification": build_notification(t),
        }).encode("utf-8")
        req = urllib.request.Request(args["push_url"], data=payload,
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                body = json.loads(res.read().decode("utf-8"))
            print(f"  sent: {t['venue']} {t['rno']}R -> {body}")
            sent += 1
        except Exception as e:
            # 送信失敗はポーリングを止めない（次の tick で再試行する）。
            print(f"  failed: {t['venue']} {t['rno']}R: {e}", file=sys.stderr)
    print(f"posted={sent}/{len(due)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
