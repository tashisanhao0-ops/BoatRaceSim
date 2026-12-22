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
 *  T6 M1 受け入れの回帰：12/15 丸亀 9R のシムが較正後の M1 基準
 *     （1/9 的中・3R の 2-6-5 は 7番手で買い目外）を維持すること
 *     （tools/test_m1.js の M1 と同じ判定をアプリのエンジン抽出で再確認する）。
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
// M1 のレースファイルはフィクスチャ（12/15 丸亀 9R）から読む。
// data/races_today.json は日々の運用で上書きされるため、テストの土台には使わない。
const raceFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/fixtures/marugame_20261215.json'), 'utf8'));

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
// 本命信頼度（2026-12-18）：renderRace が computeConfidence を呼ぶため、
// エンジンから切り出してテスト環境にも入れる。
const confidenceFns = extractFunction(html, 'confidenceGrade') + '\n' + extractFunction(html, 'computeConfidence');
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
  uiPreamble + '\n' + gridChunk + '\n' + confidenceFns + '\n' + renderRaceFn + '\n' +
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
// 2R のシムをエンジンで回して SIMS を作る（アプリと同じ手順）。
// 【2026-12-16 更新】較正後の M1 基準では 3R はハズレ（2-6-5 は 7番手）のため、
// 的中マーク（🎯 的中！）の確認は的中している 2R（1-5-2・決まり手「逃げ」）で行う。
const engine = new Function(engineBlock +
  '; return { simulateRace, generateBets, defaultSeed, setBase: v => { VENUE_ESCAPE_BASE = v; } };')();
engine.setBase(0.56);
const race2 = JSON.parse(JSON.stringify(marugame.races.find(r => r.rno === 2)));
race2.result = { finish: [1, 5, 2, 3, 4, 6], trifecta: '1-5-2', payout: 12980, kimarite: '逃げ' };
const seed2 = engine.defaultSeed(marugame.date, 2);
const sim2 = engine.simulateRace(race2, 10000, seed2);
const bets2 = engine.generateBets(race2, sim2);
const sims = { 2: { sim: sim2, bets: bets2, seed: seed2 } };
const data2 = { date: marugame.date, venue: marugame.venue, races: [race2] };

check('T4 レース詳細に実際の決まり手が出る（決まり手：逃げ）', () => {
  app.setRace(data2, sims, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('決まり手：逃げ'), captured.raceDetail.slice(-800));
  assert.ok(captured.raceDetail.includes('🎯 的中！'), '2R は的中のはず');
});
check('T4b 決まり手が無いときは「決まり手：未取得」', () => {
  const race2b = JSON.parse(JSON.stringify(race2));
  race2b.result = { finish: [1, 5, 2, 3, 4, 6], trifecta: '1-5-2', payout: 12980, kimarite: null };
  const data2b = { date: marugame.date, venue: marugame.venue, races: [race2b] };
  app.setRace(data2b, sims, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('決まり手：未取得'), captured.raceDetail.slice(-800));
});
check('T5 予想の決まり手内訳と実際の決まり手が両方出る', () => {
  app.setRace(data2, sims, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('決まり手の内訳：逃げ'), '予想の内訳');
  assert.ok(captured.raceDetail.includes('決まり手：逃げ'), '実際の決まり手');
});

// --- T6: M1 受け入れの回帰（エンジン抽出で 12/15 9R を回す） ---
// 【2026-12-16 更新】較正後の M1 基準は 1/9 的中（R2のみ）、3R の 2-6-5 は
// 7番手で買い目外。旧基準（2/9 的中・3R 2-6-5 あり）は未較正エンジンのもの。
check('T6 M1 受け入れ維持：12/15 丸亀 9R で 1/9 的中（R2のみ）・3R の 2-6-5 は買い目外', () => {
  let hits = 0;
  for (const race of marugame.races) {
    const seed = engine.defaultSeed(marugame.date, race.rno);
    const sim = engine.simulateRace(race, 10000, seed);
    const bets = engine.generateBets(race, sim);
    if (bets.bets.some(b => b.combo === race.result.trifecta)) hits++;
    if (race.rno === 3) {
      assert.ok(!bets.bets.some(b => b.combo === '2-6-5'), '3R の買い目に 2-6-5 は無い（7番手）');
    }
  }
  assert.strictEqual(hits, 1, `hits=${hits}`);
});

// --- T7: 本命信頼度（2026-12-18） ---
check('T7 レース詳細に本命信頼度バッジと注釈が出る', () => {
  app.setRace(data2, sims, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('本命信頼度：'), '信頼度バッジ');
  assert.ok(/本命信頼度：[ABC]/.test(captured.raceDetail), 'グレードは A/B/C');
  assert.ok(captured.raceDetail.includes('本命信頼度が高いレースは配当が低い場合があります'), '配当の注釈');
  // 2026-12-22：事後の実績（A 17.0%・B 18.0%・C 11.6%）と「参考程度」の注釈。
  assert.ok(captured.raceDetail.includes('12/18以降の実績'), '事後実績の注釈');
  assert.ok(captured.raceDetail.includes('参考程度にしてください'), '参考程度の注釈');
});

// --- T8: フォーメーション表示＋トリガミ警告（2026-12-18） ---
// 2R の実シムはそのままに、買い目だけフォーメーション（8点・800円）の
// 偽物に差し替えて renderRace の表示を確認する。
function formationBets(oddsMap) {
  const combos = ['1-2-3', '1-2-4', '1-2-5', '1-2-6', '2-1-3', '2-1-4', '2-1-5', '2-1-6'];
  return { bets: combos.map(c => ({ combo: c, prob: 0.05,
      odds: (oddsMap && oddsMap[c] != null) ? oddsMap[c] : null,
      ev: (oddsMap && oddsMap[c] != null) ? 0.05 * oddsMap[c] : null, adjusted: false })),
    total: 800, evRanked: !!oddsMap, mode: 'ev',
    formation: { axis: ['1', '2'], pairSum: 0.45, ratio: 0.5 } };
}
check('T8 フォーメーションのレースはバッジ・12-12-全・800円が表示される', () => {
  const simsF = { 2: { sim: sim2, bets: formationBets(), seed: seed2 } };
  app.setRace(data2, simsF, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('フォーメーション'), 'フォーメーションバッジ');
  assert.ok(captured.raceDetail.includes('12-12-全'), '12-12-全の表記');
  assert.ok(captured.raceDetail.includes('800円'), '800円の表示');
  assert.ok(captured.raceDetail.includes('合計 800円（8点×100円）'), '合計800円');
  assert.ok(!captured.raceDetail.includes('トリガミ'), 'オッズなしでは警告なし');
});
check('T8b オッズ8.0倍未満が3点あるとトリガミ警告が出る', () => {
  const odds = { '1-2-3': 5.0, '1-2-4': 6.5, '1-2-5': 7.9, '1-2-6': 20.0,
    '2-1-3': 20.0, '2-1-4': 20.0, '2-1-5': 20.0, '2-1-6': 20.0 };
  const simsF = { 2: { sim: sim2, bets: formationBets(odds), seed: seed2 } };
  app.setRace(data2, simsF, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('トリガミ注意'), 'トリガミ警告');
  assert.ok(captured.raceDetail.includes('オッズ8.0倍未満が3点'), '3点と数える');
});
check('T8c オッズが全て8.0倍以上ならトリガミ警告は出ない', () => {
  const odds = {};
  ['1-2-3', '1-2-4', '1-2-5', '1-2-6', '2-1-3', '2-1-4', '2-1-5', '2-1-6']
    .forEach(c => { odds[c] = 12.0; });
  const simsF = { 2: { sim: sim2, bets: formationBets(odds), seed: seed2 } };
  app.setRace(data2, simsF, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('フォーメーション'), 'フォーメーション表示は残る');
  assert.ok(!captured.raceDetail.includes('トリガミ'), '警告は出ない');
});

// --- T9: 連対率の注記（2026-12-23・表示のみ） ---
// 条件は「1着率 < 15% かつ 2連対率 > 90%」。桐生1Rの6号艇（1着率5.7%／
// 2連対率99.6%）が典型。シムは触らず、該当する艇の率の下にだけ注記を出す。
check('T9a 条件を満たす艇（1着率5.7%・2連対率99.6%）にだけ注記が出る', () => {
  const sim9 = JSON.parse(JSON.stringify(sim2));
  sim9.probs[6] = { win: 0.057, quinella: 0.996, trio: 0.997 };
  const sims9 = { 2: { sim: sim9, bets: bets2, seed: seed2 } };
  app.setRace(data2, sims9, 2);
  app.renderRace();
  const note = '勝てない試行でほぼ2着になります';
  assert.ok(captured.raceDetail.includes(note), '注記が出る');
  assert.strictEqual(captured.raceDetail.split(note).length - 1, 1, '注記は該当する艇だけに1回');
  assert.ok(captured.raceDetail.includes('2・3着はスコア順で決まるため'), '注記の文言');
});
check('T9b 条件を満たす艇が無いときは注記は出ない', () => {
  app.setRace(data2, sims, 2);
  app.renderRace();
  assert.ok(!captured.raceDetail.includes('勝てない試行でほぼ2着になります'), '注記なし');
});

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
