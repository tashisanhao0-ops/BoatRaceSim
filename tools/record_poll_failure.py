#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ポーリングの失敗を診断ファイルのハートビートに追記する。

tools/poll_beforeinfo.sh から呼ぶ。update_race_data.py がクラッシュ等で
ハートビートを書けなかった反復（python が非0終了し、診断ファイルの
last_poll_at がこの反復の開始時刻より古いまま）の失敗を記録する。
この反復が既に記録済みなら何もしない（多重カウント防止）。

update_race_data.py には依存しない（標準ライブラリのみ）。このスクリプト
はまさに update_race_data.py が壊れたときのための安全網なので、そちらを
import すると一緒に死ぬ。ハートビートの書式の正本は
update_race_data.py の poll_heartbeat（build_poll_heartbeat）の方で、
フィールド名・意味はそちらと一致させること。

使い方:
  python3 tools/record_poll_failure.py --reason "exit code 1" \
      [--http-status 403] [--tick-start-epoch 1797394800] [--data-dir data]

終了コードは常に 0（記録自体の失敗でポーリングループを止めない）。
"""
import argparse
import datetime
import json
import os
import sys

JST = datetime.timezone(datetime.timedelta(hours=9))


def _iso_jst(dt):
    return dt.astimezone(JST).isoformat(timespec="seconds")


def _load_diag(data_dir):
    try:
        with open(os.path.join(data_dir, "pipeline_diag.json"),
                  encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _write_diag(diag, data_dir):
    os.makedirs(data_dir, exist_ok=True)
    with open(os.path.join(data_dir, "pipeline_diag.json"), "w",
              encoding="utf-8") as f:
        json.dump(diag, f, ensure_ascii=False, indent=2)


def record_failure(data_dir, reason, http_status=None, now_jst=None,
                   tick_start_epoch=None, force=False):
    """失敗を1回分だけハートビートに追記する。記録済みなら何もしない。
    force=True の場合は多重カウント防止を迂回する。取得は成功したが
    その後の push が失敗した反復（フェッチャーが成功ハートビートを書いた
    直後のため、通常の判定では「記録済み」と弾かれる）用。
    戻り値: （更新後の）ハートビート。"""
    now_jst = now_jst or datetime.datetime.now(JST)
    diag = _load_diag(data_dir)
    prev_hb = diag.get("poll_heartbeat") or {}
    last = prev_hb.get("last_poll_at")
    if last and not force:
        try:
            last_dt = datetime.datetime.fromisoformat(last)
            if tick_start_epoch is not None:
                if last_dt.timestamp() >= tick_start_epoch:
                    return prev_hb  # 既にこの反復が記録済み
            elif (now_jst - last_dt).total_seconds() < 120:
                return prev_hb
        except ValueError:
            pass
    today = now_jst.date().isoformat()
    prev_date = None
    if last:
        try:
            prev_date = datetime.datetime.fromisoformat(last).date().isoformat()
        except ValueError:
            prev_date = None
    prev_failures = (prev_hb.get("consecutive_failures", 0)
                     if prev_date == today else 0)
    hb = {
        "last_poll_at": _iso_jst(now_jst),
        "last_success_at": prev_hb.get("last_success_at"),
        "last_exhibition_at": prev_hb.get("last_exhibition_at"),
        "consecutive_failures": prev_failures + 1,
        "last_error": {
            "at": _iso_jst(now_jst),
            "reason": reason,
            "http_status": http_status,
        },
        "fetched": prev_hb.get("fetched") or [],
        "exhibition_fetched": [],
        "next_deadline_at": prev_hb.get("next_deadline_at"),
    }
    diag["poll_heartbeat"] = hb
    _write_diag(diag, data_dir)
    return hb


def main(argv=None):
    p = argparse.ArgumentParser(description="ポーリング失敗のハートビート追記")
    p.add_argument("--reason", required=True, help="失敗の理由")
    p.add_argument("--http-status", type=int, default=None,
                   help="失敗時のHTTPステータス（分かる場合）")
    p.add_argument("--tick-start-epoch", type=int, default=None,
                   help="この反復の開始時刻（UNIX秒）。last_poll_at がこれより"
                        "新しければ記録済みとして何もしない")
    p.add_argument("--force", action="store_true",
                   help="多重カウント防止を迂回して必ず記録する。"
                        "取得は成功したがその後の push が失敗した反復用")
    p.add_argument("--data-dir", default="data",
                   help="診断ファイルのあるディレクトリ（既定: data）")
    args = p.parse_args(argv)
    try:
        hb = record_failure(
            args.data_dir, args.reason, args.http_status,
            tick_start_epoch=args.tick_start_epoch, force=args.force)
    except Exception as e:  # noqa: BLE001 - 記録の失敗でループを止めない
        print(f"record_poll_failure warning: {e}")
        return 0
    print("poll heartbeat: " + json.dumps(hb, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
