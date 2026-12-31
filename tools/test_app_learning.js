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
 *  T7 本命信頼度（2026-12-18）：バッジと注釈の表示。
 *  T8 フォーメーション表示＋トリガミ警告（2026-12-18）。
 *  T9 連対率の注記（2026-12-23・表示のみ）：「1着率 < 15% かつ
 *     2連対率 > 90%」の艇にだけ注記が出ること。該当しないときは出ない。
 *  T10 △マーク（2026-12-23・表示だけ）：確率×オッズが100未満の
 *     買い目にだけ △ が付き、凡例が出ること。オッズが無ければ △ なし。
 *     フォーメーションの買い目行にも同じルールが適用されること。
 *  T11 本日の成績（2026-12-23）：場ごとの集計（確定レース数・的中数・
 *     的中率・コスト・払戻・回収率）、フォーメーション800円、未確定レースの
 *     除外、未集計の扱い（集計中）、合計行、「確定」フラグ、表示HTML。
 *  T12 出目確率（2026-12-24・表示だけ）：結果ボックスに結果の3連単の
 *     シム確率（出目確率 X.X%）が出ること。的中・ハズレどちらも表示。
 *     sim が無いときは表示しない（resultProb が null）。確率0の出目は
 *     「0.0%」と表示されること。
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
// △判定（2026-12-23）：renderRace が買い目行で isUnderEv100 を呼ぶため、
// テスト環境にも入れる（オッズありの買い目があると ReferenceError になる）。
const underEvFn = extractFunction(html, 'isUnderEv100');
// 出目確率（2026-12-24）：renderRace が結果ボックスで resultProb を呼ぶため、
// テスト環境にも入れる。
const resultProbFn = extractFunction(html, 'resultProb');
// 厳選の見立て（2026-12-25）：renderRace が mochiExplanation を呼ぶため、
// テスト環境にも切り出す（isUnderEv100・resultProb と同じ方法）。
const chatBlock = html.match(/\/\*__MOCHI_CHAT_START__\*\/([\s\S]*?)\/\*__MOCHI_CHAT_END__\*\//);
if (!chatBlock) throw new Error('mochi chat block not found');
const mochiFns = (chatBlock[1].match(/const MOCHI_SCENARIO_LABEL = \{[\s\S]*?\};/)[0]) + '\n' +
  ['mochiPct', 'mochiCourseOf', 'mochiFmtSt', 'mochiFmtTime',
   'cutBoatInfoFor', 'cutBoatInfo', 'mochiExplanation']
  .map(n => extractFunction(chatBlock[1], n)).join('\n');
// 本日の成績（2026-12-23）：純粋関数を切り出してテストする。
const dailyFns = extractFunction(html, 'isCancelledRace') + '\n' + extractFunction(html, 'computeDailyResults') + '\n' + extractFunction(html, 'dailyResultsHtml');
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
  uiPreamble + '\n' + gridChunk + '\n' + confidenceFns + '\n' + underEvFn + '\n' + dailyFns + '\n' + resultProbFn + '\n' + mochiFns + '\n' + renderRaceFn + '\n' +
  'return { venueCellHtml, venueStatsLine, venueStatsHtml, renderRace,' +
  ' computeDailyResults, dailyResultsHtml, isUnderEv100, resultProb,' +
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

// 2026-12-31の2・3着条件付き補正の試験導入により、2R 1-5-2は買い目外
// （39番手 0.78%）となりハズレ。決まり手の表示自体は変わらない。
check('T4 レース詳細に実際の決まり手が出る（決まり手：逃げ）', () => {
  app.setRace(data2, sims, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('決まり手：逃げ'), captured.raceDetail.slice(-800));
  assert.ok(captured.raceDetail.includes('ハズレ'), '2R はハズレのはず');
  assert.ok(!captured.raceDetail.includes('🎯 的中！'), '的中マークは出ない');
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
// 【2026-12-31 更新】2・3着の条件付き補正の試験導入により、M1は1/9→0/9に基準を更新。
// R2の1-5-2は2着6コース＝実測4%のパターンで、補正が意図通り確率を下げたため。
// 3R の 2-6-5 は 10番手で買い目外。旧基準（1/9 的中・3R 2-6-5 は 8番手）は
// 補正導入前のエンジンのもの。
check('T6 M1 受け入れ維持：12/15 丸亀 9R で 0/9 的中・3R の 2-6-5 は買い目外', () => {
  let hits = 0;
  for (const race of marugame.races) {
    const seed = engine.defaultSeed(marugame.date, race.rno);
    const sim = engine.simulateRace(race, 10000, seed);
    const bets = engine.generateBets(race, sim);
    if (bets.bets.some(b => b.combo === race.result.trifecta)) hits++;
    if (race.rno === 3) {
      assert.ok(!bets.bets.some(b => b.combo === '2-6-5'), '3R の買い目に 2-6-5 は無い（10番手）');
    }
  }
  assert.strictEqual(hits, 0, `hits=${hits}`);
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

// --- T10: △マーク（2026-12-23・表示だけ） ---
// 表示値の確率×オッズ：30.0×10.6=318（なし）、17.1×5.0=85.5（△）、
// 10.0×10.0=100（なし）、9.9×10.0=99（△）、5.0×20.0=100（なし）、4.0×30.0=120（なし）。
// → △は買い目行に2つ＋凡例に1つ＝「△」の文字は3つ。
function deltaBets() {
  return { bets: [
    { combo: '1-2-3', prob: 0.30, odds: 10.6, ev: 3.18, adjusted: false },
    { combo: '1-2-4', prob: 0.171, odds: 5.0, ev: 0.855, adjusted: false },
    { combo: '1-2-5', prob: 0.10, odds: 10.0, ev: 1.0, adjusted: false },
    { combo: '1-2-6', prob: 0.099, odds: 10.0, ev: 0.99, adjusted: false },
    { combo: '2-1-3', prob: 0.05, odds: 20.0, ev: 1.0, adjusted: false },
    { combo: '2-1-4', prob: 0.04, odds: 30.0, ev: 1.2, adjusted: false },
  ], total: 600, evRanked: false, mode: 'prob', formation: null };
}
function countTriangle(s) { return (s.match(/△/g) || []).length; }
check('T10a 確率×オッズ100未満の買い目にだけ△が付く（2点）＋凡例', () => {
  const simsD = { 2: { sim: sim2, bets: deltaBets(), seed: seed2 } };
  app.setRace(data2, simsD, 2);
  app.renderRace();
  assert.strictEqual(countTriangle(captured.raceDetail), 3, '△行2つ＋凡例1つのはず');
  assert.ok(captured.raceDetail.includes('△：確率×オッズが100未満の買い目（期待値100%未満）'), '凡例');
  // △が付くのは 1-2-4 と 1-2-6 の行だけ（EV の直後に出る）。
  // 0.171×5.0=0.855 は浮動小数点で toFixed(2) → '0.85' と表示される。
  assert.ok(/1-2-4[\s\S]{0,400}EV 0\.85[\s\S]{0,160}△/.test(captured.raceDetail), '1-2-4 の行に△');
  assert.ok(/1-2-6[\s\S]{0,400}EV 0\.99[\s\S]{0,160}△/.test(captured.raceDetail), '1-2-6 の行に△');
  assert.ok(!/1-2-5[\s\S]{0,400}EV 1\.00[\s\S]{0,160}△/.test(captured.raceDetail), 'ちょうど100の 1-2-5 には△なし');
});
check('T10b オッズが無ければ△も凡例も出ない', () => {
  app.setRace(data2, sims, 2);
  app.renderRace();
  assert.strictEqual(countTriangle(captured.raceDetail), 0, '△なし');
  assert.ok(!captured.raceDetail.includes('確率×オッズが100未満'), '凡例なし');
});
check('T10c フォーメーションの買い目行にも同じルール（全8点が△）', () => {
  const odds = {};
  ['1-2-3', '1-2-4', '1-2-5', '1-2-6', '2-1-3', '2-1-4', '2-1-5', '2-1-6']
    .forEach(c => { odds[c] = 5.0; });
  const simsF = { 2: { sim: sim2, bets: formationBets(odds), seed: seed2 } };
  app.setRace(data2, simsF, 2);
  app.renderRace();
  // 確率 5.0% × オッズ 5.0 = 25 < 100 のため 8行すべてに△＋凡例＝9つ。
  assert.strictEqual(countTriangle(captured.raceDetail), 9, '△行8つ＋凡例1つのはず');
});

// --- T11: 本日の成績（2026-12-23） ---
function dailyVenue(jcd, name, finishedResults) {
  const races = [];
  for (let rno = 1; rno <= 12; rno++) {
    const f = finishedResults.find(x => x.rno === rno);
    races.push(f
      ? { rno: rno, result: { finish: [1, 2, 3, 4, 5, 6], trifecta: f.trifecta, payout: f.payout, kimarite: '逃げ' } }
      : { rno: rno, result: null });
  }
  return { jcd: jcd, name: name, races: races };
}
function dailyBets(jcd, entries) {
  // entries: [{rno, combos:[...], total}] — combos に結果の3連単が
  // 含まれれば的中。total は通常600、フォーメーションは800。
  const m = {};
  entries.forEach(e => {
    m[jcd + '|' + e.rno] = {
      bets: e.combos.map(c => ({ combo: c, prob: 0.05, odds: null, ev: null, adjusted: false })),
      total: e.total || 600, evRanked: false, mode: 'prob',
      formation: (e.total === 800) ? { axis: ['1', '2'], pairSum: 0.5, ratio: 0.5 } : null };
  });
  return m;
}
check('T11-1 場ごとの集計：確定レース数・的中数・コスト・払戻', () => {
  const venues = [
    dailyVenue('18', '徳山', [
      { rno: 1, trifecta: '1-2-3', payout: 1500 }, { rno: 2, trifecta: '1-2-4', payout: 2000 },
      { rno: 3, trifecta: '1-2-5', payout: 36290 }, { rno: 4, trifecta: '1-2-6', payout: 3000 },
      { rno: 5, trifecta: '2-1-3', payout: 4000 }, { rno: 6, trifecta: '2-1-4', payout: 5000 },
      { rno: 7, trifecta: '2-1-5', payout: 6000 }]),
    dailyVenue('15', '丸亀', Array.from({ length: 12 }, (_, i) => (
      { rno: i + 1, trifecta: '1-2-3', payout: 1000 }))),
  ];
  const betsByKey = Object.assign({},
    dailyBets('18', [
      { rno: 1, combos: ['1-2-3', '1-2-4'] }, { rno: 2, combos: ['1-2-4', '1-2-5'] },
      { rno: 3, combos: ['1-2-5', '1-2-6'] }, { rno: 4, combos: ['1-2-3', '1-2-4'] },
      { rno: 5, combos: ['1-2-3', '1-2-4', '1-2-5', '1-2-6', '2-1-3', '2-1-4', '2-1-5', '2-1-6'], total: 800 },
      { rno: 6, combos: ['1-2-3', '1-2-4'] }, { rno: 7, combos: ['1-2-3', '1-2-4'] },
    ]),
    dailyBets('15', Array.from({ length: 12 }, (_, i) => (
      { rno: i + 1, combos: (i % 3 === 0) ? ['1-2-3'] : ['1-2-4'] }))));
  const d = app.computeDailyResults(venues, betsByKey);
  const tokuyama = d.rows[0];
  assert.strictEqual(tokuyama.finished, 7, '徳山は7レース確定');
  assert.strictEqual(tokuyama.total, 12);
  // R1・R2・R3・R5が的中（R5のフォーメーション8点には 2-1-3 が含まれる）。
  assert.strictEqual(tokuyama.hits, 4);
  assert.strictEqual(tokuyama.cost, 4400, '6点×6レース600円＋フォーメーション800円');
  assert.strictEqual(tokuyama.payout, 43790, '1500＋2000＋36290＋4000');
  assert.strictEqual(tokuyama.done, false, '12レース終わっていないので確定ではない');
  assert.strictEqual(tokuyama.collecting, false);
  const marugame = d.rows[1];
  assert.strictEqual(marugame.finished, 12);
  assert.strictEqual(marugame.hits, 4, 'R1・R4・R7・R10が的中');
  assert.strictEqual(marugame.cost, 7200);
  assert.strictEqual(marugame.done, true, '12レース全部終わり集計済み＝確定');
  assert.strictEqual(d.total.finished, 19);
  assert.strictEqual(d.total.hits, 8);
  assert.strictEqual(d.total.cost, 11600);
  assert.strictEqual(d.total.payout, 47790);
  assert.strictEqual(d.done, false, '徳山が未確定のため全体も未確定');
});
check('T11-2 未確定レースは集計に入らない', () => {
  const venues = [dailyVenue('18', '徳山', [{ rno: 1, trifecta: '1-2-3', payout: 1500 }])];
  const d = app.computeDailyResults(venues, dailyBets('18', [{ rno: 1, combos: ['1-2-3'] }]));
  assert.strictEqual(d.rows[0].finished, 1);
  assert.strictEqual(d.rows[0].total, 12);
  assert.strictEqual(d.total.cost, 600);
});
check('T11-3 確定レースが1つも無い場は0件・未確定', () => {
  const venues = [dailyVenue('18', '徳山', [])];
  const d = app.computeDailyResults(venues, {});
  assert.strictEqual(d.rows[0].finished, 0);
  assert.strictEqual(d.rows[0].hits, 0);
  assert.strictEqual(d.rows[0].cost, 0);
  assert.strictEqual(d.rows[0].done, false);
  assert.strictEqual(d.total.finished, 0);
});
check('T11-4 確定済みだが未集計のレースは「集計中」になる', () => {
  const venues = [dailyVenue('18', '徳山', [
    { rno: 1, trifecta: '1-2-3', payout: 1500 },
    { rno: 2, trifecta: '1-2-4', payout: 2000 }])];
  // R1だけ集計済み、R2は未集計（betsByKey に無い）。
  const d = app.computeDailyResults(venues, dailyBets('18', [{ rno: 1, combos: ['1-2-3'] }]));
  assert.strictEqual(d.rows[0].finished, 2);
  assert.strictEqual(d.rows[0].computed, 1);
  assert.strictEqual(d.rows[0].collecting, true);
  assert.strictEqual(d.rows[0].cost, 600, '未集計のレースはコストに入れない');
  assert.strictEqual(d.collecting, true);
});
check('T11-5 表示HTML：場名・進捗・確定・全場合計・モードが出る', () => {
  const venues = [
    dailyVenue('18', '徳山', [{ rno: 1, trifecta: '1-2-3', payout: 1500 }]),
    dailyVenue('15', '丸亀', Array.from({ length: 12 }, (_, i) => (
      { rno: i + 1, trifecta: '1-2-3', payout: 1000 }))),
  ];
  const betsByKey = Object.assign({},
    dailyBets('18', [{ rno: 1, combos: ['1-2-3'] }]),
    dailyBets('15', Array.from({ length: 12 }, (_, i) => (
      { rno: i + 1, combos: ['1-2-3'] }))));
  const d = app.computeDailyResults(venues, betsByKey);
  const h = app.dailyResultsHtml(d, '確率順');
  assert.ok(h.includes('本日の成績（確率順）'), '見出しにモード');
  assert.ok(h.includes('徳山'), h);
  assert.ok(h.includes('1/12 終了'), '進行中の場は進捗表示');
  assert.ok(h.includes('確定'), '終わった場は確定');
  assert.ok(h.includes('全場合計'), '合計行');
  assert.ok(h.includes('的中 13/13'), '合計の的中数');
  assert.ok(h.includes('買っていた場合'), '買っていた場合の注釈');
  const hEv = app.dailyResultsHtml(d, 'EV順');
  assert.ok(hEv.includes('本日の成績（EV順）'), 'EV順の見出し');
});
check('T11-6 実際の generateBets（フォーメーション8点800円）が集計に入る', () => {  // test_formation.js と同じ合成シム（軸1・2、pairSum 0.50）で
  // フォーメーションを発動させ、集計のコストが800円になることを確認する。
  const trifecta = {};
  const others = ['3', '4', '5', '6'];
  others.forEach(x => { trifecta['1-2-' + x] = 0.30 / 4; trifecta['2-1-' + x] = 0.20 / 4; });
  const restKeys = [];
  for (const a of ['1', '2', '3', '4', '5', '6'])
    for (const b of ['1', '2', '3', '4', '5', '6']) {
      if (b === a) continue;
      for (const c of ['1', '2', '3', '4', '5', '6']) {
        if (c === a || c === b) continue;
        const k = a + '-' + b + '-' + c;
        if (!trifecta[k]) restKeys.push(k);
      }
    }
  restKeys.forEach(k => { trifecta[k] = 0.5 / restKeys.length; });
  const probs = {};
  ['1', '2', '3', '4', '5', '6'].forEach(w => {
    probs[w] = { win: 0.1, quinella: (w === '1' ? 0.7 : (w === '2' ? 0.6 : 0.3)), trio: 0.5 };
  });
  const scores = {};
  ['1', '2', '3', '4', '5', '6'].forEach(w => { scores[w] = { total: 90 }; });
  const sim = { trifecta: trifecta, probs: probs, escapeRate: 0.5,
    scenario: { escape: 0.5, course2: 0.1, course3: 0.1, course4: 0.1, course5: 0.1, course6: 0.1 },
    scores: scores, n: 10000 };
  const race = { rno: 1, deadline: '15:21', grade: '予選', fixed_entry: false,
    boats: [1, 2, 3, 4, 5, 6].map(w => ({ waku: w, exhibition_time: null })) };
  const bets = engine.generateBets(race, sim, 'prob');
  assert.strictEqual(bets.total, 800, 'フォーメーションは800円');
  assert.strictEqual(bets.bets.length, 8);
  const venues = [dailyVenue('18', '徳山', [{ rno: 1, trifecta: '1-2-3', payout: 1500 }])];
  const d = app.computeDailyResults(venues, { '18|1': bets });
  assert.strictEqual(d.rows[0].cost, 800);
  assert.strictEqual(d.rows[0].hits, 1, '1-2-3 はフォーメーションの買い目に含まれる');
  assert.strictEqual(d.rows[0].payout, 1500);
});

// --- T12: 出目確率（2026-12-24・表示だけ） ---
// テスト側の pct（index.html の pct と同じ書式。小数1桁）。
function pct(x) { return (x * 100).toFixed(1) + '%'; }
// 結果ボックスの1行目に「結果：X-Y-Z（3連単 ¥N）・出目確率 P%」と出す。
// 確率は sim.trifecta[結果の3連単] で、買い目行と同じ小数1桁の pct 書式。
// 2026-12-31の2・3着条件付き補正の試験導入により、2R 1-5-2は買い目外
// （39番手 0.78%）となりハズレ。出目確率の表示自体は変わらない。
check('T12a レースの結果ボックスに出目確率が出る（2R 1-5-2・ハズレ）', () => {
  app.setRace(data2, sims, 2);
  app.renderRace();
  const expected = '出目確率 ' + pct(sim2.trifecta['1-5-2']);
  assert.ok(captured.raceDetail.includes('結果：1-5-2（3連単 ¥12,980）・' + expected), captured.raceDetail.slice(-800));
  assert.ok(captured.raceDetail.includes('ハズレ'), 'ハズレ表示');
  assert.ok(!captured.raceDetail.includes('🎯 的中！'), '的中マークは出ない');
});
check('T12b ハズレたレースの結果ボックスにも出目確率が出る（3R 2-6-5）', () => {
  // 3R の結果 2-6-5 は M1 で 7番手・買い目外（ハズレ）。
  const race3 = JSON.parse(JSON.stringify(marugame.races.find(r => r.rno === 3)));
  const seed3 = engine.defaultSeed(marugame.date, 3);
  const sim3 = engine.simulateRace(race3, 10000, seed3);
  const bets3 = engine.generateBets(race3, sim3);
  assert.ok(!bets3.bets.some(b => b.combo === '2-6-5'), '3R はハズレのはず');
  const sims3 = { 3: { sim: sim3, bets: bets3, seed: seed3 } };
  const data3 = { date: marugame.date, venue: marugame.venue, races: [race3] };
  app.setRace(data3, sims3, 3);
  app.renderRace();
  const expected = '出目確率 ' + pct(sim3.trifecta['2-6-5']);
  assert.ok(captured.raceDetail.includes('結果：2-6-5（3連単 ¥' + race3.result.payout.toLocaleString() + '）・' + expected), captured.raceDetail.slice(-800));
  assert.ok(captured.raceDetail.includes('ハズレ'), 'ハズレ表示');
  assert.ok(!captured.raceDetail.includes('🎯 的中！'), '的中マークは出ない');
});
check('T12c sim が無いときは出目確率を表示しない（resultProb が null）', () => {
  // renderRace は computeConfidence で sim.trifecta を使うため、sim 自体が
  // 無い詳細表示はアプリでは起きない。ガードは resultProb に集約し、
  // ここではヘルパー単体で「表示しない＝null」を検証する。
  assert.strictEqual(app.resultProb(null, '1-2-3'), null, 'sim が null');
  assert.strictEqual(app.resultProb(undefined, '1-2-3'), null, 'sim が undefined');
  assert.strictEqual(app.resultProb({}, '1-2-3'), null, 'trifecta が無い sim');
  assert.strictEqual(app.resultProb({ trifecta: null }, '1-2-3'), null, 'trifecta が null');
  // trifecta はあるが該当の出目が無いときは 0（0.0% 表示の扱い）で null ではない。
  assert.strictEqual(app.resultProb({ trifecta: {} }, '1-2-3'), 0, '空の trifecta は 0');
  assert.strictEqual(app.resultProb({ trifecta: { '1-2-3': 0.04 } }, '1-2-3'), 0.04, '既知の確率はそのまま返す');
});
check('T12d 確率0の出目は「出目確率 0.0%」と表示される', () => {
  // 2R の sim から結果 1-5-2 の確率だけを消す（10,000回中0回と同じ扱い）。
  // 2026-12-31の2・3着条件付き補正の試験導入で 1-5-2 は買い目外になったため、
  // 的中マークの検証用に買い目へ 1-5-2 を入れた合成 bets を使う。
  // 検証の趣旨は「的中判定は買い目ベースで確率に依存しないこと」。
  const sim0 = JSON.parse(JSON.stringify(sim2));
  delete sim0.trifecta['1-5-2'];
  const betsHit = { ...bets2, bets: [...bets2.bets.slice(0, 5),
    { combo: '1-5-2', prob: 0, odds: null, ev: null, adjusted: false }] };
  const sims0 = { 2: { sim: sim0, bets: betsHit, seed: seed2 } };
  app.setRace(data2, sims0, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('結果：1-5-2（3連単 ¥12,980）・出目確率 0.0%'), captured.raceDetail.slice(-800));
  assert.ok(captured.raceDetail.includes('🎯 的中！'), '的中マークは残る');
});

// --- T13: 厳選表示（2026-12-25・試験導入） ---
// 買うレースは「厳選（試験導入）」ラベル＋見立てボックス、見送りレースは
// 「見送り」バッジ＋合計0円＋見送り理由。トグルは確率順／厳選（EV順なし）。
function mochiBuyBets() {
  const combos = ['1-2-3', '1-2-4', '1-3-2', '2-1-3', '3-1-2', '4-1-2'];
  return { bets: combos.map(c => ({ combo: c, prob: 0.05, odds: null, ev: null, adjusted: false })),
    total: 600, evRanked: false, mode: 'mochi', formation: null };
}
function mochiSkipBets() {
  return { bets: [], total: 0, evRanked: false, mode: 'mochi', formation: null,
    skip: true, skipReason: 'トップの1-2-3が15.0%しかなく、上位3つの合計も0.300と低い。1号艇の1着率60.0%で逃げが決まりにくいレース。厳選は見送り。' };
}
check('T13a 厳選で買うレースはラベル・見立てボックス・合計600円が出る', () => {
  const simsM = { 2: { sim: sim2, bets: mochiBuyBets(), seed: seed2 } };
  app.setRace(data2, simsM, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('厳選（試験導入）'), '厳選ラベル');
  assert.ok(captured.raceDetail.includes('厳選の見立て（試験導入）'), '見立てボックス');
  assert.ok(captured.raceDetail.includes('【展開】'), '展開');
  assert.ok(captured.raceDetail.includes('【軸の根拠】'), '軸の根拠');
  assert.ok(captured.raceDetail.includes('【買い目】'), '買い目の根拠');
  assert.ok(captured.raceDetail.includes('【切った艇】'), '切った艇');
  assert.ok(captured.raceDetail.includes('合計 600円（6点×100円）'), '合計600円');
  assert.ok(!captured.raceDetail.includes('見送り'), '見送りの文言は出ない');
});
check('T13b 厳選で見送りのレースは見送りバッジ・合計0円・理由が出る', () => {
  const simsM = { 2: { sim: sim2, bets: mochiSkipBets(), seed: seed2 } };
  app.setRace(data2, simsM, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('見送り'), '見送りバッジ');
  assert.ok(captured.raceDetail.includes('見送り（0円）'), '見送り（0円）');
  assert.ok(captured.raceDetail.includes('合計 0円（見送り）'), '合計0円');
  assert.ok(captured.raceDetail.includes('トップの1-2-3が15.0%しかなく'), '見送り理由');
});
check('T13c 見送ったレースで万馬券が出たら取りこぼしの注記が出る', () => {
  const race2c = JSON.parse(JSON.stringify(race2));
  race2c.result = { finish: [1, 2, 3, 4, 5, 6], trifecta: '1-2-3', payout: 36290, kimarite: '逃げ' };
  const data2c = { date: marugame.date, venue: marugame.venue, races: [race2c] };
  const simsM = { 2: { sim: sim2, bets: mochiSkipBets(), seed: seed2 } };
  app.setRace(data2c, simsM, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('見送ったレースで万馬券が出た形'), '万馬券の注記');
  assert.ok(captured.raceDetail.includes('見送りは「当たらないから」ではなく「条件に合わないから」'), '見送りの意味');
});
check('T13d トグルは確率順／厳選で、EV順のボタンは無い', () => {
  const simsM = { 2: { sim: sim2, bets: mochiBuyBets(), seed: seed2 } };
  app.setRace(data2, simsM, 2);
  app.renderRace();
  assert.ok(captured.raceDetail.includes('id="modeProbBtn"'), '確率順ボタン');
  assert.ok(captured.raceDetail.includes('id="modeMochiBtn"'), '厳選ボタン');
  assert.ok(captured.raceDetail.includes('>厳選</button>'), '厳選の表示');
  assert.ok(!captured.raceDetail.includes('modeEvBtn'), 'EV順ボタンは無い');
  assert.ok(!captured.raceDetail.includes('EV順'), 'EV順の文言は無い');
});

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
