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
#     UTCの HH:MM まで回す（GitHub Actions の毎時起動用。開始が遅れても
#     終了時刻は変わらない。終了時刻を過ぎていたら即終了する）。
#   bash tools/poll_beforeinfo.sh --minutes N [--date YYYY-MM-DD]
#     N分間回す（手動実行・テスト用。既定30分）。
#   --interval SECONDS（既定120）: tick間隔。テスト用に短くできる。
#
# 1回の取得は締切20分以内のレースだけが対象（update_race_data.py の窓）。
# 対象の場は「当日分の data/races_today_{jcd}.json が存在する場」に絞る。
# 04:00の出走表ジョブがまだ終わっていない場は対象外になり、その場の
# ファイルが現れた後の tick から自動で拾い始める。ファイルが無い場の
# 出走表HTML取得（遅い・403の恐れ）に時間を取られないための絞り込み。
#
# 出走表の自己修復（2026-12-17の教訓）：07:00ジョブが発火しなかった朝、
# ポーリングは出走表待ちで3時間空回りした。GitHub Actions のスケジュール
# 起動は best-effort で確約されない。そこで各 tick の終わりに
# `update_race_data.py --mode ensure-racelist` を呼び、今日の開催場のうち
# 出走表ファイルが無い／不完全な場を1場だけ取得する。ポーリングが先で取得は
# そのあと。出走表が一部ある場合、レースが差し迫っている tick では取得せず
# 既にある場のポーリングを優先する。出走表が全く無い場合はレースが
# 差し迫っていても取得を試みる（ポーリングするものが無いため遅らせるものが
# 無い）。取得に失敗したら10分（RACELIST_RETRY_SECONDS）だけ間を空けて
# リトライする（2分おきに連打しない）。取得できたら次の tick からその場を
# ポーリングする。全場そろったことが確認できたら、この run ではもう試みない。
# 04:00ジョブと重なった場合の競合は、アトミックな書き込みと前回値保持で
# 吸収する（後勝ちで安全。詳細は update_race_data.py の ensure-racelist
# のコメントと docs/OPERATIONS.md §4）。
#
# 起動は毎時（08:00〜21:00 JST）。1 run は次の毎時起動＋5分まで回す
# （65分。21:00 JST の run だけ22:00 JST の結果ジョブと重ならないよう
# 22:00 JST で終える）。開始時にリポジトリ上のハートビートを見て、
# 他のポーリングが生きていればその予定終了時刻まで待ってから引き継ぐ
# （下の wait_for_handover）。前の run が死んでも次の毎時起動が
# 最大で約1時間後には引き継ぐ（旧3シフト制の最大約4時間20分から短縮）。
# 引き継ぎ待ちのあいだは1分おきにハートビートを読み直し、古くなれば
# 予定終了時刻を待たずに即座に引き継ぐ。
# push競合は tools/commit_race_data.sh が pull --rebase＋リトライ1回で
# 処理し、rebase競合時は origin/main に戻して次のtickで再取得する。
# 長い出走表 run（04:00 JST・60〜70分）は別 run として並行に走るため、
# ポーリングをブロックしない。concurrency グループは使わない（使えば
# 出走表・結果の run まで直列化／キャンセルしてしまうため。詳細は
# docs/OPERATIONS.md §4）。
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
#   出走表待ちの tick でもハートビートを更新・コミットする（2026-12-17の
#   教訓：出走表が無いと beforeinfo の fetch が走らず、ハートビートが更新
#   されないため、ウォッチドッグは「待機中」と「死亡」を区別できなかった）。
#   待機中は last_poll_at だけを更新し、waiting_for_racelist=true と
#   waiting_since を立てる（last_success_at は触らない。liveness と
#   readiness の分離。Gemini監修 2026-12-17）。コミットは開始時1回＋
#   1時間に1回に間引く（2分おきのコミットは履歴を汚すため）。
#   ウォッチドッグは待機中は last_poll_at だけを生死判定に使い（しきい値90分）、
#   待機が30分以上続いたら「出走表が遅れている」として知らせる。
#   なお待機中の tick でも、tick の終わりに出走表の自己修復
#   （ensure-racelist）が走る。取得に失敗したら待機が続き、取得できたら
#   次の tick から通常ポーリングになる（待機フラグは build_poll_heartbeat
#   がハートビートを作り直す際に消える）。
#   python がクラッシュ等でハートビートを書けなかった反復は
#   tools/record_poll_failure.py が追記する。取得は成功したがその後の
#   push が失敗した反復も、--force で push 失敗として記録する（成功
#   ハートビートを書いた直後のため、通常の多重カウント防止では弾かれる）。
#   1反復につき失敗は1回まで数える。push 失敗の連続は診断ファイルの
#   カウンタ（取得成功で0に戻る）では蓄積しないため、シェル変数 PUSH_FAILS
#   で数え、5回でジョブを失敗終了させる。
#   一時的な取得失敗はリトライ＋次tickへ進むが、連続失敗が5回を超えたら
#   このスクリプトは終了コード1で終わる（Actionsのrunが失敗として残り、
#   次の毎時起動が再開する）。末尾の診断コミット（if: always()）が
#   失敗記録入りの診断ファイルを push する。
#
# 引き継ぎ用のリース（poll_expected_end_at）:
#   このスクリプトは各 tick のコミット直前に、自分の予定終了時刻を
#   data/pipeline_diag.json の poll_heartbeat.poll_expected_end_at
#   （JST ISO）に書き込む。次の毎時起動が「他のポーリングが生きている」
#   と見たとき、この時刻まで待ってから引き継ぐ（引き継ぎギャップ対策）。
#   毎 tick 書き直すのは、update_race_data.py と record_poll_failure.py
#   がハートビートを毎回作り直すため（未知のフィールドは消える）。
#   トップレベルのキーにも置けない（update_race_data.py の main() が
#   診断ファイル全体を作り直し、poll_heartbeat 以外は消えるため）。
set -u

# --- 引き継ぎ（alive check）とリース ---
# 毎時起動の run は、開始時にリポジトリ上のハートビートを見て、他の
# ポーリングが生きていればその予定終了時刻まで待ってから引き継ぐ。
# 「生きていれば exit」だけだと引き継ぎギャップができる（例：08:00 の run が
# 09:05 に終わるのに 09:00 の run が exit 済みで、10:00 まで誰も回さない）。
# そのため生きているポーリングの予定終了時刻（リース）を待ち、
# 待つあいだも1分おきにハートビートを読み直して、古くなれば即座に引き継ぐ。
#
# 生死判定のしきい値 POLL_STALE_SECONDS（既定900秒=15分）の根拠:
#   生きているポーリングでも、リポジトリ上の last_poll_at は
#   (a) ハートビートだけのコミットの間引き（5分おき）で最大約5分、
#   (b) raw.githubusercontent.com の CDN キャッシュ（max-age=300）で最大約5分、
#   (c) 1 tick の取得時間で約1〜2分、遅れて見える。最悪で約12分。
#   「3分以内なら生きている」では (a) だけでも満たせず、生きている
#   ポーリングを死んだと誤判定して二重起動する。15分なら最悪の遅れ
#   （約12分）に約3分の余裕があり、生きているものを死んだと誤ることは
#   ほぼない。逆に死んでからの検出は最大15分遅れるが、待ちのあいだの
#   再読で古くなった時点で即引き継ぐため実害は小さい（回復は毎時起動が担う）。
# 環境変数（テスト用に上書きできる）:
#   POLL_DIAG_URL: 読む診断ファイルのURL（既定は本リポジトリの raw URL）
#   POLL_STALE_SECONDS: 生死判定のしきい値（秒。既定900）
#   POLL_ALIVE_RECHECK_SECONDS: 引き継ぎ待ちの再読間隔（秒。既定60）
#   POLL_MAX_WAIT_SECONDS: 引き継ぎ待ちの上限（秒。既定4500=75分）
#   POLL_FALLBACK_WAIT_SECONDS: リースが無いときの待ち時間（秒。既定300=5分）
#   POLL_SKIP_ALIVE_CHECK=1: alive check をしない（テスト用）
POLL_DIAG_URL="${POLL_DIAG_URL:-https://raw.githubusercontent.com/tashisanhao0-ops/BoatRaceSim/main/data/pipeline_diag.json}"
POLL_STALE_SECONDS="${POLL_STALE_SECONDS:-900}"
POLL_ALIVE_RECHECK_SECONDS="${POLL_ALIVE_RECHECK_SECONDS:-60}"
POLL_MAX_WAIT_SECONDS="${POLL_MAX_WAIT_SECONDS:-4500}"
POLL_FALLBACK_WAIT_SECONDS="${POLL_FALLBACK_WAIT_SECONDS:-300}"
POLL_SKIP_ALIVE_CHECK="${POLL_SKIP_ALIVE_CHECK:-0}"

# 出走表の自己修復（ensure-racelist）の設定（2026-12-17の教訓）。
# 04:00の出走表ジョブが不発でも、ポーリングが自力で出走表を取りに行く。
#   RACELIST_RETRY_SECONDS: 出走表の取得に失敗したあと、次に試みるまでの
#     間隔（秒。既定600=10分）。成功したときは次の tick ですぐ次の場を
#     取りに行く（前進しているため連打ではない）。失敗だけを間引く。
#   RACELIST_IMMINENT_MINUTES: レースの締切がこの分数以内に迫っている
#     tick では出走表の取得をしない（ポーリングを優先する）。
#   RACELIST_SKIP_SELF_HEAL=1: 自己修復をしない（テスト用）。
RACELIST_RETRY_SECONDS="${RACELIST_RETRY_SECONDS:-600}"
RACELIST_IMMINENT_MINUTES="${RACELIST_IMMINENT_MINUTES:-25}"
RACELIST_SKIP_SELF_HEAL="${RACELIST_SKIP_SELF_HEAL:-0}"

# リモートの診断ファイルから poll_heartbeat を読む。
# 成功すれば "LAST_EPOCH EXPECTED_END_EPOCH" を出力する（欠けている項目は空）。
# 取得失敗・JSON不正・ハートビート無しの場合は非0で終了する。
remote_poll_state() {
  curl -fsSL --max-time 20 "$POLL_DIAG_URL" 2>/dev/null | python3 -c '
import datetime, json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
hb = d.get("poll_heartbeat")
if not isinstance(hb, dict):
    sys.exit(1)
def to_epoch(s):
    if not isinstance(s, str) or not s:
        return ""
    try:
        return str(int(datetime.datetime.fromisoformat(s).timestamp()))
    except ValueError:
        return ""
print(to_epoch(hb.get("last_poll_at")) + " " + to_epoch(hb.get("poll_expected_end_at")))
'
}

# この run の予定終了時刻（END）を data/pipeline_diag.json の
# poll_heartbeat.poll_expected_end_at（JST ISO）に書き込む。
# update_race_data.py と record_poll_failure.py はハートビートを毎回
# 作り直すため、このフィールドは tick ごとに消える。コミットの直前に
# 毎回書き直すことで、リポジトリ上のコピーに残す。失敗しても
# ポーリングは止めない（リースが無ければ次の run は時刻枠から推定する）。
stamp_lease() {
  python3 - "$END_JST_ISO" <<'PYEOF' || true
import json, sys
iso = sys.argv[1]
try:
    with open("data/pipeline_diag.json", encoding="utf-8") as f:
        d = json.load(f)
except Exception:
    d = {}
if not isinstance(d, dict):
    d = {}
hb = d.get("poll_heartbeat")
if not isinstance(hb, dict):
    hb = {}
hb["poll_expected_end_at"] = iso
d["poll_heartbeat"] = hb
with open("data/pipeline_diag.json", "w", encoding="utf-8") as f:
    json.dump(d, f, ensure_ascii=False, indent=2)
PYEOF
}

# 出走表待ちのハートビートを data/pipeline_diag.json に書き込む。
# 出走表ファイルが無い tick では update_race_data.py が走らず、ハートビートが
# 更新されないため、ウォッチドッグは「待機中」と「死亡」を区別できなかった
# （2026-12-17朝の教訓：run #16 が3時間「waiting for 07:00 racelist job」
# のまま何もコミットせず、午前1Rの展示を取り逃した）。
# 待機中は liveness と readiness を分離する（Gemini監修 2026-12-17）：
#   - liveness: last_poll_at だけを更新する（プロセスが生きて tick している証拠）。
#   - readiness: waiting_for_racelist=true と waiting_since を立てる。
#     last_success_at / consecutive_failures は触らない（取得が成功した
#     わけではないため）。next_deadline_at は null にする（出走表が無ければ
#     当日の締切は分からない）。fetched / exhibition_fetched は空にする
#     （この tick では何も取得していない）。
# update_race_data.py の build_poll_heartbeat はハートビートを作り直す際に
# 未知のフィールドを落とすため、出走表が現れて通常 tick が走ると
# waiting_for_racelist / waiting_since は消える（待機終了）。
# 書き込みに失敗してもポーリングは止めない（|| true）。
stamp_waiting_heartbeat() {
  python3 - <<'PYEOF' || true
import datetime, json
JST = datetime.timezone(datetime.timedelta(hours=9))
try:
    with open("data/pipeline_diag.json", encoding="utf-8") as f:
        d = json.load(f)
except Exception:
    d = {}
if not isinstance(d, dict):
    d = {}
hb = d.get("poll_heartbeat")
if not isinstance(hb, dict):
    hb = {}
now = datetime.datetime.now(JST)
prev_waiting = hb.get("waiting_for_racelist") is True
prev_since = hb.get("waiting_since")
hb["last_poll_at"] = now.isoformat(timespec="seconds")
hb["waiting_for_racelist"] = True
if prev_waiting and isinstance(prev_since, str) and prev_since:
    hb["waiting_since"] = prev_since
else:
    hb["waiting_since"] = now.isoformat(timespec="seconds")
hb["next_deadline_at"] = None
hb["fetched"] = []
hb["exhibition_fetched"] = []
d["poll_heartbeat"] = hb
with open("data/pipeline_diag.json", "w", encoding="utf-8") as f:
    json.dump(d, f, ensure_ascii=False, indent=2)
PYEOF
}

# 待機中ハートビートのコミット（開始時1回＋1時間に1回）。
# 2分おきに毎回コミットすると1日数百コミットになり履歴が汚れるため
# （Gemini監修 2026-12-17）、前回の diag コミットから1時間以上経って
# いる場合だけ commit_race_data.sh --heartbeat を呼ぶ。初回の待機 tick
# では前回の diag コミットが前日分などで古いため、開始時の1回が入る。
# 失敗した場合は10分間は再試行しない（連打防止）。成功・失敗にかかわらず
# 終了コードは常に 0（待機中のコミット失敗でポーリングを止めない。
# ハートビートが古くなればウォッチドッグが警報する）。
# commit_race_data.sh --heartbeat は5分間引きでコミットしないことがあるが、
# ここでは前回コミットから1時間以上経っている場合だけ呼ぶため、5分間引き
# には当たらない（1時間＞5分）。
WAITING_ATTEMPT_AT=0
# 出走表の自己修復の状態（tick をまたいで保持するシェル変数）。
RACELIST_COMPLETE=0   # 1: 全場の出走表がそろっていると確認済み（この run ではもう試みない）
RACELIST_FAILED=0     # 1: 前回の取得が失敗した（バックオフ中）
RACELIST_ATTEMPT_AT=0 # 前回の取得を試みた時刻（UNIX秒）
maybe_commit_waiting_heartbeat() {
  local now last_diag_commit
  now=$(date +%s)
  last_diag_commit=$(git log -1 --format=%ct -- data/pipeline_diag.json 2>/dev/null || echo 0)
  if [ "$last_diag_commit" -gt 0 ] && [ $(( now - last_diag_commit )) -lt 3600 ]; then
    return 0
  fi
  if [ "$WAITING_ATTEMPT_AT" -ne 0 ] && [ $(( now - WAITING_ATTEMPT_AT )) -lt 600 ]; then
    return 0
  fi
  WAITING_ATTEMPT_AT=$now
  if ! bash tools/commit_race_data.sh --heartbeat; then
    echo "poll tick $TICK: waiting heartbeat commit failed; will retry in 10 min" >&2
  fi
  return 0
}

# レースの締切が RACELIST_IMMINENT_MINUTES 分以内に迫っているか。
# 迫っている場合は 0（真）を返す（出走表の取得よりポーリングを優先するため）。
# ファイルが無い（出走表がまだ無い）場合は迫っているレースは無いので
# 1（偽）を返す。判定に失敗した場合は進むことを優先して 1 を返す。
race_imminent() {
  python3 - "$RACELIST_IMMINENT_MINUTES" <<'PYEOF'
import datetime, glob, json, sys
minutes = int(sys.argv[1])
now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9)))
# レース日は 04:00 JST で切り替わる（update_race_data.py の race_day と同じ扱い）。
today = (now.date() - datetime.timedelta(days=1) if now.hour < 4 else now.date()).isoformat()
for f in glob.glob("data/races_today_??.json"):
    try:
        d = json.load(open(f))
    except Exception:
        continue
    if d.get("date") != today:
        continue
    for r in d.get("races", []):
        dl = r.get("deadline")
        if not dl:
            continue
        try:
            hh, mm = dl.split(":")
            dl_dt = now.replace(hour=int(hh), minute=int(mm),
                                second=0, microsecond=0)
        except ValueError:
            continue
        delta = (dl_dt - now).total_seconds() / 60.0
        if 0 <= delta <= minutes:
            sys.exit(0)
sys.exit(1)
PYEOF
}

# 出走表の自己修復を1回試みる（1場だけ取得する）。
# 戻り値 0: 取得して前進した／全場そろっている。1: 失敗した。
# 全場そろっている場合（出力に "have racelist for" がある）は
# RACELIST_COMPLETE=1 を立て、この run ではもう試みない。
# （当日の開催場は朝に決まるため、そろった後に増えることはない。
#  次の毎時起動は新しい run なのでまた確認する。）
try_ensure_racelist() {
  local out rc
  RACELIST_ATTEMPT_AT=$(date +%s)
  # shellcheck disable=SC2086
  out=$(python3 update_race_data.py --mode ensure-racelist $DATE_ARG 2>&1)
  rc=$?
  echo "$out"
  if [ "$rc" -eq 0 ]; then
    RACELIST_FAILED=0
    if printf '%s\n' "$out" | grep -q "have racelist for"; then
      RACELIST_COMPLETE=1
    fi
    return 0
  fi
  RACELIST_FAILED=1
  return 1
}

# 他のポーリングが生きていれば、引き継ぎ時刻まで待つ。
# 戻り値 0: この run がポーリングしてよい。1: 窓（END）が終わったので静かに終了する。
wait_for_handover() {
  if [ "$POLL_SKIP_ALIVE_CHECK" = 1 ]; then
    return 0
  fi
  local wait_deadline wait_until announced_until now state last_epoch end_epoch age sleep_for
  wait_deadline=$(( $(date +%s) + POLL_MAX_WAIT_SECONDS ))
  announced_until=""
  while :; do
    now=$(date +%s)
    if [ "$now" -ge "$END" ]; then
      echo "poll: window ended while waiting for handover; exiting quietly"
      return 1
    fi
    if ! state=$(remote_poll_state); then
      # 読めない（ネットワーク障害・まだ一度も走っていない等）場合は
      # 進むことを優先する（fail open）。最悪は短時間の二重起動で、
      # 止まる（ギャップ）よりまし。
      echo "poll: could not read remote heartbeat; proceeding (fail open)"
      return 0
    fi
    read -r last_epoch end_epoch <<< "$state"
    if [ -z "$last_epoch" ]; then
      echo "poll: no remote heartbeat; proceeding"
      return 0
    fi
    age=$(( now - last_epoch ))
    if [ "$age" -gt "$POLL_STALE_SECONDS" ]; then
      echo "poll: remote heartbeat is ${age}s old (stale); taking over"
      return 0
    fi
    # 生きている。他のポーリングの予定終了時刻まで待つ。
    if [ -n "$end_epoch" ] && [ "$end_epoch" -gt "$now" ]; then
      wait_until=$end_epoch
    else
      # リース無し（旧バージョンの run・リースのコミット前等）:
      # 毎時起動の設計上、前の run は次の毎時起動＋5分で終わるはずなので、
      # 5分だけ待つ。遅れて開始した run だと早めに引き継いで短時間の
      # 二重起動になる（リースがあれば回避できる）。
      wait_until=$(( now + POLL_FALLBACK_WAIT_SECONDS ))
    fi
    if [ "$wait_until" -gt "$wait_deadline" ]; then
      wait_until=$wait_deadline
    fi
    if [ "$now" -ge "$wait_until" ]; then
      echo "poll: handover time reached; taking over"
      return 0
    fi
    if [ "$wait_until" != "$announced_until" ]; then
      announced_until=$wait_until
      if [ -n "$end_epoch" ] && [ "$end_epoch" -gt "$now" ]; then
        echo "poll: another poller is alive (heartbeat ${age}s old); waiting for handover until $(TZ=Asia/Tokyo date -d "@$wait_until" '+%H:%M' 2>/dev/null || echo "$wait_until") JST"
      else
        echo "poll: another poller is alive (heartbeat ${age}s old) but no lease; waiting until scheduled handover"
      fi
    fi
    sleep_for=$(( wait_until - now ))
    if [ "$sleep_for" -gt "$POLL_ALIVE_RECHECK_SECONDS" ]; then
      sleep_for=$POLL_ALIVE_RECHECK_SECONDS
    fi
    if [ $(( now + sleep_for )) -gt "$END" ]; then
      sleep_for=$(( END - now ))
    fi
    if [ "$sleep_for" -gt 0 ]; then
      sleep "$sleep_for"
    fi
  done
}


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
END_JST_ISO=$(TZ=Asia/Tokyo date -d "@$END" '+%Y-%m-%dT%H:%M:%S%:z')
echo "poll: running for ${REMAIN}s (until $(date -u -d "@$END" +%H:%M) UTC, interval ${INTERVAL}s)"

# 他のポーリングが生きていれば引き継ぎ時刻まで待つ（戻り値1なら窓が終わったので終了）。
if ! wait_for_handover; then
  exit 0
fi

# レース日（04:00 JST で切り替わる。update_race_data.py の race_day と同じ扱い）。
race_day_str() {
  python3 -c "
import datetime
now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9)))
today = now.date() - datetime.timedelta(days=1) if now.hour < 4 else now.date()
print(today.isoformat())
"
}

# プッシュ通知の対象リストが当日分でなければ作り直す（2026-12-24）。
# 出走表がそろった後の最初の tick で1回だけ走る（約15秒）。
# 対象リストは data/push_targets.json（公開データ。購読情報は含まない）。
push_targets_stale() {
  python3 -c "
import json, sys
try:
    d = json.load(open('data/push_targets.json'))
except Exception:
    print(1); sys.exit(0)
print(0 if d.get('date') == '''$(race_day_str)''' else 1)
"
}

# プッシュ通知（2026-12-24）：送信タイミングが来た対象レースを
# Vercel の /api/send-push 経由で送る。判定と POST は
# tools/send_push_notifications.py が行う（重複防止は Vercel 側の
# dedupKey）。PUSH_TRIGGER_SECRET が無ければ何もしない。
# 失敗してもポーリングは止めない（|| true）。送信先の Vercel 側が
# 未設定でも、このスクリプトは終了コード 0 で終える。
maybe_push_notify() {
  if [ -z "${PUSH_TRIGGER_SECRET:-}" ]; then
    return 0
  fi
  if [ "$(push_targets_stale)" = 1 ]; then
    echo "poll tick $TICK: computing push targets for $(race_day_str)"
    node tools/compute_push_targets.js --date "$(race_day_str)" || true
  fi
  python3 tools/send_push_notifications.py || true
  return 0
}

# レース日分の場ファイルがある場コードだけをカンマ区切りで返す。
# 日付がレース日でないファイル（前日の残り）は対象外。
todays_jcds() {
  python3 -c "
import datetime, glob, json, os
now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9)))
# レース日は 04:00 JST で切り替わる（update_race_data.py の race_day と同じ扱い）。
today = (now.date() - datetime.timedelta(days=1) if now.hour < 4 else now.date()).isoformat()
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
    echo "poll tick $TICK: no race data files for today yet; waiting for 04:00 racelist job"
    # 出走表待ちでもハートビートを更新・コミットする（2026-12-17の教訓）。
    # fetch が走らない tick でも last_poll_at を更新し、待機中であることを
    # waiting_for_racelist で示す（ウォッチドッグが「待機中」と「死亡」を
    # 区別できるようにする）。コミットは開始時1回＋1時間に1回に間引く。
    # リースも書き込む（次の毎時起動が引き継ぎ時刻を知るため）。
    stamp_waiting_heartbeat
    stamp_lease
    maybe_commit_waiting_heartbeat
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
    # リースを書き込んでからコミットする（fetch がハートビートを作り直して
    # リースを消すため。commit_race_data.sh は diag を同梱する）。
    stamp_lease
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
      stamp_lease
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
      echo "poll tick $TICK: $PUSH_FAILS consecutive push failures; failing the job so the next hourly run restarts it" >&2
      exit 1
    fi
    # 連続失敗が5回を超えたらジョブを失敗終了させる（次の毎時起動が再開する）。
    CONSEC_FAIL=$(consecutive_failures)
    if [ "${CONSEC_FAIL:-0}" -ge 5 ]; then
      echo "poll tick $TICK: $CONSEC_FAIL consecutive failures; failing the job so the next hourly run restarts it" >&2
      exit 1
    fi
    # プッシュ通知（2026-12-24）：送信タイミングが来た対象レースがあれば
    # Vercel 経由で送る。失敗してもポーリングは止めない。
    maybe_push_notify
  fi
  # 出走表の自己修復（2026-12-17の教訓）：07:00ジョブが不発でも、ポーリングが
  # 自力で出走表を取りに行く。1 tick に1場だけ取得する（tick をブロックしない）。
  # ポーリング（上の分岐）が先で、取得はそのあと。取得できたら次の tick から
  # その場をポーリングする。取得に失敗したら RACELIST_RETRY_SECONDS だけ
  # 間を空けてリトライする（2分おきに boatcast / boatrace.jp を叩き続けない）。
  # 出走表が一部ある場合、レースが差し迫っている tick ではポーリングを優先して
  # 取得しない。出走表が全く無い場合は取得を試みる（遅らせるポーリングが無い）。
  # 全場そろったことが確認できたら、この run ではもう試みない。
  # 優先順位：取得を試みて失敗したら待機（waiting_for_racelist）、
  # 取得できたら通常ポーリングへ。待機ハートビートは上の分岐が立てる。
  if [ "$RACELIST_COMPLETE" != 1 ] && [ "$RACELIST_SKIP_SELF_HEAL" != 1 ]; then
    # 出走表が全く無い場合は、レースが差し迫っていても取得を試みる
    # （ポーリングするものが無いため、取得がポーリングを遅らせることはない。
    #  boatrace.jp が午前中に復旧した場合も、ここで拾い直せる）。
    # 出走表が一部ある場合だけ、レースが差し迫っている tick では取得せず、
    # 既にある場のポーリングを優先する。
    if [ -z "$JCDS" ] || ! race_imminent; then
      NOW_EPOCH=$(date +%s)
      if [ "$RACELIST_FAILED" != 1 ] || [ $(( NOW_EPOCH - RACELIST_ATTEMPT_AT )) -ge "$RACELIST_RETRY_SECONDS" ]; then
        try_ensure_racelist || true
      fi
    fi
  fi
  # スマート・ポーリングの観測（2026-12-18）：次に作業が発生するまでの
  # 秒数をローカルファイルだけから計算してログに出す（通信なし）。
  # sleep 間隔は変えない（ハートビートの2分刻みを保ち、ウォッチドッグ
  # 第1段の10分判定を守るため）。作業が無い tick は python 側が
  # sui・展示・オッズ・結果の取得をスキップする。
  # next-due の取得に失敗してもポーリングは止めない。
  # shellcheck disable=SC2086
  NEXT_DUE_LINE=$(python3 update_race_data.py --mode next-due $DATE_ARG 2>/dev/null | head -1 || echo "NEXT_DUE_SECONDS=unknown")
  echo "poll tick $TICK: $NEXT_DUE_LINE"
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
