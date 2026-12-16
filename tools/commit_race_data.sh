#!/usr/bin/env bash
# BoatRaceSim: レースデータのコミット＋push（差分があるときだけ）。
#
# 使い方:
#   bash tools/commit_race_data.sh [--with-diag | --heartbeat]
#   --with-diag を付けると data/pipeline_diag.json も一緒にコミットする
#   （07:00/22:00 の定期実行やジョブ末尾用）。
#   --heartbeat を付けると、レースデータに差分があるときは診断ファイルも
#   一緒にコミットし、差分がなくても「診断ファイルに触れた最後のコミット」
#   から5分以上経っていれば診断ファイルだけをコミットする（ポーリングの
#   ハートビート用）。ハートビートだけのコミットが2分おきに増えるのを
#   防ぐための間引きで、リポジトリ上の last_poll_at は最大で約5分遅れる。
#   付けない場合は診断ファイルはコミットしない（ポーリングの2分おきの
#   tick では diag は毎回変わるため）。
#
# 終了コード: 0 = push済み／差分なし、1 = push失敗、2 = rebase競合のため
# origin/main にリセットした（呼び出し側は再取得してからもう一度呼ぶこと）。
set -u

WITH_DIAG=0
HEARTBEAT=0
if [ "${1:-}" = "--with-diag" ]; then WITH_DIAG=1; fi
if [ "${1:-}" = "--heartbeat" ]; then HEARTBEAT=1; fi

git config user.name "github-actions[bot]"
git config user.email "github-actions[bot]@users.noreply.github.com"

git add -- data/races_today.json data/races_today_*.json
DATA_CHANGED=0
if ! git diff --cached --quiet; then DATA_CHANGED=1; fi
INCLUDE_DIAG=$WITH_DIAG
if [ "$HEARTBEAT" = 1 ]; then
  if [ "$DATA_CHANGED" = 1 ]; then
    # レースデータに差分があれば診断ファイル（最新ハートビート入り）も同梱する。
    INCLUDE_DIAG=1
  else
    # 差分がなければ、診断ファイルに触れた最後のコミットから5分以上
    # 経っていれば診断ファイルだけをコミットする。一度もコミットされた
    # ことが無ければ含める。
    LAST_DIAG_COMMIT=$(git log -1 --format=%ct -- data/pipeline_diag.json 2>/dev/null || echo "")
    if [ -z "$LAST_DIAG_COMMIT" ]; then
      INCLUDE_DIAG=1
    else
      NOW=$(date +%s)
      if [ $(( NOW - LAST_DIAG_COMMIT )) -ge 300 ]; then
        INCLUDE_DIAG=1
      fi
    fi
  fi
fi
if [ "$INCLUDE_DIAG" = 1 ]; then
  git add -- data/pipeline_diag.json
fi
if git diff --cached --quiet; then
  exit 0
fi

# ハートビートだけのコミットはメッセージで区別する（ログで見分けやすくする）。
if [ "$(git diff --cached --name-only | wc -l)" = 1 ] && git diff --cached --name-only | grep -qx "data/pipeline_diag.json"; then
  git commit -m "Poll heartbeat: $(date -u +%Y-%m-%dT%H:%M:%SZ)" || exit 1
else
  git commit -m "Update race data: $(date -u +%Y-%m-%dT%H:%M:%SZ)" || exit 1
fi

if git push; then
  exit 0
fi
echo "commit_race_data: push rejected; pull --rebase and retry once" >&2
if git pull --rebase; then
  if git push; then
    exit 0
  fi
  echo "commit_race_data: push failed after rebase" >&2
  exit 1
fi
# rebase が競合した：ローカルの変更を捨てて origin/main に戻す。
# 呼び出し側が再取得してからもう一度コミットする（ポーリングの次tickが担う）。
echo "commit_race_data: rebase conflict; reset to origin/main" >&2
git rebase --abort 2>/dev/null || true
git fetch origin main
git reset --hard origin/main
exit 2
