#!/usr/bin/env node
// 2・3着の条件付きモデル（補正係数方式）の受け入れテスト。M1とは別枠。
// 使い方: node tools/test_2nd3rd.js
//   repo ルート（~/workspace/boat-sim）から実行すること。
//
// 検証すること:
//   T1 補正係数 f2 のテーブル値（1着コース別）。実測÷モデル含意を平均1に正規化。
//   T2 補正係数 f3 のテーブル値（1着1コース・2着別）。1着が1コース以外は補正なし。
//   T3 orderRest の2着コース分布：全艇スコア均等なら、2着分布は補正係数を
//       正規化したもの（2C 0.257・3C 0.309・4C 0.230・5C 0.148・6C 0.056）に
//       なること。実測そのもの（0.34/0.30/0.20/0.12/0.04）ではない。
//       係数は「実測÷モデルの含意分布」で、モデルが既に内側を好む分を
//       差し引いてあるため、均等スコアでは3Cが2Cを上回る（旧モデルは3Cを
//       0.207と2Cの0.281より強く過小評価していた）。実測への接近は
//       backtest_abcd.js の含意分布で確認する（旧 2C 0.281・6C 0.153 →
//       新 2C 0.313・6C 0.073）。
//   T4 orderRest の3着コース分布：全艇スコア均等・1着1コース・2着2コースなら、
//       3着分布は f3 を正規化したもの（3C 0.351・4C 0.276・5C 0.216・6C 0.158）
//       になること。実測（0.40/0.28/0.20/0.12）そのものではない（T3と同じ理由）。
//   T5 艇の能力が残ること：スコアが大きく高い艇は、補正係数が不利なコース
//       （6コース・f2=0.28）にいても、2着になる確率が弱い艇（2コース・f2=1.29）
//       より高いこと。補正は展開の偏りだけを直し、能力を消さない。
//   T6 orderRest が6艇の順列を返すこと（重複・欠落なし）。
//
// A・B・C・D の受け入れ判定（フルバックテスト）は tools/backtest_abcd.js で行う。
// 2026-12-31測定（Open API 2026-12-15〜30を再構成した2,458レース、10,000試行）:
//   旧: A=62.60% B=70.07% C=38.25% D=26.89%・回収率80.82%
//   新: A=65.46% B=71.77% C=45.13% D=29.62%・回収率77.29%
//   A・B・C・D的中率は改善したが、D回収率は-3.53pt悪化した（増えた的中が
//   低配当寄り）。再構成の限界（今節成績・潮・前走フラグなし）で絶対値は
//   学習記録のベースライン（A 0.629・B 0.680・C 0.318・D 23.0%・70.9%）と
//   完全には一致しないため、新旧の比較は同一入力で行っている。
//   M1 は 1/9→0/9 になった（R2の1-5-2は2着6コース＝実測4%のパターンで、
//   補正が意図通り確率を下げたため。2026-12-18のコメント通り、2・3着の
//   並べ替えへの変更はこのレースを押し出す）。M1の扱いは別途判断が必要。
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
    '; return { simulateRace, trial, orderRest, condFactor2, condFactor3,' +
    ' weightedPick, courseOf, makeRng, scoreRace };');
  return factory();
}
const engine = loadEngine();

// 均等スコアのダミーレース。entry は枠なり。
function dummyRace() {
  const boats = [];
  for (let w = 1; w <= 6; w++) {
    boats.push({ waku: w, win_rate: 5.0, local_win_rate: 5.0, motor_quinella: 30,
      boat_quinella: 30, avg_st: 0.17, exhibition_time: 6.80, exhibition_st: 0.15,
      exhibition_f: false, f: 0, session_results: [] });
  }
  return { boats: boats, entry: [1, 2, 3, 4, 5, 6],
    weather: { wind_speed: null, wind_dir: null, wind_class: null },
    tide: null, prev_inside_win: false, prev_big_payout: false,
    night_temp_drop: false, fixed_entry: false };
}

check('T1 f2 テーブル値（1着コース別）', () => {
  approx(engine.condFactor2(1, 2), 1.29, 0.005, 'W1-2C');
  approx(engine.condFactor2(1, 3), 1.55, 0.005, 'W1-3C');
  approx(engine.condFactor2(1, 6), 0.28, 0.005, 'W1-6C');
  approx(engine.condFactor2(2, 1), 1.85, 0.005, 'W2-1C');
  approx(engine.condFactor2(4, 5), 1.44, 0.005, 'W4-5C');
  approx(engine.condFactor2(5, 6), 0.90, 0.005, 'W5-6C');
  approx(engine.condFactor2(6, 5), 0.90, 0.005, 'W6-5C（W5と統合）');
  assert.strictEqual(engine.condFactor2(9, 2), 1, '未知の1着コースは1');
  assert.strictEqual(engine.condFactor2(1, 1), 1, '1着艇自身は対象外で1');
});

check('T2 f3 テーブル値（1着1コース・2着別）', () => {
  approx(engine.condFactor3(1, 2, 3), 1.40, 0.005, 'W1-2nd2C-3C');
  approx(engine.condFactor3(1, 2, 6), 0.63, 0.005, 'W1-2nd2C-6C');
  approx(engine.condFactor3(1, 3, 4), 1.27, 0.005, 'W1-2nd3C-4C');
  assert.strictEqual(engine.condFactor3(2, 2, 3), 1, '1着が1コース以外は補正なし');
  assert.strictEqual(engine.condFactor3(3, 4, 5), 1, '1着が1コース以外は補正なし');
});

check('T3 2着コース分布が実測に近づく（全艇スコア均等・1着1コース）', () => {
  const race = dummyRace();
  const scores = engine.scoreRace(race);
  // 全艇スコアを85に揃える（能力差を消し、補正係数だけを見る）。
  for (const w of ['1', '2', '3', '4', '5', '6']) scores[w] = { total: 85 };
  const rng = engine.makeRng(12345);
  const cnt = { 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  const N = 20000;
  for (let i = 0; i < N; i++) {
    const rest = race.boats.filter(b => b.waku !== 1)
      .map(b => ({ waku: b.waku, s: 85 }));
    const order = engine.orderRest(race, 1, rest, rng);
    cnt[engine.courseOf(race, order[1])]++;
  }
  const rate = {};
  for (const c of [2, 3, 4, 5, 6]) rate[c] = cnt[c] / N;
  console.log(`   2nd dist: 2C=${rate[2].toFixed(3)} 3C=${rate[3].toFixed(3)} 4C=${rate[4].toFixed(3)} 5C=${rate[5].toFixed(3)} 6C=${rate[6].toFixed(3)} (factor-normalized target 0.257/0.309/0.230/0.148/0.056)`);
  approx(rate[2], 0.257, 0.03, '2C');
  approx(rate[3], 0.309, 0.03, '3C');
  approx(rate[4], 0.230, 0.03, '4C');
  approx(rate[5], 0.148, 0.03, '5C');
  approx(rate[6], 0.056, 0.03, '6C');
  assert.ok(rate[6] < 0.10, `6C should be <0.10, got ${rate[6]}`);
});

check('T4 3着コース分布（1着1コース・2着2コース）', () => {
  const race = dummyRace();
  const rng = engine.makeRng(777);
  const cnt = { 3: 0, 4: 0, 5: 0, 6: 0 };
  let n = 0;
  const N = 20000;
  for (let i = 0; i < N; i++) {
    const rest = race.boats.filter(b => b.waku !== 1)
      .map(b => ({ waku: b.waku, s: 85 }));
    const order = engine.orderRest(race, 1, rest, rng);
    if (order[1] !== 2) continue; // 2着が2号艇（2コース）の試行だけ見る
    n++;
    cnt[engine.courseOf(race, order[2])]++;
  }
  const rate = {};
  for (const c of [3, 4, 5, 6]) rate[c] = cnt[c] / n;
  console.log(`   3rd dist (2nd=2C, n=${n}): 3C=${rate[3].toFixed(3)} 4C=${rate[4].toFixed(3)} 5C=${rate[5].toFixed(3)} 6C=${rate[6].toFixed(3)} (factor-normalized target 0.351/0.276/0.216/0.158)`);
  approx(rate[3], 0.351, 0.04, '3C');
  approx(rate[4], 0.276, 0.04, '4C');
  approx(rate[5], 0.216, 0.04, '5C');
  approx(rate[6], 0.158, 0.04, '6C');
  assert.ok(rate[3] > rate[4] && rate[4] > rate[5] && rate[5] > rate[6],
    '3C > 4C > 5C > 6C の順になること');
});

check('T5 能力が残る（強い艇は不利コースでも2着になりやすい）', () => {
  const race = dummyRace();
  const rng = engine.makeRng(999);
  // 6号艇（6コース・f2=0.28）にスコア100、2号艇（2コース・f2=1.29）にスコア60、
  // 他はスコア85。1着は1号艇固定。
  const scores = { 2: 60, 3: 85, 4: 85, 5: 85, 6: 100 };
  let strong2nd = 0, weak2nd = 0;
  const N = 10000;
  for (let i = 0; i < N; i++) {
    const rest = race.boats.filter(b => b.waku !== 1)
      .map(b => ({ waku: b.waku, s: scores[b.waku] }));
    const order = engine.orderRest(race, 1, rest, rng);
    if (order[1] === 6) strong2nd++;
    if (order[1] === 2) weak2nd++;
  }
  console.log(`   strong(6C,score100) 2nd=${(strong2nd / N).toFixed(3)} weak(2C,score60) 2nd=${(weak2nd / N).toFixed(3)}`);
  assert.ok(strong2nd > weak2nd, '強い艇の方が2着になりやすいこと');
  assert.ok(strong2nd / N > 0.30, `強い艇の2着率が0.30超、got ${strong2nd / N}`);
});

check('T6 orderRest が6艇の順列を返す', () => {
  const race = dummyRace();
  const rng = engine.makeRng(42);
  for (let i = 0; i < 100; i++) {
    const rest = race.boats.filter(b => b.waku !== 1)
      .map(b => ({ waku: b.waku, s: 70 + b.waku }));
    const order = engine.orderRest(race, 1, rest, rng);
    assert.deepStrictEqual(order.slice().sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
    assert.strictEqual(order[0], 1, '1着は指定した艇');
  }
});

if (failures > 0) {
  console.log(`${failures} FAILURES`);
  process.exit(1);
} else {
  console.log('ALL PASS');
}
