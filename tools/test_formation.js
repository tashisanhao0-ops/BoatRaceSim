#!/usr/bin/env node
/**
 * tools/test_formation.js — フォーメーション買い目（12-12-全・8点・800円）のテスト。
 *
 * 使い方: node tools/test_formation.js
 *   repo ルート（~/workspace/boat-sim）から実行すること。
 *
 * 検証すること:
 *  F1 detectFormation の境界値: pairSum 0.45〜0.60 / ratio 0.20 の境界で
 *     判定が切り替わること（しきい値は OPERATIONS.md §6。2026-12-22の
 *     較正レビューで pairSum 0.40〜 → 0.45〜0.60 に絞った。試験導入）。
 *  F2 generateBets がフォーメーション条件のレースで 8点・合計800円・
 *     formation 軸を返すこと。買い目は軸2艇の順序両方×3着残り4艇の
 *     ちょうど8点で、重複がないこと。
 *  F3 通常レース（条件を満たさない）では 6点・合計600円・formation: null
 *     のままであること（既存の generateBets の挙動を変えない）。
 *  F4 モード: 'prob' でもフォーメーションは 8点で、確率順に並ぶこと。
 *     'ev' でオッズがあるときは期待値順に並ぶこと。
 *  F5 学習記録: フォーメーションのレースは prediction.formation に
 *     formation: true・軸2艇が残り、cost/total が 800 になること。
 *     通常レースは formation: false・cost 600 のままであること。
 *  F6 M1 安全: Dec 15 丸亀9レースは1つもフォーメーション対象にならないこと
 *     （M1受け入れ 1/9 を壊さない。test_m1.js の 1/9  assertion と併せて確認）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const RECORDER = require(path.join(__dirname, 'record_learning.js'));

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

function loadEngine(indexPath) {
  const html = fs.readFileSync(indexPath, 'utf8');
  const m = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//);
  if (!m) throw new Error('sim engine block not found in ' + indexPath);
  const factory = new Function(m[1] +
    '; return { simulateRace, generateBets, defaultSeed, computeConfidence, detectFormation,' +
    ' formationMetrics,' +
    ' setBase: function (v) { VENUE_ESCAPE_BASE = v; } };');
  return factory();
}
const engine = loadEngine(path.join(ROOT, 'index.html'));

// 合成シム：軸2艇 A・B の順序ペア確率を pAB / pBA にし、残りを他の組み合わせに薄く振る。
// 2連対率は A > B > 他艇になるよう置く（detectFormation の軸選びが A・B になる）。
function synthSim(axisA, axisB, pAB, pBA) {
  const trifecta = {};
  const others = ['1', '2', '3', '4', '5', '6'].filter(x => x !== axisA && x !== axisB);
  others.forEach(x => {
    trifecta[axisA + '-' + axisB + '-' + x] = pAB / 4;
    trifecta[axisB + '-' + axisA + '-' + x] = pBA / 4;
  });
  // 残りの確率質量を他の組み合わせに薄く振る（通常パスの候補にするため）。
  const rest = 1 - pAB - pBA;
  const restKeys = [];
  for (const a of ['1', '2', '3', '4', '5', '6']) {
    for (const b of ['1', '2', '3', '4', '5', '6']) {
      if (b === a) continue;
      for (const c of ['1', '2', '3', '4', '5', '6']) {
        if (c === a || c === b) continue;
        const k = a + '-' + b + '-' + c;
        if (!trifecta[k]) restKeys.push(k);
      }
    }
  }
  restKeys.forEach(k => { trifecta[k] = rest / restKeys.length; });
  const probs = {};
  ['1', '2', '3', '4', '5', '6'].forEach(w => {
    probs[w] = { win: 0.1,
      quinella: (w === axisA ? 0.7 : (w === axisB ? 0.6 : 0.3)),
      trio: 0.5 };
  });
  // buildRecord（学習記録）が読むフィールドも付ける。
  const scores = {};
  ['1', '2', '3', '4', '5', '6'].forEach(w => { scores[w] = { total: 90 }; });
  return { trifecta: trifecta, probs: probs, escapeRate: 0.5,
    scenario: { escape: 0.5, course2: 0.1, course3: 0.1, course4: 0.1, course5: 0.1, course6: 0.1 },
    scores: scores, n: 10000 };
}

function synthRace(odds) {
  const race = { rno: 1, deadline: '15:21', grade: '予選', fixed_entry: false,
    boats: [1, 2, 3, 4, 5, 6].map(w => ({ waku: w, exhibition_time: null })) };
  if (odds) race.odds = { trifecta: odds };
  return race;
}

// ---- F1: detectFormation の境界値 ----
check('F1-1 pairSum 0.46・ratio 0.64 → フォーメーション対象', () => {
  const f = engine.detectFormation(synthSim('1', '2', 0.28, 0.18));
  assert.ok(f, '対象になるはず');
  assert.deepStrictEqual(f.axis, ['1', '2']);
  assert.ok(Math.abs(f.pairSum - 0.46) < 1e-9, `pairSum=${f.pairSum}`);
  assert.ok(Math.abs(f.ratio - 0.18 / 0.28) < 1e-9, `ratio=${f.ratio}`);
  assert.deepStrictEqual(f.others, ['3', '4', '5', '6']);
});
check('F1-2 pairSum 0.39（下限未満）→ 対象外', () => {
  assert.strictEqual(engine.detectFormation(synthSim('1', '2', 0.30, 0.09)), null);
});
check('F1-2b pairSum 0.44（下限 0.45 未満）→ 対象外', () => {
  assert.strictEqual(engine.detectFormation(synthSim('1', '2', 0.30, 0.14)), null);
});
check('F1-3 ratio 0.04（しきい値未満）→ 対象外', () => {
  // pairSum 0.47 は範囲内だが ratio が低いため対象外（ratio だけが理由）。
  assert.strictEqual(engine.detectFormation(synthSim('1', '2', 0.45, 0.02)), null);
});
check('F1-4 境界ちょうど pairSum 0.45・ratio 0.20 → 対象', () => {
  // 境界は含む（>=）。浮動小数点の丸めで 0.36+0.09 が 0.45 未満になるため、
  // pairSum 境界は 0.33+0.12（ちょうど 0.45 になる組み合わせ）で確認する。
  // ratio 境界は 0.5・0.1＝0.20（pairSum 0.60 で上限境界も同時）で確認する。
  const fSum = engine.detectFormation(synthSim('1', '2', 0.33, 0.12));
  assert.ok(fSum, 'pairSum ちょうど 0.45 は対象のはず');
  const fRatio = engine.detectFormation(synthSim('1', '2', 0.5, 0.1));
  assert.ok(fRatio, 'ratio ちょうど 0.20 は対象のはず');
});
check('F1-5 軸は2連対率1・2位の艇（1・3号艇の例）', () => {
  const f = engine.detectFormation(synthSim('1', '3', 0.30, 0.20));
  assert.ok(f);
  assert.deepStrictEqual(f.axis, ['1', '3']);
  assert.deepStrictEqual(f.others, ['2', '4', '5', '6']);
});
check('F1-6 pairSum 0.59 → 対象、pairSum 0.61（上限 0.60 超）→ 対象外', () => {
  assert.ok(engine.detectFormation(synthSim('1', '2', 0.40, 0.19)), 'pairSum 0.59 は対象のはず');
  assert.strictEqual(engine.detectFormation(synthSim('1', '2', 0.42, 0.19)), null);
});

// ---- F2: generateBets がフォーメーションで 8点・800円 ----
check('F2-1 フォーメーション条件のレースは 8点・合計800円', () => {
  const sim = synthSim('1', '2', 0.30, 0.20);
  const bets = engine.generateBets(synthRace(), sim);
  assert.strictEqual(bets.bets.length, 8);
  assert.strictEqual(bets.total, 800);
  assert.ok(bets.formation, 'formation が付くはず');
  assert.deepStrictEqual(bets.formation.axis, ['1', '2']);
  const combos = bets.bets.map(b => b.combo).sort();
  const expected = ['1-2-3', '1-2-4', '1-2-5', '1-2-6',
    '2-1-3', '2-1-4', '2-1-5', '2-1-6'].sort();
  assert.deepStrictEqual(combos, expected);
});
check('F2-2 フォーメーションの買い目に重複がない', () => {
  const bets = engine.generateBets(synthRace(), synthSim('1', '2', 0.30, 0.20));
  const combos = bets.bets.map(b => b.combo);
  assert.strictEqual(new Set(combos).size, 8);
});

// ---- F3: 通常レースは 6点・600円のまま ----
check('F3-1 条件を満たさないレースは 6点・合計600円・formation: null', () => {
  const sim = synthSim('1', '2', 0.10, 0.02); // pairSum 0.12
  const bets = engine.generateBets(synthRace(), sim);
  assert.strictEqual(bets.bets.length, 6);
  assert.strictEqual(bets.total, 600);
  assert.strictEqual(bets.formation, null);
});
check('F3-2 pairSum は範囲内だが ratio が低いレースも通常6点', () => {
  const sim = synthSim('1', '2', 0.45, 0.02); // pairSum 0.47・ratio 0.04
  const bets = engine.generateBets(synthRace(), sim);
  assert.strictEqual(bets.bets.length, 6);
  assert.strictEqual(bets.total, 600);
  assert.strictEqual(bets.formation, null);
});

// ---- F4: モード ----
// 合成オッズ：1-2-3 を高オッズ・低確率、2-1-6 を低オッズ・高確率にする。
// prob モードでは確率順、ev モードでは期待値順に並ぶことを確認する。
function oddsForFormation() {
  // 確率は synthSim('1','2',0.30,0.20) のもの：1-2-x が 0.075 ずつ、2-1-x が 0.05 ずつ。
  return { '1-2-3': 100.0, '1-2-4': 10.0, '1-2-5': 10.0, '1-2-6': 10.0,
    '2-1-3': 10.0, '2-1-4': 10.0, '2-1-5': 10.0, '2-1-6': 5.0 };
}
check('F4-1 prob モードでもフォーメーションは 8点・確率順', () => {
  const bets = engine.generateBets(synthRace(), synthSim('1', '2', 0.30, 0.20), 'prob');
  assert.strictEqual(bets.bets.length, 8);
  assert.strictEqual(bets.total, 800);
  assert.strictEqual(bets.mode, 'prob');
  assert.ok(bets.formation);
  const probs = bets.bets.map(b => b.prob);
  const sorted = probs.slice().sort((a, b) => b - a);
  assert.deepStrictEqual(probs, sorted, '確率順に並ぶはず');
});
check('F4-2 ev モード＋オッズありでは期待値順', () => {
  const bets = engine.generateBets(synthRace(oddsForFormation()), synthSim('1', '2', 0.30, 0.20), 'ev');
  assert.strictEqual(bets.bets.length, 8);
  assert.strictEqual(bets.evRanked, true);
  // 1-2-3 は確率 0.075 × オッズ 100 = EV 7.5 で最上位のはず。
  assert.strictEqual(bets.bets[0].combo, '1-2-3');
  assert.ok(Math.abs(bets.bets[0].ev - 7.5) < 1e-9, `ev=${bets.bets[0].ev}`);
});

// ---- F5: 学習記録 ----
function fakeEngine(sim) {
  return {
    defaultSeed: () => 1,
    simulateRace: () => sim,
    generateBets: (race, s, mode) => engine.generateBets(race, s, mode),
    computeConfidence: () => ({ top3sum: 0.5, boat1win: 0.6, grade: 'A' }),
    formationMetrics: (s) => engine.formationMetrics(s),
  };
}
function recRace(resultTrifecta, payout) {
  return {
    rno: 1, grade: '予選', deadline: '15:21',
    boats: [1, 2, 3, 4, 5, 6].map(w => ({ waku: w, name: 'X' + w,
      motor_quinella: 30, win_rate: 5.0 })),
    weather: null,
    result: { finish: [1, 2, 3, 4, 5, 6], trifecta: resultTrifecta, payout: payout, kimarite: '逃げ' },
  };
}
check('F5-1 フォーメーションのレースは formation: true・軸・cost 800 が記録される', () => {
  const sim = synthSim('1', '2', 0.30, 0.20);
  const rec = RECORDER.buildRecord(fakeEngine(sim), recRace('1-2-3', 1500),
    { jcd: '15', name: '丸亀', title: '' }, '2026-12-18', { base: 0.563, fromVenues: true });
  assert.strictEqual(rec.prediction.formation.formation, true);
  assert.deepStrictEqual(rec.prediction.formation.axis, ['1', '2']);
  assert.strictEqual(rec.prediction.total, 800);
  assert.strictEqual(rec.cost, 800);
  assert.strictEqual(rec.prediction.bets.length, 8);
  assert.strictEqual(rec.hit, true);
  assert.strictEqual(rec.payout_received, 1500);
});
check('F5-2 通常レースは formation: false・cost 600 のまま', () => {
  const sim = synthSim('1', '2', 0.10, 0.02);
  const rec = RECORDER.buildRecord(fakeEngine(sim), recRace('1-2-3', 1500),
    { jcd: '15', name: '丸亀', title: '' }, '2026-12-18', { base: 0.563, fromVenues: true });
  assert.strictEqual(rec.prediction.formation.formation, false);
  assert.strictEqual(rec.prediction.total, 600);
  assert.strictEqual(rec.cost, 600);
  assert.strictEqual(rec.prediction.bets.length, 6);
});
check('F5-3 通常レースでも pairSum・wind_class・展示ST・ST差が記録される', () => {
  // 合成シム：pairSum 0.12（0.10+0.02）でフォーメーション対象外。
  const sim = synthSim('1', '2', 0.10, 0.02);
  const race = recRace('1-2-3', 1500);
  race.weather = { condition: '晴', wind_class: 'head' };
  race.boats.forEach((b, i) => { b.exhibition_st = [0.12, 0.05, 0.10, 0.20, 0.15, 0.08][i]; });
  const rec = RECORDER.buildRecord(fakeEngine(sim), race,
    { jcd: '15', name: '丸亀', title: '' }, '2026-12-18', { base: 0.563, fromVenues: true });
  assert.strictEqual(rec.prediction.formation.formation, false);
  assert.ok(Math.abs(rec.prediction.pairSum - 0.12) < 1e-9, `pairSum=${rec.prediction.pairSum}`);
  assert.strictEqual(rec.prediction.wind_class, 'head');
  assert.deepStrictEqual(rec.prediction.exhibition_st,
    { '1': 0.12, '2': 0.05, '3': 0.10, '4': 0.20, '5': 0.15, '6': 0.08 });
  assert.ok(Math.abs(rec.prediction.st_diff_12 - 0.07) < 1e-9, `st_diff_12=${rec.prediction.st_diff_12}`);
});
check('F5-4 フォーメーションのレースは pairSum が formation と一致する', () => {
  const sim = synthSim('1', '2', 0.30, 0.20);
  const rec = RECORDER.buildRecord(fakeEngine(sim), recRace('1-2-3', 1500),
    { jcd: '15', name: '丸亀', title: '' }, '2026-12-18', { base: 0.563, fromVenues: true });
  assert.strictEqual(rec.prediction.formation.formation, true);
  assert.ok(Math.abs(rec.prediction.pairSum - 0.5) < 1e-9, `pairSum=${rec.prediction.pairSum}`);
  assert.ok(Math.abs(rec.prediction.pairSum - rec.prediction.formation.pairSum) < 1e-9,
    'pairSum が formation.pairSum と一致');
});

// ---- F6: M1 安全 ----
check('F6-1 M1（Dec 15 丸亀9レース）は1つもフォーメーション対象にならない', () => {
  const fixture = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'tools/fixtures/marugame_20261215.json'), 'utf8'));
  engine.setBase(0.563);
  const triggered = [];
  for (const race of fixture.races) {
    const sim = engine.simulateRace(race, 10000, engine.defaultSeed(fixture.date, race.rno));
    const f = engine.detectFormation(sim);
    if (f) triggered.push({ rno: race.rno, pairSum: f.pairSum, ratio: f.ratio });
  }
  assert.deepStrictEqual(triggered, [], `M1 でフォーメーション対象になったレース: ${JSON.stringify(triggered)}`);
});

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
