#!/usr/bin/env node
/**
 * tools/compute_push_targets.js — プッシュ通知の対象レース一覧を作る
 * （2026-12-24・Web Push）。
 *
 * 04:00 の出走表がそろった後の最初のポーリング tick で回し、
 * data/push_targets.json（公開データ。購読情報は含まない）を書く。
 * 対象はユーザー決定の2条件のどちらか：
 *  A) 確率順の1番目の買い目（トップの3連単）の確率が 40% 以上。
 *  B) 舟券相談の「今日の注目レース」（selectFeaturedRaces：自信＋荒れ、
 *     最大4レース/日）。
 * シムは index.html のエンジンをそのまま使い、シード・試行回数
 * （defaultSeed・10,000回）はアプリ・record_learning.js と一致させる。
 * featured の選出も index.html の selectFeaturedRaces をそのまま
 * 抽出して使う（再実装しない。ドリフト防止）。
 *
 * 注意（仕様上の制約。OPERATIONS.md §10 も参照）：
 *  - 04:00 時点では展示・オッズがまだ無いため、トップ買い目・注目
 *    レースは展示なし・オッズなしのシムで決まる。荒れの「高EVの穴」
 *    （maxEvHole）はオッズが無いため null になり、疑いベースの荒れ
 *    （1号艇の1着率<50% かつ 上位3点の確率合計<35%）だけが拾える。
 *    展示が入ってアプリの買い目が変わっても、通知の対象は変わらない。
 *    通知文には「展示前の予想です」と入れる。
 *  - 出走表が後から追加された場（自己修復で遅れて入った場）は、
 *    その日の対象リストに入らない（翌日から入る）。04:00 の出走表
 *    ジョブが正常なら全場そろっている。
 *
 * 使い方:
 *   node tools/compute_push_targets.js [--date YYYY-MM-DD]
 *     [--data-dir data] [--venues data/venues.json] [--index index.html]
 *     [--out data/push_targets.json] [--dry-run]
 *   --date を省略すると当日（JST・04:00 ロールオーバー）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { venueEscapeBase } = require('./record_learning.js');

const N_TRIALS = 10000;
const TOP_PROB_THRESHOLD = 0.40; // 1番目の買い目の確率40%以上
const MIN_VENUE_RACES = 100;
const FALLBACK_ESCAPE_BASE = 0.56;

function parseArgs(argv) {
  const args = { date: null, dataDir: 'data', venues: 'data/venues.json',
    index: 'index.html', out: 'data/push_targets.json', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') args.date = argv[++i];
    else if (a === '--data-dir') args.dataDir = argv[++i];
    else if (a === '--venues') args.venues = argv[++i];
    else if (a === '--index') args.index = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else { console.error(`unknown arg: ${a}`); process.exit(2); }
  }
  return args;
}

// レース日（04:00 JST で切り替わる。update_race_data.py の race_day と同じ扱い）。
function raceDayJst(now) {
  const d = now || new Date(Date.now() + 9 * 60 * 60 * 1000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  const date = new Date(Date.UTC(y, m, d.getUTCHours() < 4 ? day - 1 : day));
  return date.toISOString().slice(0, 10);
}

function round4(x) { return Math.round(x * 10000) / 10000; }

// index.html からシムエンジン（SIM_ENGINE_START〜END）をそのまま読み込む。
function loadEngine(indexPath) {
  const html = fs.readFileSync(indexPath, 'utf8');
  const m = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//);
  if (!m) throw new Error(`sim engine block not found in ${indexPath}`);
  const factory = new Function(m[1] +
    '; return { simulateRace, generateBets, defaultSeed, computeConfidence,' +
    ' formationMetrics,' +
    ' setBase: function (v) { VENUE_ESCAPE_BASE = v; } };');
  return { engine: factory(), html: html };
}

// index.html から selectFeaturedRaces をそのまま抽出する（再実装しない）。
// test_chat.js の extractFunction と同じ中括弧数え上げ。
function loadFeaturedSelector(html) {
  const start = html.indexOf('function selectFeaturedRaces(candidates)');
  if (start < 0) throw new Error('selectFeaturedRaces not found in index.html');
  let i = html.indexOf('{', start);
  let depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') { depth--; if (depth === 0) return new Function('return ' + html.slice(start, i + 1))(); }
  }
  throw new Error('unbalanced braces: selectFeaturedRaces');
}

// 穴EV（確率10%未満でオッズのある組み合わせのうち期待値が最大のもの）。
// オッズが無ければ null（04:00 時点では常に null）。
function maxEvHoleOf(sim, race) {
  const odds = (race.odds && race.odds.trifecta) || null;
  if (!odds) return { maxEvHole: null, holeCombo: null, holeProb: null, holeOdds: null };
  let best = null;
  for (const combo of Object.keys(sim.trifecta || {})) {
    const p = sim.trifecta[combo];
    const o = odds[combo];
    if (p == null || o == null || p >= 0.10) continue;
    const ev = p * o;
    if (!best || ev > best.ev) best = { ev: ev, combo: combo, prob: p, odds: o };
  }
  if (!best) return { maxEvHole: null, holeCombo: null, holeProb: null, holeOdds: null };
  return { maxEvHole: round4(best.ev), holeCombo: best.combo,
    holeProb: round4(best.prob), holeOdds: round4(best.odds) };
}

function buildCandidate(engine, race, venue, dateStr) {
  const seed = engine.defaultSeed(dateStr, race.rno);
  const sim = engine.simulateRace(race, N_TRIALS, seed);
  const bets = engine.generateBets(race, sim, 'prob');
  const conf = engine.computeConfidence(sim);
  const hole = maxEvHoleOf(sim, race);
  const top = (bets.bets && bets.bets[0]) || null;
  return {
    jcd: venue.jcd, venue: venue.name, rno: race.rno, deadline: race.deadline || '',
    top3sum: round4(conf.top3sum), boat1win: round4(conf.boat1win), grade: conf.grade,
    maxEvHole: hole.maxEvHole, holeCombo: hole.holeCombo,
    holeProb: hole.holeProb, holeOdds: hole.holeOdds,
    result: race.result || null,
    topCombo: top ? top.combo : null, topProb: top ? round4(top.prob) : null,
  };
}

// 対象の選出（純粋関数。テスト用に export する）。
// candidates は buildCandidate の一覧。featured は selectFeaturedRaces の戻り値。
function selectTargets(candidates, featured) {
  const confKeys = {};
  (featured.confident || []).forEach(c => { confKeys[c.jcd + '|' + c.rno] = 'confident'; });
  (featured.rough || []).forEach(c => {
    if (!confKeys[c.jcd + '|' + c.rno]) confKeys[c.jcd + '|' + c.rno] = 'rough';
  });
  const targets = [];
  for (const c of candidates) {
    const reasons = [];
    if (c.topProb != null && c.topProb >= TOP_PROB_THRESHOLD) reasons.push('top40');
    const ft = confKeys[c.jcd + '|' + c.rno] || null;
    if (ft === 'confident') reasons.push('featured-confident');
    else if (ft === 'rough') reasons.push('featured-rough');
    if (!reasons.length) continue;
    targets.push({
      jcd: c.jcd, venue: c.venue, rno: c.rno, deadline: c.deadline,
      topCombo: c.topCombo, topProb: c.topProb,
      boat1win: c.boat1win, top3sum: c.top3sum,
      reasons: reasons, featuredType: ft,
    });
  }
  targets.sort((a, b) => (a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : 0)
    || (a.jcd < b.jcd ? -1 : 1) || (a.rno - b.rno));
  return targets;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dateStr = args.date || raceDayJst();
  const root = process.cwd();
  const { engine, html } = loadEngine(path.resolve(root, args.index));
  const selectFeaturedRaces = loadFeaturedSelector(html);
  let venues = [];
  try {
    const vj = JSON.parse(fs.readFileSync(path.resolve(root, args.venues), 'utf8'));
    venues = vj.venues || [];
  } catch (e) {
    console.warn(`venues.json が読めないため逃げ率基準は全場 0.56: ${e.message}`);
  }
  const dataDir = path.resolve(root, args.dataDir);
  const files = fs.readdirSync(dataDir)
    .filter(f => /^races_today_\d{2}\.json$/.test(f))
    .sort();
  const candidates = [];
  let venuesSeen = 0;
  for (const file of files) {
    const venueData = JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8'));
    if (venueData.date !== dateStr) continue;
    const venue = venueData.venue || {};
    const jcd = venue.jcd || file.match(/races_today_(\d{2})\.json/)[1];
    const baseInfo = venueEscapeBase(jcd, venues);
    engine.setBase(baseInfo.base);
    venuesSeen++;
    for (const race of venueData.races || []) {
      candidates.push(buildCandidate(engine, race,
        { jcd: jcd, name: venue.name || jcd }, dateStr));
    }
  }
  const featured = selectFeaturedRaces(candidates);
  const targets = selectTargets(candidates, featured);
  const out = {
    version: 1,
    date: dateStr,
    generated_at: new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString(),
    note: '展示・オッズなし（04:00 時点）のシムで選出。通知文には「展示前の予想です」と入れる。',
    counts: { candidates: candidates.length,
      top40: targets.filter(t => t.reasons.includes('top40')).length,
      featuredConfident: (featured.confident || []).length,
      featuredRough: (featured.rough || []).length,
      targets: targets.length },
    targets: targets,
  };
  if (!args.dryRun) {
    const outPath = path.resolve(root, args.out);
    const tmp = outPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n');
    fs.renameSync(tmp, outPath);
  }
  console.log(`date=${dateStr} venues=${venuesSeen} candidates=${candidates.length} ` +
    `targets=${targets.length} top40=${out.counts.top40} ` +
    `featured_confident=${out.counts.featuredConfident} featured_rough=${out.counts.featuredRough}`);
  console.log(`targets=${JSON.stringify(targets.map(t => t.venue + ' ' + t.rno + 'R ' + t.topCombo + ' ' + (t.topProb * 100).toFixed(1) + '% [' + t.reasons.join(',') + ']'))}`);
  if (args.dryRun) console.log('(dry-run: 書き込んでいない)');
  return 0;
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (e) {
    console.error(e.stack || e.message);
    process.exit(1);
  }
}

module.exports = { selectTargets, buildCandidate, maxEvHoleOf, loadFeaturedSelector,
  TOP_PROB_THRESHOLD, raceDayJst };
