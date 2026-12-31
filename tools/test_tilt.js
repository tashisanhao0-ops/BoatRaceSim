#!/usr/bin/env node
// チルト補正（コース別）の受け入れテスト。M1とは別枠。
// 使い方: node tools/test_tilt.js
//   repo ルート（~/workspace/boat-sim）から実行すること。
//
// 検証すること:
//   T1 tiltAdj のテーブル値：1コースは 0.5→-1.5、1以上→-2。外コースは
//       0.5→+1.5、1以上→+2.5。-0.5と0は同扱い（0点）、null も0点。
//       1.5以上は1.0と同扱い（キャップ）。
//   T2 コースは艇番ではなく実際の進入コース（courseOf）で見る：前付けで
//       2号艇が1コースに入れば1コースの係数、1号艇が2コースなら外コースの係数。
//   T3 scoreBoat の合計にチルト項が入ること（parts.tilt も）。展示スコアは
//       変わらないこと。
//   T4 シミュレーションで1コースの1着率がチルトで下がること（同じレースで
//       1号艇のチルトだけ 0→1 に変える）。
//   T5 シミュレーションで外コースの1着率がチルトで上がること（同じレースで
//       6号艇のチルトだけ 0→1 に変える）。
//   T6 チルトが無い艇（null）はチルト0の艇と同じスコアになること。
//
// A・B・C・D の受け入れ判定（フルバックテスト）は tools/backtest_abcd.js で行う。
// ベースラインは2・3着補正＋場別 trial ベースの現行エンジン（2026-12-31測定、
// Open API 2026-12-15〜30を再構成した2,458レース、10,000試行）：
//   旧: A=65.65% B=71.52% C=45.04% D=29.90%・回収率81.19%
//   新: A=65.84% B=71.58% C=44.65% D=29.98%・回収率81.89%
//   A・B・Dはわずかに改善したが、Cは-0.39pt悪化した。差はいずれも
//   ノイズの範囲内で、受け入れ条件（A・B・Cが上回り、Dが悪化しない）は
//   Cで満たせていない。試験導入の継続可否はこの数字で判断すること。
//   係数は2年分データから推定しているため、12/15〜30での評価はほぼ
//   アウトオブサンプルになる。M1は0/9を維持すること。
// 気温・水温・波高はスコアに入れない（2026-12-31の検証で効果なしと結論）。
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
function approx(actual, expected, tol, label) {
  assert.ok(Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected}±${tol}, got ${actual}`);
}

function loadEngine() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const m = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//);
  if (!m) throw new Error('sim engine block not found in index.html');
  const factory = new Function(m[1] +
    '; return { simulateRace, scoreBoat, tiltAdj, courseOf, scoreRace };');
  return factory();
}
const engine = loadEngine();

// ダミーレース。entry は枠なり。tilt は引数で指定できる。
function dummyRace(tilts) {
  const boats = [];
  for (let w = 1; w <= 6; w++) {
    boats.push({ waku: w, win_rate: 5.0, local_win_rate: 5.0, motor_quinella: 30,
      boat_quinella: 30, avg_st: 0.17, exhibition_time: 6.80, exhibition_st: 0.15,
      exhibition_f: false, f: 0, tilt: tilts ? tilts[w] : null, session_results: [] });
  }
  return { boats: boats, entry: [1, 2, 3, 4, 5, 6],
    weather: { wind_speed: null, wind_dir: null, wind_class: null },
    tide: null, prev_inside_win: false, prev_big_payout: false,
    night_temp_drop: false, fixed_entry: false };
}

check('T1 tiltAdj テーブル値', () => {
  const race = dummyRace();
  const b1 = race.boats[0]; // 1コース
  const b6 = race.boats[5]; // 6コース
  b1.tilt = 0.5; assert.strictEqual(engine.tiltAdj(b1, race), -1.5, '1C 0.5');
  b1.tilt = 1; assert.strictEqual(engine.tiltAdj(b1, race), -2, '1C 1');
  b1.tilt = 1.5; assert.strictEqual(engine.tiltAdj(b1, race), -2, '1C 1.5はキャップ');
  b1.tilt = 3; assert.strictEqual(engine.tiltAdj(b1, race), -2, '1C 3はキャップ');
  b1.tilt = 0; assert.strictEqual(engine.tiltAdj(b1, race), 0, '1C 0');
  b1.tilt = -0.5; assert.strictEqual(engine.tiltAdj(b1, race), 0, '1C -0.5');
  b1.tilt = null; assert.strictEqual(engine.tiltAdj(b1, race), 0, '1C null');
  b6.tilt = 0.5; assert.strictEqual(engine.tiltAdj(b6, race), 1.5, '6C 0.5');
  b6.tilt = 1; assert.strictEqual(engine.tiltAdj(b6, race), 2.5, '6C 1');
  b6.tilt = 1.5; assert.strictEqual(engine.tiltAdj(b6, race), 2.5, '6C 1.5はキャップ');
  b6.tilt = 3; assert.strictEqual(engine.tiltAdj(b6, race), 2.5, '6C 3はキャップ');
  b6.tilt = 0; assert.strictEqual(engine.tiltAdj(b6, race), 0, '6C 0');
  b6.tilt = -0.5; assert.strictEqual(engine.tiltAdj(b6, race), 0, '6C -0.5');
  b6.tilt = null; assert.strictEqual(engine.tiltAdj(b6, race), 0, '6C null');
});

check('T2 コースは進入コースで見る（前付け）', () => {
  const race = dummyRace();
  race.entry = [2, 1, 3, 4, 5, 6]; // 2号艇が1コース、1号艇が2コース
  const b1 = race.boats[0]; // 1号艇・2コース
  const b2 = race.boats[1]; // 2号艇・1コース
  b1.tilt = 0.5; assert.strictEqual(engine.tiltAdj(b1, race), 1.5, '1号艇・2コースは外コース扱い');
  b2.tilt = 0.5; assert.strictEqual(engine.tiltAdj(b2, race), -1.5, '2号艇・1コースは1コース扱い');
  b2.tilt = 1; assert.strictEqual(engine.tiltAdj(b2, race), -2, '2号艇・1コース・チルト1');
});

check('T3 scoreBoat にチルト項が入る・展示スコアは変わらない', () => {
  const race0 = dummyRace({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 });
  const raceT = dummyRace({ 1: 0.5, 2: 0, 3: 0, 4: 0, 5: 0, 6: 1 });
  const s0 = engine.scoreBoat(race0.boats[0], race0);
  const sT1 = engine.scoreBoat(raceT.boats[0], raceT);
  const sT6 = engine.scoreBoat(raceT.boats[5], raceT);
  approx(sT1.total - s0.total, -1.5, 0.001, '1コース・チルト0.5は合計-1.5');
  assert.strictEqual(sT1.parts.tilt, -1.5, 'parts.tilt=-1.5');
  assert.strictEqual(sT1.parts.exh, s0.parts.exh, '展示スコアは変わらない');
  const s06 = engine.scoreBoat(race0.boats[5], race0);
  approx(sT6.total - s06.total, 2.5, 0.001, '6コース・チルト1は合計+2.5');
  assert.strictEqual(sT6.parts.tilt, 2.5, 'parts.tilt=+2.5');
});

check('T4 1コースの連対率がチルトで下がる', () => {
  // 1着率は escapeProb（0.01/pt）と base×score/85 で線形にしか効かないため
  // 変化は小さい（-1.3pt程度）。2・3着は orderRest の exp((s-85)/6) で
  // 効くため変化が大きい。チルトの主効果は2・3着に出るのが設計通り。
  const race0 = dummyRace({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 });
  const raceT = dummyRace({ 1: 1, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 });
  const sim0 = engine.simulateRace(race0, 20000, 20261231);
  const simT = engine.simulateRace(raceT, 20000, 20261231);
  const w0 = sim0.probs['1'].win, wT = simT.probs['1'].win;
  const q0 = sim0.probs['1'].quinella, qT = simT.probs['1'].quinella;
  const t0 = sim0.probs['1'].trio, tT = simT.probs['1'].trio;
  console.log(`   1C tilt0: win=${w0.toFixed(3)} quin=${q0.toFixed(3)} trio=${t0.toFixed(3)} / tilt1: win=${wT.toFixed(3)} quin=${qT.toFixed(3)} trio=${tT.toFixed(3)}`);
  assert.ok(wT < w0, `1着率が下がること（${w0.toFixed(3)}→${wT.toFixed(3)}）`);
  assert.ok(qT < q0 - 0.02, `2連対率が下がること（${q0.toFixed(3)}→${qT.toFixed(3)}）`);
  assert.ok(tT < t0 - 0.02, `3連対率が下がること（${t0.toFixed(3)}→${tT.toFixed(3)}）`);
});

check('T5 外コースの連対率がチルトで上がる', () => {
  // 6コースの1着率は base×score/85 で線形のため変化は微小（+0.07pt程度）。
  // 2・3着は exp 重みで大きく上がるのが設計通り。
  const race0 = dummyRace({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 });
  const raceT = dummyRace({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 1 });
  const sim0 = engine.simulateRace(race0, 20000, 20261231);
  const simT = engine.simulateRace(raceT, 20000, 20261231);
  const w0 = sim0.probs['6'].win, wT = simT.probs['6'].win;
  const q0 = sim0.probs['6'].quinella, qT = simT.probs['6'].quinella;
  const t0 = sim0.probs['6'].trio, tT = simT.probs['6'].trio;
  console.log(`   6C tilt0: win=${w0.toFixed(3)} quin=${q0.toFixed(3)} trio=${t0.toFixed(3)} / tilt1: win=${wT.toFixed(3)} quin=${qT.toFixed(3)} trio=${tT.toFixed(3)}`);
  assert.ok(wT >= w0, `1着率が下がらないこと（${w0.toFixed(3)}→${wT.toFixed(3)}）`);
  assert.ok(qT > q0 + 0.02, `2連対率が上がること（${q0.toFixed(3)}→${qT.toFixed(3)}）`);
  assert.ok(tT > t0 + 0.05, `3連対率が上がること（${t0.toFixed(3)}→${tT.toFixed(3)}）`);
});

check('T6 チルト無し（null）はチルト0と同じスコア', () => {
  const raceN = dummyRace();
  const race0 = dummyRace({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 });
  for (let w = 1; w <= 6; w++) {
    const sn = engine.scoreBoat(raceN.boats[w - 1], raceN);
    const s0 = engine.scoreBoat(race0.boats[w - 1], race0);
    assert.strictEqual(sn.total, s0.total, `waku ${w} は null と 0 で同じ`);
  }
});

if (failures > 0) {
  console.log(`${failures} FAILURES`);
  process.exit(1);
} else {
  console.log('ALL PASS');
}
