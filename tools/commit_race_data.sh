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
#   再適用できるファイルが無かった（呼び出し側は再取得してからもう一度呼ぶこと）。
#   呼び出し側は再取得してからもう一度呼ぶこと（ポーリングの次tickが担う）。
#   2 のとき作業ツリーは origin/main にリセット済み。
set -u

WITH_DIAG=0
HEARTBEAT=0
if [ "${1:-}" = "--with-diag" ]; then WITH_DIAG=1; fi
if [ "${1:-}" = "--heartbeat" ]; then HEARTBEAT=1; fi

git config user.name "github-actions[bot]"
git config user.email "github-actions[bot]@users.noreply.github.com"

git add -- data/races_today.json data/races_today_*.json data/venues_today.json data/boat_learning.json data/calibration_report.json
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
# うちのコミットの SHA（rebase 中は HEAD が付け替わるため、push 前に保存する）。
OURS=$(git rev-parse HEAD)
echo "commit_race_data: push rejected; pull --rebase and retry once" >&2
# 前回の呼び出しが rebase の途中で中断されていた場合に備え、残っている
# rebase 状態を片付けてから pull --rebase する（2026-12-17の待機
# ハートビート対応で、並行するポーリング同士のコミット競合が増えるため）。
# 進行中の rebase が無ければ何もしない（|| true）。
git rebase --abort 2>/dev/null || true
if git pull --rebase; then
  if git push; then
    exit 0
  fi
  echo "commit_race_data: push failed after rebase" >&2
  exit 1
fi
# rebase が競合した。2026-12-16 run #4 の教訓：
#   ポーリングと出走表が同時に走ると、共有ファイル3つ
#   （data/pipeline_diag.json、data/races_today.json、
#   data/races_today_15.json）だけが競合し、残り13場分の新規ファイルは
#   無関係だった。旧コードはコミット全体を破棄して13ファイルまで消し、
#   ワークフローが失敗を握りつぶしたため「成功なのにデータが無い」になった。
#   競合していないファイルは再適用し、競合したファイルだけ origin の版を残す。
#   （競合ファイルはポーリングが書く共有ファイルで、origin の版の方が
#   新しい展示データ入り。うちの出走表の版は展示が古いため捨ててよい。
#   出走表自体が日中に変わることはほぼ無い。）
#   ただし data/pipeline_diag.json だけは例外で、常にうちの版を再適用する。
#   diag はハートビート／状態ファイルで実データを含まない。うちの版は
#   この tick で今書いたばかりで一番新しい。相手 run が死んでいると
#   origin の版は古いハートビートのままで、残すと「止まって見える」
#   誤報になる（2026-12-20 13:03 の誤報）。相手 run が生きていれば
#   次の tick で自分の新しい diag を上書きする。
echo "commit_race_data: rebase conflict; re-applying non-conflicting files" >&2
CONFLICTED=$(git diff --name-only --diff-filter=U || true)
if [ -z "$CONFLICTED" ]; then
  # 競合ファイルが無い＝rebase の失敗は競合以外（通信障害など）。
  # 旧来どおりリセットして呼び出し側に再取得させる。
  echo "commit_race_data: no conflicting files; reset to origin/main" >&2
  git rebase --abort 2>/dev/null || true
  git fetch origin main
  git reset --hard origin/main
  exit 2
fi
git rebase --abort 2>/dev/null || true
if ! git fetch origin main; then
  echo "commit_race_data: fetch failed during conflict recovery; keeping local commit" >&2
  exit 1
fi
# うちのコミットが変えたファイル一覧。データファイル名に空白は無いため
# for ループで回す。競合したファイルは origin の版を残し、それ以外は
# うちのコミットの版を再適用する（git checkout はインデックスを書き換える）。
CHANGED=$(git diff-tree --no-commit-id --name-only -r "$OURS")
git reset --hard origin/main
for f in $CHANGED; do
  if [ "$f" = "data/pipeline_diag.json" ]; then
    # 診断ファイルだけは競合していてもうちの版を再適用する（上記コメント参照）。
    echo "commit_race_data: re-applying our version of $f (diag is always ours)" >&2
    git checkout "$OURS" -- "$f"
    continue
  fi
  if printf '%s\n' "$CONFLICTED" | grep -Fxq "$f"; then
    echo "commit_race_data: keeping origin version of $f (conflicted)" >&2
    continue
  fi
  git checkout "$OURS" -- "$f"
done
if git diff --cached --quiet; then
  # 再適用できたファイルが無い（変えたファイルが全て競合した）。
  # ただし origin に既に同じ日付の出走表が入っている場合は、別経路
  # （手動push・他の run）で同じ作業が済んだ冗長なだけなので、失敗では
  # なく成功として終える。2026-12-17 run #17 の教訓：手動push b93adf5
  # （12/17 出走表）と競合して全ファイル競合→exit 2 となり、データは
  # 揃っているのに run が失敗扱いになった。
  OURS_DATE=$(git show "$OURS":data/races_today.json 2>/dev/null | python3 -c "import json,sys; print(json.load(sys.stdin).get('date',''))" 2>/dev/null || echo "")
  ORIGIN_DATE=$(git show origin/main:data/races_today.json 2>/dev/null | python3 -c "import json,sys; print(json.load(sys.stdin).get('date',''))" 2>/dev/null || echo "")
  if [ -n "$OURS_DATE" ] && [ "$OURS_DATE" = "$ORIGIN_DATE" ]; then
    echo "commit_race_data: racelist for $OURS_DATE already in origin/main; nothing to do" >&2
    exit 0
  fi
  echo "commit_race_data: all changed files conflicted; nothing to re-apply" >&2
  exit 2
fi
git commit -m "Update race data: $(date -u +%Y-%m-%dT%H:%M:%SZ) (re-applied after rebase conflict)" || exit 1
if git push; then
  exit 0
fi
echo "commit_race_data: push failed after re-apply" >&2
exit 1
