#!/usr/bin/env node
/**
 * tools/test_app_learning.js — 場別的中率表示と決まり手表示のテスト。
 *
 * 使い方: node tools/test_app_learning.js
 *   repo ルート（~/workspace/boat-sim）から実行すること。
 *
 * 検証すること（モバイル 360〜400px 相当のレイアウト崩れは、
 * 文字数とブロック構造で担保する。重なり・見切れは CSS が
 * ブロック要素で折り返すため起きない）:
 *  T1 グリッドのセルに場別的中率が出る（丸亀 🎯22% (n=9)）。
 *  T2 学習データの無い場のセルには的中率の行が出ない。
 *  T3 場を開いた先の成績ブロックに的中率・回収率・負け方ブレイクダウンが出る。
 *  T4 レース詳細の結果セクションに実際の決まり手が出る
 *     （「決まり手：抜き」）。決まり手が無いときは「決まり手：未取得」。
 *  T5 予想の決まり手内訳（「決まり手の内訳：逃げ …」）と実際の決まり手が
 *     両方出て、予想と実際を比べられること。
 *  T6 M1 受け入れの回帰：エンジンは触っていないため、12/15 丸亀 9R の
 *     シムが 2/9 的中・3R の 2-6-5 を維持すること（tools/test_record_learning.js
 *     の T1 と同じ判定をアプリのエンジン抽出で再確認する）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const learning = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/boat_learning.json'), 'utf8'));
// M1 の summary にはまだ by_venue が無い（recorder が付けるもの）ため、
// recorder の再計算結果と同じ値をテスト用に注入する。
learning.summary.by_venue = {
  '15': { venue: '丸亀', races: 9, hits: 2, hit_rate: 0.2222, total_cost: 5400,
    total_payout: 29990, recovery_rate: 5.5537,
    loss_types: { '軸は絡んだが勝てず': 4, '的中': 2, '勝ち馬が予想外': 1, '軸が飛んだ': 2 } },
};
const raceFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/races_today.json'), 'utf8'));

// --- index.html から必要な関数だけを抽出して node で動かす ---
function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  if (s < 0) throw new Error(`not found: ${startMarker}`);
  const e = endMarker ? src.indexOf(endMarker, s) : src.length;
  if (e < 0) throw new Error(`not found: ${endMarker}`);
  return src.slice(s, e);
}
// 関数1つをブレース対応で切り出す。
function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function not found: ${name}`);
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unbalanced braces: ${name}`);
}

const engineBlock = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//)[1];
const gridChunk = sliceBetween(html, 'function toMinutes(', 'function renderVenueGrid(');
const renderRaceFn = extractFunction(html, 'renderRace');
const uiPreamble = `
const WAKU_COLOR = { 1: 'w1', 2: 'w2', 3: 'w3', 4: 'w4', 5: 'w5', 6: 'w6' };
const NIGHTER_JCDS = { '01': 1, '07': 1, '12': 1, '15': 1, '19': 1, '20': 1, '24': 1 };
const MORNING_JCDS = { '10': 1, '14': 1, '18': 1, '21': 1 };
const RED_MINUTES = 5;
let DATA = null;
let SIMS = {};
let currentRno = 1;
var VENUE_ESCAPE_BASE = 0.56;
function pct(x) { return (x * 100).toFixed(1) + '%'; }
function fmtTime(t) { return (t == null) ? '—' : t.toFixed(2); }
function fmtSt(s, f) { if (s == null) return '—'; return (f ? 'F.' : '') + s.toFixed(2).replace(/^0\\./, '.'); }
`;
const factory = new Function('LEARNING', 'document',
  uiPreamble + '\n' + gridChunk + '\n' + renderRaceFn + '\n' +
  'return { venueCellHtml, venueStatsLine, venueStatsHtml, renderRace,' +
  ' setRace: function (d, sims, rno) { DATA = d; SIMS = sims; currentRno = rno; } };');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

// --- T1/T2/T3: グリッドと場別成績 ---
const captured = { raceDetail: '' };
const fakeDocument = { getElementById: (id) => {
  if (id === 'raceDetail') return { set innerHTML(v) { captured.raceDetail = v; }, get innerHTML() { return captured.raceDetail; } };
  return { textContent: '', innerHTML: '', addEventListener() {},
    classList: { add() {}, remove() {}, contains() { return false; } },
    querySelectorAll() { return []; } };
} };
const app = factory(learning, fakeDocument);
const marugame = raceFile; // 12/15 丸亀 9R
const nowMin = 14 * 60; // 14:00（1R 15:21 の前）

check('T1 グリッドのセルに場別的中率が出る（丸亀 🎯22% (n=9)）', () => {
  const cell = app.venueCellHtml({ jcd: '15', name: '丸亀' }, marugame, nowMin, false);
  assert.ok(cell.includes('🎯22% (n=9)'), cell);
  assert.ok(cell.includes('venue-stats'), cell);
});
check('T2 学習データの無い場のセルには的中率の行が出ない', () => {
  const cell = app.venueCellHtml({ jcd: '03', name: '江戸川' }, marugame, nowMin, false);
  assert.ok(!cell.includes('venue-stats'), cell);
  assert.ok(!cell.includes('🎯'), cell);
});
check('T3 場の成績ブロックに的中率・回収率・負け方ブレイクダウンが出る', () => {
  const block = app.venueStatsHtml('15');
  assert.ok(block.includes('的中率 22%（2/9）'), block);
  assert.ok(block.includes('回収率 555%'), block);
  assert.ok(block.includes('負け方：'), block);
  assert.ok(block.includes('軸は絡んだが勝てず 4'), block);
  assert.ok(block.includes('的中 2'), block);
  assert.ok(block.includes('勝ち馬が予想外 1'), block);
  assert.ok(block.includes('軸が飛んだ 2'), block);
});
check('T3b 学習データの無い場の成績ブロックは空', () => {
  assert.strictEqual(app.venueStatsHtml('03'), '');
});

// --- T4/T5: レース詳細の決まり手 ---
// 3R のシムをエンジンで回して SIMS を作る（アプリと同じ手順）。
const engine = new Function(engineBlock +
  '; return { simulateRace, generateBets, defaultSeed, setBase: v => { VENUE_ESCAPE_BASE = v; } };')();
engine.setBase(0.56);
const race3 = JSON.parse(JSON.stringify(marugame.races.find(r => r.rno === 3)));
race3.result = { finish: [2, 6, 5, 1, 3, 4], trifecta: '2-6-5', payout: 17010, kimarite: '抜き' };
const seed3 = engine.defaultSeed(marugame.date, 3);
const sim3 = engine.simulateRace(race3, 10000, seed3);
const bets3 = engine.generateBets(race3, sim3);
const sims = { 3: { sim: sim3, bets: bets3, seed: seed3 } };
const data3 = { date: marugame.date, venue: marugame.venue, races: [race3] };

check('T4 レース詳細に実際の決まり手が出る（決まり手：抜き）', () => {
  app.setRace(data3, sims, 3);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('決まり手：抜き'), captured.raceDetail.slice(-800));
  assert.ok(captured.raceDetail.includes('🎯 的中！'), '3R は的中のはず');
});
check('T4b 決まり手が無いときは「決まり手：未取得」', () => {
  const race3b = JSON.parse(JSON.stringify(race3));
  race3b.result = { finish: [2, 6, 5, 1, 3, 4], trifecta: '2-6-5', payout: 17010, kimarite: null };
  const data3b = { date: marugame.date, venue: marugame.venue, races: [race3b] };
  app.setRace(data3b, sims, 3);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('決まり手：未取得'), captured.raceDetail.slice(-800));
});
check('T5 予想の決まり手内訳と実際の決まり手が両方出る', () => {
  app.setRace(data3, sims, 3);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('決まり手の内訳：逃げ'), '予想の内訳');
  assert.ok(captured.raceDetail.includes('決まり手：抜き'), '実際の決まり手');
});

// --- T6: M1 受け入れの回帰（エンジン抽出で 12/15 9R を回す） ---
check('T6 M1 受け入れ維持：12/15 丸亀 9R で 2/9 的中・3R の 2-6-5 あり', () => {
  let hits = 0;
  for (const race of marugame.races) {
    const seed = engine.defaultSeed(marugame.date, race.rno);
    const sim = engine.simulateRace(race, 10000, seed);
    const bets = engine.generateBets(race, sim);
    if (bets.bets.some(b => b.combo === race.result.trifecta)) hits++;
    if (race.rno === 3) {
      assert.ok(bets.bets.some(b => b.combo === '2-6-5'), '3R の買い目に 2-6-5');
    }
  }
  assert.strictEqual(hits, 2, `hits=${hits}`);
});

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
