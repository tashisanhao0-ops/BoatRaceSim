#!/usr/bin/env node
// モーター2連率の再較正（2026-12-31・試験導入）の受け入れテスト。M1とは別枠。
// 使い方: node tools/test_motor.js
//   repo ルート（~/workspace/boat-sim）から実行すること。
//
// 検証すること:
//   T1 motorAdj のテーブル値：q2==0 → 0点、40+ → +2、35+ → +1、30+ → 0、
//       25+ → -1、それ以外 → -2。旧表（+6/+3/0/-3/-6、0も-6）は廃止。
//   T2 scoreBoat：q2=0 のモーターは q2=30 のモーターと同じスコアになること
//       （新規モーターを最弱扱いしない）。q2=40 は q2=30 より +2、
//       q2=10 は -2。艇2連率も同じ関数（半分）で見る。
//   T3 シミュレーション：同じレースで1艇のモーターq2だけ 0→40 に変えると、
//       その艇の1着率・2連対率が上がること（固定シード）。
//   T4 q2=0 の艇が6艇いるレースでもエンジンが動くこと（全艇新規モーターの
//       入替直後を想定。スコアが全艇同じモーター項になる）。
//
// 根拠（2年分、2025-01-01〜2026-12-30、658,677艇）：
//   q2=0 → 1着率0.163・2連対率0.330（全体平均0.167・0.333とほぼ同じ）。
//   q2<25 → 0.152・0.310、25-30 → 0.156・0.319、30-35 → 0.165・0.332、
//   35-40 → 0.175・0.348、40+ → 0.191・0.370。勾配は実在するが小さい。
//   旧表の ±6（12点幅）は約4倍の過大評価。新表は約1/3スケール。
//   艇2連率は帯別にフラット（0.331〜0.342）で予測力はほぼ無いが、
//   バックテストで艇項を0にしても差が出なかったため、最小変更で残す。
//   モーター番号は「枠」で、入替時に全場の番号が同じまま q2 が 0 に
//   リセットされる（2年間で88回の場単位の入替日を検出）。番号の履歴は
//   入替をまたいで使えない。鮮度（使用回数）の重みは未実装で設計のみ
//   （OPERATIONS.md のモーター履歴の節を参照）。
//
// A・B・C・D の受け入れ判定（フルバックテスト）は tools/backtest_abcd.js で行う。
// ベースラインは現行エンジン（2026-12-31測定、Open API 2026-12-15〜30を
// 再構成した2,458レース、10,000試行）：
//   旧: A=65.84% B=71.58% C=44.65% D=29.98%・回収率81.89%
//   新（再較正1/3＋艇項維持）: A=64.94% B=72.84% C=47.51% D=31.49%・回収率83.49%
//   Aだけ -0.90ptで受け入れ条件（A・B・Cが上回り、Dが悪化しない）を
//   満たしていない。B・C・Dは改善。比較した候補：
//   q2=0修正のみ（旧表維持）: A=66.41% B=71.93% C=45.22% D=29.98%・回収率80.48%
//   再較正1/3＋艇項0: A=64.27% B=73.20% C=47.54% D=31.45%・回収率81.88%
//   再較正1/2＋艇項0: A=64.51% B=72.99% C=47.16% D=30.88%・回収率78.88%
//   実運用での再判定が必要。M1は0/9を維持すること。
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');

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

function loadEngine() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const m = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//);
  if (!m) throw new Error('sim engine block not found in index.html');
  const factory = new Function(m[1] +
    '; return { simulateRace, scoreBoat, motorAdj, defaultSeed };');
  return factory();
}
const engine = loadEngine();

// ダミーレース。entry は枠なり。モーターq2・艇q2 は引数で指定できる。
function dummyRace(motorQ, boatQ) {
  const boats = [];
  for (let w = 1; w <= 6; w++) {
    boats.push({ waku: w, win_rate: 5.0, local_win_rate: 5.0,
      motor_quinella: motorQ ? motorQ[w] : 30,
      boat_quinella: boatQ ? boatQ[w] : 30,
      avg_st: 0.17, exhibition_time: 6.80, exhibition_st: 0.15,
      exhibition_f: false, f: 0, tilt: null, session_results: [] });
  }
  return { boats: boats, entry: [1, 2, 3, 4, 5, 6],
    weather: { wind_speed: null, wind_dir: null, wind_class: null },
    tide: null, prev_inside_win: false, prev_big_payout: false,
    night_temp_drop: false, fixed_entry: false };
}

check('T1 motorAdj テーブル値（2026-12-31再較正）', () => {
  assert.strictEqual(engine.motorAdj(0), 0, 'q2=0 は0点（新規モーターを最弱扱いしない）');
  assert.strictEqual(engine.motorAdj(10), -2, 'q2=10');
  assert.strictEqual(engine.motorAdj(24.99), -2, 'q2=24.99');
  assert.strictEqual(engine.motorAdj(25), -1, 'q2=25');
  assert.strictEqual(engine.motorAdj(29.99), -1, 'q2=29.99');
  assert.strictEqual(engine.motorAdj(30), 0, 'q2=30');
  assert.strictEqual(engine.motorAdj(34.99), 0, 'q2=34.99');
  assert.strictEqual(engine.motorAdj(35), 1, 'q2=35');
  assert.strictEqual(engine.motorAdj(39.99), 1, 'q2=39.99');
  assert.strictEqual(engine.motorAdj(40), 2, 'q2=40');
  assert.strictEqual(engine.motorAdj(50), 2, 'q2=50');
  assert.strictEqual(engine.motorAdj(100), 2, 'q2=100');
});

check('T2 scoreBoat：q2=0 は q2=30 と同じ・q2=40 は+2・q2=10 は-2', () => {
  const base = dummyRace({ 1: 30, 2: 30, 3: 30, 4: 30, 5: 30, 6: 30 });
  const s30 = engine.scoreBoat(base.boats[0], base);
  const r0 = dummyRace({ 1: 0, 2: 30, 3: 30, 4: 30, 5: 30, 6: 30 });
  const s0 = engine.scoreBoat(r0.boats[0], r0);
  assert.strictEqual(s0.total, s30.total, 'q2=0 と q2=30 は同じスコア');
  assert.strictEqual(s0.parts.motor, 0, 'q2=0 の motor 項は0');
  const r40 = dummyRace({ 1: 40, 2: 30, 3: 30, 4: 30, 5: 30, 6: 30 });
  const s40 = engine.scoreBoat(r40.boats[0], r40);
  assert.strictEqual(s40.total - s30.total, 2, 'q2=40 は+2');
  const r10 = dummyRace({ 1: 10, 2: 30, 3: 30, 4: 30, 5: 30, 6: 30 });
  const s10 = engine.scoreBoat(r10.boats[0], r10);
  assert.strictEqual(s10.total - s30.total, -2, 'q2=10 は-2');
  // 艇2連率も同じ関数（半分）。
  const rb0 = dummyRace(null, { 1: 0, 2: 30, 3: 30, 4: 30, 5: 30, 6: 30 });
  assert.strictEqual(engine.scoreBoat(rb0.boats[0], rb0).parts.boat, 0,
    '艇q2=0 の boat 項は0');
  const rb40 = dummyRace(null, { 1: 40, 2: 30, 3: 30, 4: 30, 5: 30, 6: 30 });
  assert.strictEqual(engine.scoreBoat(rb40.boats[0], rb40).parts.boat, 1,
    '艇q2=40 の boat 項は+1（半分）');
});

check('T3 シミュレーション：モーターq2 0→40 で1着率・2連対率が上がる', () => {
  const race0 = dummyRace({ 1: 0, 2: 30, 3: 30, 4: 30, 5: 30, 6: 30 });
  const race40 = dummyRace({ 1: 40, 2: 30, 3: 30, 4: 30, 5: 30, 6: 30 });
  const seed = engine.defaultSeed('2026-12-15', 1);
  const sim0 = engine.simulateRace(race0, 10000, seed);
  const sim40 = engine.simulateRace(race40, 10000, seed);
  assert.ok(sim40.probs['1'].win > sim0.probs['1'].win,
    `1着率が上がる: 0=${sim0.probs['1'].win.toFixed(3)} 40=${sim40.probs['1'].win.toFixed(3)}`);
  assert.ok(sim40.probs['1'].quinella > sim0.probs['1'].quinella,
    `2連対率が上がる: 0=${sim0.probs['1'].quinella.toFixed(3)} 40=${sim40.probs['1'].quinella.toFixed(3)}`);
});

check('T4 全艇モーターq2=0 でもエンジンが動く', () => {
  const race = dummyRace({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 });
  const seed = engine.defaultSeed('2026-12-15', 1);
  const sim = engine.simulateRace(race, 10000, seed);
  let sum = 0;
  for (const w of ['1', '2', '3', '4', '5', '6']) {
    assert.ok(sim.probs[w].win > 0, `艇${w}の1着率が正`);
    sum += sim.probs[w].win;
  }
  assert.ok(Math.abs(sum - 1) < 0.01, `1着率の合計が1: ${sum}`);
  const scores = race.boats.map(b => engine.scoreBoat(b, race).parts.motor);
  assert.ok(scores.every(s => s === 0), '全艇の motor 項が0');
});

if (failures > 0) {
  console.log(`FAILURES: ${failures}`);
  process.exit(1);
}
console.log('ALL PASS');
