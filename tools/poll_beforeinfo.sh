#!/usr/bin/env bash
# BoatRaceSim: 直前情報の常駐ポーリング（2分おき）。
#
# 締切5〜7分前までに展示反映の買い目を出すため、15分おきの定期実行では
# 間に合わない。代わりにこのループを GitHub Actions の長時間ジョブで回し、
# 2分おきに update_race_data.py --mode beforeinfo を呼んで、データに
# 差分があったときだけ commit＋push する。
#
# 使い方:
#   bash tools/poll_beforeinfo.sh --until HH:MM [--date YYYY-MM-DD]
#     UTCの HH:MM まで回す（GitHub Actions のシフト用。開始が遅れても
#     終了時刻は変わらない。終了時刻を過ぎていたら即終了する）。
#   bash tools/poll_beforeinfo.sh --minutes N [--date YYYY-MM-DD]
#     N分間回す（手動実行・テスト用。既定30分）。
#   --interval SECONDS（既定120）: tick間隔。テスト用に短くできる。
#
# 1回の取得は締切20分以内のレースだけが対象（update_race_data.py の窓）。
# 対象の場は「当日分の data/races_today_{jcd}.json が存在する場」に絞る。
# 07:00の出走表ジョブがまだ終わっていない場は対象外になり、その場の
# ファイルが現れた後の tick から自動で拾い始める。ファイルが無い場の
# 出走表HTML取得（遅い・403の恐れ）に時間を取られないための絞り込み。
#
# 1ジョブは最大で約4時間20分（シフト制）。Actionsの上限6時間を大きく
# 下回る。ジョブが死んだら次のシフトの定時ジョブが再開する。
# push競合は tools/commit_race_data.sh が pull --rebase＋リトライ1回で
# 処理し、rebase競合時は origin/main に戻して次のtickで再取得する。
#
# 警報（ハートビート）:
#   各tickで update_race_data.py が data/pipeline_diag.json の
#   "poll_heartbeat" を更新する（last_poll_at / last_success_at /
#   last_exhibition_at / consecutive_failures / last_error / fetched /
#   exhibition_fetched / next_deadline_at）。ウォッチドッグ（別途 cron）が
#   このファイルを読んで2段階で判定する（第1段：10分以上更新なし、
#   第2段：レースが差し迫っているのに展示データが15分以上来ない。
#   2026-12-16のGemini監修レビューで30分→15分に厳格化。たくみ承認）。
#   ハートビートだけのコミットは5分おきに間引く（commit_race_data.sh
#   --heartbeat）。リポジトリ上の last_poll_at は最大で約5分遅れるため、
#   第1段の10分判定には約4分の余裕がある。
#   python がクラッシュ等でハートビートを書けなかった反復は
#   tools/record_poll_failure.py が追記する。取得は成功したがその後の
#   push が失敗した反復も、--force で push 失敗として記録する（成功
#   ハートビートを書いた直後のため、通常の多重カウント防止では弾かれる）。
#   1反復につき失敗は1回まで数える。push 失敗の連続は診断ファイルの
#   カウンタ（取得成功で0に戻る）では蓄積しないため、シェル変数 PUSH_FAILS
#   で数え、5回でジョブを失敗終了させる。
#   一時的な取得失敗はリトライ＋次tickへ進むが、連続失敗が5回を超えたら
#   このスクリプトは終了コード1で終わる（Actionsのrunが失敗として残り、
#   次の定時ジョブが再開する）。末尾の診断コミット（if: always()）が
#   失敗記録入りの診断ファイルを push する。
set -u

UNTIL=""
MINUTES=30
DATE_ARG=""
INTERVAL=120
while [ $# -gt 0 ]; do
  case "$1" in
    --until) UNTIL="$2"; shift 2 ;;
    --minutes) MINUTES="$2"; shift 2 ;;
    --date) DATE_ARG="--date $2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [ -n "$UNTIL" ]; then
  # 終了時刻（UTCの HH:MM）までの秒数を計算する。終了時刻が現在時刻より
  # 前の日付に見える場合（23時開始→終了03:20など）は翌日のものとみなす。
  # 安全弁として最長290分で打ち切る（ジョブの timeout-minutes 300 の内側）。
  NOW_S=$(date -u +%s)
  END_DAY=$(date -u +%Y-%m-%d)
  END_S=$(date -u -d "$END_DAY $UNTIL:00" +%s 2>/dev/null || date -u -d "$UNTIL" +%s)
  if [ "$END_S" -le "$NOW_S" ]; then
    END_S=$(( END_S + 86400 ))
  fi
  REMAIN=$(( END_S - NOW_S ))
  if [ "$REMAIN" -gt 17400 ]; then
    REMAIN=17400
  fi
  if [ "$REMAIN" -le 0 ]; then
    echo "poll: shift end $UNTIL UTC already passed; exiting"
    exit 0
  fi
else
  REMAIN=$(( MINUTES * 60 ))
fi
END=$(( $(date +%s) + REMAIN ))
echo "poll: running for ${REMAIN}s (until $(date -u -d "@$END" +%H:%M) UTC, interval ${INTERVAL}s)"

# 当日分の場ファイルがある場コードだけをカンマ区切りで返す。
# 日付が当日でないファイル（前日の残り）は対象外。
todays_jcds() {
  python3 -c "
import datetime, glob, json, os
today = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9))).date().isoformat()
out = []
for f in sorted(glob.glob('data/races_today_??.json')):
    try:
        d = json.load(open(f))
    except Exception:
        continue
    if d.get('date') == today and d.get('races'):
        out.append(os.path.basename(f)[12:14])
print(','.join(out))
"
}

# 診断ファイルのハートビートから連続失敗回数を読む（無ければ0）。
consecutive_failures() {
  python3 -c "
import json
try:
    d = json.load(open('data/pipeline_diag.json'))
    print(d.get('poll_heartbeat', {}).get('consecutive_failures', 0) or 0)
except Exception:
    print(0)
" 2>/dev/null || echo 0
}

TICK=0
# 連続 push 失敗の回数（シェル変数）。診断ファイルの consecutive_failures は
# フェッチャーが取得成功のたびに 0 に戻すため、push 失敗だけでは
# 蓄積しない。push 失敗の連続はここで数え、5回でジョブを失敗終了させる。
PUSH_FAILS=0
while [ "$(date +%s)" -lt "$END" ]; do
  TICK=$(( TICK + 1 ))
  TICK_START=$(date +%s)
  # INTERVAL刻みの境界に合わせるための次tick開始時刻
  NEXT_TICK=$(( ((TICK_START / INTERVAL) + 1) * INTERVAL ))
  JCDS=$(todays_jcds)
  if [ -z "$JCDS" ]; then
    echo "poll tick $TICK: no race data files for today yet; waiting for 07:00 racelist job"
  else
    FETCH_OK=1
    RECORDED_THIS_TICK=0
    # shellcheck disable=SC2086
    python3 update_race_data.py --mode beforeinfo --jcd "$JCDS" $DATE_ARG
    PY_RC=$?
    if [ "$PY_RC" -ne 0 ]; then
      FETCH_OK=0
      echo "poll tick $TICK: beforeinfo fetch exited $PY_RC (see pipeline_diag.json)"
      python3 tools/record_poll_failure.py \
        --reason "update_race_data.py exited $PY_RC" \
        --tick-start-epoch "$TICK_START" || true
      RECORDED_THIS_TICK=1
    fi
    bash tools/commit_race_data.sh --heartbeat
    RC=$?
    COMMIT_FAILED=0
    if [ "$RC" = 2 ]; then
      # rebase競合で origin/main に戻したので、もう一度取得してコミットする
      echo "poll tick $TICK: re-fetched after reset"
      REFETCH_START=$(date +%s)
      # shellcheck disable=SC2086
      python3 update_race_data.py --mode beforeinfo --jcd "$JCDS" $DATE_ARG
      REFETCH_RC=$?
      if [ "$REFETCH_RC" -ne 0 ]; then
        echo "poll tick $TICK: re-fetch after reset exited $REFETCH_RC"
        python3 tools/record_poll_failure.py \
          --reason "re-fetch after rebase conflict exited $REFETCH_RC" \
          --tick-start-epoch "$REFETCH_START" || true
        RECORDED_THIS_TICK=1
      fi
      bash tools/commit_race_data.sh --heartbeat
      RC=$?
      if [ "$RC" -ne 0 ]; then
        COMMIT_FAILED=1
      fi
    elif [ "$RC" -ne 0 ]; then
      # push 失敗（rebase 後の再 push 失敗など）。取得自体は成功している。
      COMMIT_FAILED=1
    fi
    if [ "$COMMIT_FAILED" = 1 ]; then
      PUSH_FAILS=$(( PUSH_FAILS + 1 ))
    else
      PUSH_FAILS=0
    fi
    if [ "$COMMIT_FAILED" = 1 ] && [ "$FETCH_OK" = 1 ] && [ "$RECORDED_THIS_TICK" = 0 ]; then
      # 取得は成功したが push できなかった。フェッチャーが成功ハートビートを
      # 書いた直後のため、通常の記録は多重カウント防止で弾かれる。
      # --force で push 失敗として記録し、連続失敗に数える（5回でジョブ失敗）。
      # この反復で既に失敗を記録済みなら1反復1回までとし、二重に数えない。
      echo "poll tick $TICK: push failed (commit exit $RC); recording as poll failure" >&2
      python3 tools/record_poll_failure.py \
        --reason "commit/push failed (commit_race_data.sh exit $RC)" \
        --tick-start-epoch "$TICK_START" --force || true
    fi
    if [ "$PUSH_FAILS" -ge 5 ]; then
      echo "poll tick $TICK: $PUSH_FAILS consecutive push failures; failing the job so the next scheduled shift restarts it" >&2
      exit 1
    fi
    # 連続失敗が5回を超えたらジョブを失敗終了させる（次の定時ジョブが再開する）。
    CONSEC_FAIL=$(consecutive_failures)
    if [ "${CONSEC_FAIL:-0}" -ge 5 ]; then
      echo "poll tick $TICK: $CONSEC_FAIL consecutive failures; failing the job so the next scheduled shift restarts it" >&2
      exit 1
    fi
  fi
  # 次のINTERVAL境界まで待つ（取得がINTERVALを超えたら即次へ）
  NOW=$(date +%s)
  if [ "$NOW" -lt "$END" ]; then
    SLEEP=$(( NEXT_TICK - NOW ))
    if [ "$SLEEP" -gt 0 ]; then
      sleep "$SLEEP"
    fi
  fi
done
echo "poll: shift ended after $TICK ticks"
