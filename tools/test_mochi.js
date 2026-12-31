#!/usr/bin/env node
/**
 * tools/test_mochi.js — 厳選買い目モード M6（2026-12-25・試験導入）のテスト。
 *
 * 使い方: node tools/test_mochi.js
 *   repo ルート（~/workspace/boat-sim）から実行すること。
 *
 * 検証すること:
 *  M1 フォーメーション条件のレースは厳選でも 8点・800円（mode 'mochi'）。
 *  M2 top3sum 0.40〜0.45 のレースは確率順6点・600円（mode 'mochi'）。
 *  M3 top3sum < 0.40 のレースは見送り（bets []・total 0・skip: true・理由付き）。
 *  M4 top3sum >= 0.45 のレースは見送り（フォーメーションでない場合）。
 *  M5 境界値：top3sum ちょうど 0.40 は買う、ちょうど 0.45 は見送り。
 *  M6 厳選は確率順モードの買い目を変えない（generateBets 'prob' は従来通り）。
 *  M7 見送り理由の文面：低い方は「トップの〜しかなく」、高い方は
 *     「1発の配当が大きいレース」と入る。
 *  M8 展開説明 mochiExplanation：買うレースは①展開②軸の根拠③買い目の根拠
 *     ④切った艇の4要素、見送りレースは skipReason をそのまま返す。
 *  M9 学習記録：prediction.mochi（tier・買う/見送り・点数・掛け金・コスト・
 *     買い目）が同一レコードに入り、summary.mochi が累計を集計する。
 *  M10 本日の成績：厳選モードで買ったレース数・見送りレース数が出る。
 *     確率順モードの表示は変わらない。
 *
 * 根拠：1,415レース（12/16-24）のバックテストで M6 は訓練99.4%・
 * テスト61.4%・合算89.6%・的中率32.5%、買うのは全体の約11%。テストで
 * 悪化しているため試験導入とし、次回週次レビューで再判定する。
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

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

// ---- エンジンを index.html から読み込む（record_learning.js と同じ方法） ----
function loadEngine() {
  const m = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//);
  if (!m) throw new Error('sim engine block not found in index.html');
  const factory = new Function(m[1] +
    '; return { simulateRace, generateBets, defaultSeed, computeConfidence, detectFormation,' +
    ' formationMetrics, mochiSkipReason,' +
    ' setBase: function (v) { VENUE_ESCAPE_BASE = v; } };');
  return factory();
}
const engine = loadEngine();
engine.setBase(0.56);

// ---- チャットブロック（mochiExplanation）を読む ----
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
const chatBlock = html.match(/\/\*__MOCHI_CHAT_START__\*\/([\s\S]*?)\/\*__MOCHI_CHAT_END__\*\//);
if (!chatBlock) throw new Error('mochi chat block not found in index.html');
const chatFns = ['mochiPct', 'mochiCourseOf', 'mochiFmtSt', 'mochiFmtTime',
  'cutBoatInfoFor', 'cutBoatInfo', 'mochiExplanation']
  .map(n => extractFunction(chatBlock[1], n)).join('\n');
// mochiExplanation が使う定数も切り出す。
const scenLabel = chatBlock[1].match(/const MOCHI_SCENARIO_LABEL = \{[\s\S]*?\};/);
if (!scenLabel) throw new Error('MOCHI_SCENARIO_LABEL not found in chat block');
const chat = new Function(scenLabel[0] + '\n' + chatFns +
  '\n; return { mochiExplanation, cutBoatInfo };')();

// ---- 本日の成績の純粋関数を読む ----
const dailyFns = extractFunction(html, 'isCancelledRace') + '\n' +
  extractFunction(html, 'computeDailyResults') + '\n' +
  extractFunction(html, 'dailyResultsHtml');
const daily = new Function(dailyFns + '\n; return { isCancelledRace, computeDailyResults, dailyResultsHtml };')();

// ---- 合成レース・合成シム ----
// 2連対率は 1・2 号艇が上位になるよう置く。フォーメーションの軸選びが 1・2 になる。
function synthRace() {
  return { rno: 1, deadline: '15:21', grade: '予選', fixed_entry: false,
    entry: [1, 2, 3, 4, 5, 6],
    boats: [1, 2, 3, 4, 5, 6].map(w => ({ waku: w, name: '艇' + w, grade: 'B1',
      win_rate: 5.0, local_win_rate: 5.0, motor_quinella: 30, boat_quinella: 30,
      avg_st: 0.17, exhibition_time: 6.70, exhibition_st: 0.15,
      exhibition_f: false, f: 0, tilt: null, session_results: [] })),
    weather: null, result: null, prev_inside_win: false, prev_big_payout: false,
    night_temp_drop: false, tide: null };
}
// 上位3つの3連単を p1/p2/p3（1-2-3・1-2-4・1-2-5）にし、残りを他の組み合わせに
// 薄く振る。2連対率は 1・2 号艇が上位だが、pairSum は 0.45 未満・ratio は
// 0.20 未満になるよう調整してあり、フォーメーションは発動しない。
// （p1+p2+p3 が 0.45 を超える場合も、ratio が低いため発動しない。）
function top3Sim(p1, p2, p3) {
  const trifecta = { '1-2-3': p1, '1-2-4': p2, '1-2-5': p3 };
  const rest = 1 - p1 - p2 - p3;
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
    probs[w] = { win: (w === '1' ? 0.6 : 0.1),
      quinella: (w === '1' ? 0.7 : (w === '2' ? 0.6 : 0.3)), trio: 0.5 };
  });
  const scores = {};
  ['1', '2', '3', '4', '5', '6'].forEach(w => { scores[w] = { total: 90 }; });
  return { trifecta: trifecta, probs: probs, escapeRate: 0.5,
    scenario: { escape: 0.5, course2: 0.1, course3: 0.1, course4: 0.1, course5: 0.1, course6: 0.1 },
    scores: scores, n: 10000 };
}
// フォーメーション条件の合成シム（test_formation.js と同じ作り）。
// 軸 1・2、pAB=0.30・pBA=0.20 → pairSum 0.50・ratio 0.67。
function formationSim() {
  const trifecta = {};
  const others = ['3', '4', '5', '6'];
  others.forEach(x => {
    trifecta['1-2-' + x] = 0.30 / 4;
    trifecta['2-1-' + x] = 0.20 / 4;
  });
  const rest = 0.50;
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
    probs[w] = { win: (w === '1' ? 0.6 : 0.1),
      quinella: (w === '1' ? 0.7 : (w === '2' ? 0.6 : 0.3)), trio: 0.5 };
  });
  const scores = {};
  ['1', '2', '3', '4', '5', '6'].forEach(w => { scores[w] = { total: 90 }; });
  return { trifecta: trifecta, probs: probs, escapeRate: 0.5,
    scenario: { escape: 0.5, course2: 0.1, course3: 0.1, course4: 0.1, course5: 0.1, course6: 0.1 },
    scores: scores, n: 10000 };
}

// ---- M1: (B) 2026-12-31 フォーメーション条件のレースは厳選では見送り ----
// フォーメーション枠は訓練・テスト・本番のどの期間でも回収率100%を
// 超えたことがないため、厳選では買わない。確率順モードでは従来通り8点・800円。
check('M1 フォーメーション条件のレースは厳選では見送り（0点・0円）', () => {
  const bets = engine.generateBets(synthRace(), formationSim(), 'mochi');
  assert.strictEqual(bets.mode, 'mochi', `mode=${bets.mode}`);
  assert.deepStrictEqual(bets.bets, []);
  assert.strictEqual(bets.total, 0, `total=${bets.total}`);
  assert.strictEqual(bets.formation, null);
  assert.strictEqual(bets.skip, true, 'skip が true のはず');
  assert.ok(bets.skipReason, 'skipReason が無いはずがない');
  assert.ok(bets.skipReason.includes('フォーメーション'), `skipReason=${bets.skipReason}`);
  assert.ok(bets.skipReason.includes('見送り'), `skipReason=${bets.skipReason}`);
});
check('M1b 確率順モードではフォーメーションが従来通り8点・800円', () => {
  const bets = engine.generateBets(synthRace(), formationSim(), 'prob');
  assert.strictEqual(bets.mode, 'prob', `mode=${bets.mode}`);
  assert.strictEqual(bets.bets.length, 8, `bets=${bets.bets.length}`);
  assert.strictEqual(bets.total, 800, `total=${bets.total}`);
  assert.ok(bets.formation, 'formation が付くはず');
  assert.deepStrictEqual(bets.formation.axis, ['1', '2']);
  assert.strictEqual(bets.skip, undefined, 'skip は無いはず');
});
check('M1c (A) 本命信頼度Aのレースは厳選では見送り', () => {
  // top3sum 0.50・1号艇1着率 0.60 → グレードA。フォーメーションは発動しない
  //（ratio が低いため）。top3sum帯だけ見れば見送りだが、理由はグレードA。
  const sim = top3Sim(0.25, 0.15, 0.10);
  const conf = engine.computeConfidence(sim);
  assert.strictEqual(conf.grade, 'A', `grade=${conf.grade}`);
  assert.strictEqual(engine.detectFormation(sim), null, 'フォーメーションは発動しないはず');
  const bets = engine.generateBets(synthRace(), sim, 'mochi');
  assert.deepStrictEqual(bets.bets, []);
  assert.strictEqual(bets.total, 0);
  assert.strictEqual(bets.skip, true);
  assert.ok(bets.skipReason.includes('本命信頼度A'), `skipReason=${bets.skipReason}`);
  assert.ok(bets.skipReason.includes('見送り'), `skipReason=${bets.skipReason}`);
});

// ---- M2: top3sum 0.40〜0.45 は確率順6点・600円 ----
check('M2 top3sum 0.42 のレースは確率順6点・600円', () => {
  const sim = top3Sim(0.25, 0.12, 0.05); // 合計 0.42
  const conf = engine.computeConfidence(sim);
  assert.ok(Math.abs(conf.top3sum - 0.42) < 1e-9, `top3sum=${conf.top3sum}`);
  assert.notStrictEqual(conf.grade, 'A', `grade=${conf.grade}（Aでなければ買う）`);
  assert.strictEqual(engine.detectFormation(sim), null, 'フォーメーションは発動しないはず');
  const bets = engine.generateBets(synthRace(), sim, 'mochi');
  assert.strictEqual(bets.mode, 'mochi');
  assert.strictEqual(bets.bets.length, 6, `bets=${bets.bets.length}`);
  assert.strictEqual(bets.total, 600, `total=${bets.total}`);
  assert.strictEqual(bets.formation, null);
  assert.strictEqual(bets.skip, undefined, 'skip は無いはず');
  assert.deepStrictEqual(bets.bets.map(b => b.combo).slice(0, 3), ['1-2-3', '1-2-4', '1-2-5'],
    `上位3点は確率順のはず: ${bets.bets.map(b => b.combo).join(',')}`);
});

// ---- M3: top3sum < 0.40 は見送り ----
check('M3 top3sum 0.30 のレースは見送り（0点・0円・理由付き）', () => {
  const sim = top3Sim(0.15, 0.10, 0.05); // 合計 0.30
  const bets = engine.generateBets(synthRace(), sim, 'mochi');
  assert.strictEqual(bets.mode, 'mochi');
  assert.deepStrictEqual(bets.bets, []);
  assert.strictEqual(bets.total, 0);
  assert.strictEqual(bets.skip, true, 'skip が true のはず');
  assert.ok(bets.skipReason, 'skipReason が無いはずがない');
  assert.ok(bets.skipReason.includes('見送り'), `skipReason=${bets.skipReason}`);
});

// ---- M4: top3sum >= 0.45（フォーメーションでない）は見送り ----
check('M4 top3sum 0.50 のレースは見送り（フォーメーションでない場合）', () => {
  const sim = top3Sim(0.25, 0.15, 0.10); // 合計 0.50
  const conf = engine.computeConfidence(sim);
  assert.ok(Math.abs(conf.top3sum - 0.50) < 1e-9, `top3sum=${conf.top3sum}`);
  assert.strictEqual(engine.detectFormation(sim), null, 'フォーメーションは発動しないはず');
  const bets = engine.generateBets(synthRace(), sim, 'mochi');
  assert.deepStrictEqual(bets.bets, []);
  assert.strictEqual(bets.total, 0);
  assert.strictEqual(bets.skip, true);
  assert.ok(bets.skipReason.includes('見送り'), `skipReason=${bets.skipReason}`);
});

// ---- M5: 境界値 ----
check('M5-1 top3sum ちょうど 0.40 は買う', () => {
  const sim = top3Sim(0.20, 0.12, 0.08); // 合計 0.40 ちょうど
  const conf = engine.computeConfidence(sim);
  assert.ok(Math.abs(conf.top3sum - 0.40) < 1e-9, `top3sum=${conf.top3sum}`);
  const bets = engine.generateBets(synthRace(), sim, 'mochi');
  assert.strictEqual(bets.bets.length, 6, `bets=${bets.bets.length}`);
  assert.strictEqual(bets.total, 600);
});
check('M5-2 top3sum ちょうど 0.45 は見送り', () => {
  const sim = top3Sim(0.25, 0.15, 0.05); // 合計 0.45 ちょうど
  const conf = engine.computeConfidence(sim);
  assert.ok(Math.abs(conf.top3sum - 0.45) < 1e-9, `top3sum=${conf.top3sum}`);
  const bets = engine.generateBets(synthRace(), sim, 'mochi');
  assert.deepStrictEqual(bets.bets, []);
  assert.strictEqual(bets.skip, true);
});

// ---- M6: 確率順モードは変わらない ----
check('M6 確率順モードの買い目は従来通り（厳選の追加で変わらない）', () => {
  const sim = top3Sim(0.25, 0.12, 0.05);
  const bets = engine.generateBets(synthRace(), sim, 'prob');
  assert.strictEqual(bets.mode, 'prob');
  assert.strictEqual(bets.bets.length, 6);
  assert.strictEqual(bets.total, 600);
  assert.deepStrictEqual(bets.bets.map(b => b.combo).slice(0, 3), ['1-2-3', '1-2-4', '1-2-5']);
  const betsDefault = engine.generateBets(synthRace(), sim);
  assert.strictEqual(betsDefault.mode, 'prob', 'mode 無しの既定は確率順のまま');
  assert.deepStrictEqual(betsDefault.bets.map(b => b.combo), bets.bets.map(b => b.combo));
});

// ---- M7: 見送り理由の文面 ----
check('M7-1 低い方（top3sum < 0.40）は「トップの〜しかなく」', () => {
  const sim = top3Sim(0.15, 0.10, 0.05);
  const conf = engine.computeConfidence(sim);
  const reason = engine.mochiSkipReason(sim, conf);
  assert.ok(reason.includes('トップの1-2-3が15.0%しかなく'), `reason=${reason}`);
  assert.ok(reason.includes('上位3つの合計も0.300と低い'), `reason=${reason}`);
  assert.ok(reason.includes('1号艇の1着率60.0%'), `reason=${reason}`);
});
check('M7-2 高い方（top3sum >= 0.45）は「1発の配当が大きいレース」', () => {
  const sim = top3Sim(0.25, 0.15, 0.10);
  // top3Sim は1号艇1着率0.60のためそのままだとグレードAになる。
  // ここではグレードAでない高い方の文面を確認するため1着率を0.50に下げる。
  sim.probs['1'].win = 0.50;
  const conf = engine.computeConfidence(sim);
  assert.strictEqual(conf.grade, 'B', `grade=${conf.grade}`);
  const reason = engine.mochiSkipReason(sim, conf);
  assert.ok(reason.includes('トップの1-2-3が25.0%だが'), `reason=${reason}`);
  assert.ok(reason.includes('上位3つの3連単の確率合計は0.500と高い'), `reason=${reason}`);
  assert.ok(reason.includes('1発の配当が大きいレース'), `reason=${reason}`);
});
check('M7-3 フォーメーション条件は「フォーメーション枠は見送り」', () => {
  const sim = formationSim();
  const conf = engine.computeConfidence(sim);
  const formation = engine.detectFormation(sim);
  assert.ok(formation, 'フォーメーション条件のはず');
  const reason = engine.mochiSkipReason(sim, conf, formation);
  assert.ok(reason.includes('フォーメーション'), `reason=${reason}`);
  assert.ok(reason.includes('1・2着確率合計50.0%'), `reason=${reason}`);
  assert.ok(reason.includes('見送り'), `reason=${reason}`);
});
check('M7-4 グレードAは「本命信頼度A」で見送り', () => {
  const sim = top3Sim(0.25, 0.15, 0.10);
  const conf = engine.computeConfidence(sim);
  assert.strictEqual(conf.grade, 'A', `grade=${conf.grade}`);
  const reason = engine.mochiSkipReason(sim, conf);
  assert.ok(reason.includes('本命信頼度A'), `reason=${reason}`);
  assert.ok(reason.includes('見送り'), `reason=${reason}`);
});

// ---- M8: 展開説明 ----
check('M8-1 買うレースの展開説明は4要素（展開・軸の根拠・買い目・切った艇）', () => {
  const race = synthRace();
  const sim = top3Sim(0.25, 0.12, 0.05);
  const bets = engine.generateBets(race, sim, 'mochi');
  const conf = engine.computeConfidence(sim);
  const text = chat.mochiExplanation(race, sim, bets, conf);
  assert.ok(text.includes('【展開】'), text);
  assert.ok(text.includes('逃げ'), text);
  assert.ok(text.includes('【軸の根拠】'), text);
  assert.ok(text.includes('1号艇の1着率は60.0%'), text);
  assert.ok(text.includes('【買い目】'), text);
  assert.ok(text.includes('確率順の上位6点'), text);
  assert.ok(text.includes('【切った艇】'), text);
});
check('M8-2 フォーメーションのレースの展開説明はフォーメーションの根拠を書く', () => {
  // 2026-12-31の見直しで厳選ではフォーメーション条件は見送りになるため、
  // フォーメーションの展開説明は確率順モードで確認する（説明の文面自体は不変）。
  const race = synthRace();
  const sim = formationSim();
  const bets = engine.generateBets(race, sim, 'prob');
  const conf = engine.computeConfidence(sim);
  const text = chat.mochiExplanation(race, sim, bets, conf);
  assert.ok(text.includes('フォーメーション（8点800円）'), text);
  assert.ok(text.includes('1・2着確率合計50.0%'), text);
  assert.ok(text.includes('【切った艇】なし'), text);
  // 厳選では同じレースが見送りになり、見立ては skipReason そのままになる。
  const mochiBets = engine.generateBets(race, sim, 'mochi');
  assert.strictEqual(mochiBets.skip, true);
  assert.strictEqual(chat.mochiExplanation(race, sim, mochiBets, conf), mochiBets.skipReason);
});
check('M8-3 見送りレースの展開説明は skipReason をそのまま返す', () => {
  const race = synthRace();
  const sim = top3Sim(0.15, 0.10, 0.05);
  const bets = engine.generateBets(race, sim, 'mochi');
  const conf = engine.computeConfidence(sim);
  const text = chat.mochiExplanation(race, sim, bets, conf);
  assert.strictEqual(text, bets.skipReason);
});

// ---- M9: 学習記録 ----
function fakeEngineForRecord(sim) {
  return {
    defaultSeed: () => 1,
    simulateRace: () => sim,
    generateBets: (race, s, mode) => engine.generateBets(race, s, mode),
    computeConfidence: (s) => engine.computeConfidence(s),
    formationMetrics: (s) => engine.formationMetrics(s),
    setBase: () => {},
  };
}
function recordRace(sim, trifecta, payout) {
  const race = synthRace();
  race.result = { finish: [1, 2, 3, 4, 5, 6], trifecta: trifecta, payout: payout, kimarite: '逃げ' };
  const venue = { jcd: '15', name: '丸亀', title: '' };
  // buildRecord は engine を直接使わないため、RECORDER の buildRecord に
  // fakeEngine を渡す（test_formation.js の F5 と同じ方法）。
  // buildRecord のシグネチャは (engine, race, venue, dateStr, baseInfo)。
  return RECORDER.buildRecord(fakeEngineForRecord(sim), race, venue, '2026-12-25', { base: 0.56, fromVenues: false });
}
check('M9-1 買うレースの prediction.mochi（tier prob6・6点・600円）', () => {
  const rec = recordRace(top3Sim(0.25, 0.12, 0.05), '1-2-3', 1500);
  const m = rec.prediction.mochi;
  assert.ok(m, 'prediction.mochi が無いはずがない');
  assert.strictEqual(m.tier, 'prob6', `tier=${m.tier}`);
  assert.strictEqual(m.buy, true);
  assert.strictEqual(m.points, 6);
  assert.strictEqual(m.stake, 100);
  assert.strictEqual(m.cost, 600);
  assert.deepStrictEqual(m.bets.slice(0, 3), ['1-2-3', '1-2-4', '1-2-5']);
  assert.strictEqual(m.skip_reason, null);
  assert.strictEqual(m.hit, true, '1-2-3 は的中のはず');
  assert.strictEqual(m.payout_received, 1500);
  // 既存の確率順の記録は変わらない。
  assert.strictEqual(rec.prediction.mode, 'prob');
  assert.strictEqual(rec.cost, 600);
  assert.strictEqual(rec.hit, true);
});
check('M9-2 見送りレースの prediction.mochi（tier skip・0点・0円・理由付き）', () => {
  const rec = recordRace(top3Sim(0.15, 0.10, 0.05), '1-2-3', 1500);
  const m = rec.prediction.mochi;
  assert.strictEqual(m.tier, 'skip', `tier=${m.tier}`);
  assert.strictEqual(m.buy, false);
  assert.strictEqual(m.points, 0);
  assert.strictEqual(m.cost, 0);
  assert.deepStrictEqual(m.bets, []);
  assert.ok(m.skip_reason && m.skip_reason.includes('見送り'), `skip_reason=${m.skip_reason}`);
  assert.strictEqual(m.hit, false, '見送りは的中にならない');
  assert.strictEqual(m.payout_received, 0);
});
check('M9-3 フォーメーションのレースの prediction.mochi（tier skip・見送り）', () => {
  // 2026-12-31の見直し：厳選ではフォーメーション条件は見送りになる。
  // tier 'formation' は厳選では出なくなる（record_learning.js の tier 判定
  // 自体は変えていない。mochiBets.formation が null になるため skip になる）。
  const rec = recordRace(formationSim(), '1-2-3', 1500);
  const m = rec.prediction.mochi;
  assert.strictEqual(m.tier, 'skip', `tier=${m.tier}`);
  assert.strictEqual(m.buy, false);
  assert.strictEqual(m.points, 0);
  assert.strictEqual(m.cost, 0);
  assert.deepStrictEqual(m.bets, []);
  assert.ok(m.skip_reason && m.skip_reason.includes('フォーメーション'), `skip_reason=${m.skip_reason}`);
  assert.strictEqual(m.hit, false, '見送りは的中にならない');
  assert.strictEqual(m.payout_received, 0);
  // 確率順の記録はフォーメーション8点のままで変わらない。
  assert.strictEqual(rec.prediction.formation.formation, true, '確率順の formation 記録は残る');
  assert.strictEqual(rec.cost, 800);
  assert.strictEqual(rec.hit, true);
});
check('M9-4 summary.mochi が買ったレースだけ集計する', () => {
  const recs = [
    recordRace(top3Sim(0.25, 0.12, 0.05), '1-2-3', 1500), // prob6・的中
    recordRace(top3Sim(0.15, 0.10, 0.05), '1-2-3', 1500), // skip
    recordRace(formationSim(), '1-2-3', 2000), // 旧 formation → 新ルールでは skip
  ];
  const s = RECORDER.recomputeSummary(recs);
  assert.ok(s.mochi, 'summary.mochi が無いはずがない');
  assert.strictEqual(s.mochi.records, 3);
  assert.strictEqual(s.mochi.bought, 1, `bought=${s.mochi.bought}`);
  assert.strictEqual(s.mochi.hits, 1);
  assert.ok(Math.abs(s.mochi.hit_rate - 1.0) < 1e-9, `hit_rate=${s.mochi.hit_rate}`);
  assert.strictEqual(s.mochi.total_cost, 600, `cost=${s.mochi.total_cost}`);
  assert.strictEqual(s.mochi.total_payout, 1500, `payout=${s.mochi.total_payout}`);
  assert.ok(Math.abs(s.mochi.recovery_rate - 2.5) < 1e-9, `recovery=${s.mochi.recovery_rate}`);
  // 既存のサマリ（確率順）は変わらない。
  assert.strictEqual(s.races, 3);
  assert.strictEqual(s.hits, 3, '確率順は3レースとも的中のはず');
});
check('M9-5 prediction.mochi が無い古いレコードだけなら summary.mochi は null', () => {
  const recs = [recordRace(top3Sim(0.25, 0.12, 0.05), '1-2-3', 1500)];
  delete recs[0].prediction.mochi;
  const s = RECORDER.recomputeSummary(recs);
  assert.strictEqual(s.mochi, null);
});

// ---- M10: 本日の成績 ----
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
  const m = {};
  entries.forEach(e => {
    m[jcd + '|' + e.rno] = {
      bets: e.combos.map(c => ({ combo: c, prob: 0.05, odds: null, ev: null, adjusted: false })),
      total: (e.total != null ? e.total : 600), evRanked: false, mode: 'mochi',
      formation: (e.total === 800) ? { axis: ['1', '2'], pairSum: 0.5, ratio: 0.5 } : null };
  });
  return m;
}
check('M10-1 厳選モードで買ったレース数・見送りレース数が出る', () => {
  const venues = [dailyVenue('18', '徳山', [
    { rno: 1, trifecta: '1-2-3', payout: 1500 },
    { rno: 2, trifecta: '1-2-4', payout: 2000 },
    { rno: 3, trifecta: '1-2-5', payout: 36290 },
  ])];
  const betsByKey = Object.assign({},
    dailyBets('18', [
      { rno: 1, combos: ['1-2-3', '1-2-4', '1-2-5', '1-2-6', '2-1-3', '2-1-4'], total: 600 },
      { rno: 2, combos: [], total: 0 },
      { rno: 3, combos: ['1-2-3', '1-2-4', '1-2-5', '1-2-6', '2-1-3', '2-1-4', '2-1-5', '2-1-6'], total: 800 },
    ]));
  const d = daily.computeDailyResults(venues, betsByKey);
  assert.strictEqual(d.total.bought, 2, `bought=${d.total.bought}`);
  assert.strictEqual(d.total.skipped, 1, `skipped=${d.total.skipped}`);
  assert.strictEqual(d.total.hits, 2, `hits=${d.total.hits}`);
  assert.strictEqual(d.total.cost, 1400, `cost=${d.total.cost}`);
  assert.strictEqual(d.total.payout, 37790, `payout=${d.total.payout}`);
  const h = daily.dailyResultsHtml(d, '厳選（試験導入）', true, null);
  assert.ok(h.includes('本日の成績（厳選（試験導入））'), '見出しに厳選');
  assert.ok(h.includes('買った 2レース・見送り 1レース'), '買った・見送りの行');
  assert.ok(h.includes('買った 2・見送り 1'), '場別の行にも買った・見送り');
  // 厳選の的中率は買ったレース分母（2026-12-28）：3終了・2買った・2的中 → 2/2（100.0%）
  assert.ok(h.includes('的中 2/2（100.0%）'), '厳選は買った分母の的中率');
  assert.ok(!h.includes('的中 2/3'), '厳選は終了レース分母ではない');
});
check('M10-2 確率順モードの表示は変わらない（買った・見送りの文言なし）', () => {
  const venues = [dailyVenue('18', '徳山', [{ rno: 1, trifecta: '1-2-3', payout: 1500 }])];
  const betsByKey = { '18|1': { bets: [{ combo: '1-2-3', prob: 0.05, odds: null, ev: null, adjusted: false }],
    total: 600, evRanked: false, mode: 'prob', formation: null } };
  const d = daily.computeDailyResults(venues, betsByKey);
  assert.strictEqual(d.total.bought, 1, '確率順では買ったレースになる');
  const h = daily.dailyResultsHtml(d, '確率順');
  assert.ok(h.includes('本日の成績（確率順）'), '見出しは確率順');
  assert.ok(!h.includes('買った'), '確率順では買った・見送りの文言は出ない');
});
check('M10-6 厳選は買った分母・確率順は終了分母（2026-12-28）', () => {
  const venues = [dailyVenue('18', '徳山', [
    { rno: 1, trifecta: '1-2-3', payout: 1500 },
    { rno: 2, trifecta: '1-2-4', payout: 2000 },
    { rno: 3, trifecta: '1-2-5', payout: 36290 },
  ])];
  const betsByKey = Object.assign({},
    dailyBets('18', [
      { rno: 1, combos: ['1-2-3'], total: 600 },
      { rno: 2, combos: [], total: 0 },
      { rno: 3, combos: [], total: 0 },
    ]));
  const d = daily.computeDailyResults(venues, betsByKey);
  assert.strictEqual(d.total.bought, 1, '買ったのは1レース');
  assert.strictEqual(d.total.hits, 1, '的中は1');
  const hMochi = daily.dailyResultsHtml(d, '厳選（試験導入）', true, null);
  assert.ok(hMochi.includes('的中 1/1（100.0%）'), '厳選は買った分母 1/1');
  const hProb = daily.dailyResultsHtml(d, '確率順');
  assert.ok(hProb.includes('的中 1/3（33.3%）'), '確率順は終了分母 1/3のまま');
});
check('M10-3 厳選の累計（summary.mochi）があれば累計行が出る', () => {
  const venues = [dailyVenue('18', '徳山', [{ rno: 1, trifecta: '1-2-3', payout: 1500 }])];
  const betsByKey = { '18|1': { bets: [{ combo: '1-2-3', prob: 0.05, odds: null, ev: null, adjusted: false }],
    total: 600, evRanked: false, mode: 'mochi', formation: null } };
  const d = daily.computeDailyResults(venues, betsByKey);
  const h = daily.dailyResultsHtml(d, '厳選（試験導入）', true,
    { records: 100, bought: 11, hits: 4, total_cost: 7700, total_payout: 6900 });
  assert.ok(h.includes('厳選の累計（導入後の学習記録 100レース）'), '累計行');
  assert.ok(h.includes('買った 11レース・的中 4'), '累計の買った・的中');
});

check('M10-4 本日の成績に確率順／厳選のタブがある（2026-12-25）', () => {
  const venues = [dailyVenue('18', '徳山', [{ rno: 1, trifecta: '1-2-3', payout: 1500 }])];
  const betsByKey = { '18|1': { bets: [{ combo: '1-2-3', prob: 0.05, odds: null, ev: null, adjusted: false }],
    total: 600, evRanked: false, mode: 'prob', formation: null } };
  const d = daily.computeDailyResults(venues, betsByKey);
  const hProb = daily.dailyResultsHtml(d, '確率順');
  assert.ok(hProb.includes('id="dailyProbBtn"'), '確率順タブ');
  assert.ok(hProb.includes('id="dailyMochiBtn"'), '厳選タブ');
  assert.ok(hProb.includes('本日の成績（確率順）'), '見出しは確率順のまま');
  const hMochi = daily.dailyResultsHtml(d, '厳選（試験導入）', true, null);
  assert.ok(hMochi.includes('id="dailyProbBtn"'), '厳選表示でも確率順タブ');
  assert.ok(hMochi.includes('id="dailyMochiBtn"'), '厳選表示でも厳選タブ');
  assert.ok(hMochi.includes('本日の成績（厳選（試験導入））'), '見出しは厳選');
});

check('M10-5 中止レース：締切から60分以上結果が無いレースは中止になり、場は確定になる（2026-12-25）', () => {
  // 大村 12/25 の再現：1〜4Rは結果あり、5〜12Rは結果なし・締切を過ぎている。
  const deadlines = ['15:17', '15:53', '16:26', '16:55', '17:22', '17:51', '18:18', '18:46', '19:16', '19:48', '20:16', '20:45'];
  const races = [];
  for (let rno = 1; rno <= 12; rno++) {
    races.push(rno <= 4
      ? { rno: rno, deadline: deadlines[rno - 1], result: { finish: [1, 2, 3, 4, 5, 6], trifecta: '1-2-3', payout: 1000, kimarite: '逃げ' } }
      : { rno: rno, deadline: deadlines[rno - 1], result: null });
  }
  const venues = [{ jcd: '24', name: '大村', races: races }];
  const betsByKey = {};
  for (let rno = 1; rno <= 4; rno++) {
    betsByKey['24|' + rno] = { bets: [{ combo: '1-2-3', prob: 0.05, odds: null, ev: null, adjusted: false }],
      total: 600, evRanked: false, mode: 'prob', formation: null };
  }
  // 23:00（12Rの締切20:45から135分後）なら5〜12Rは全て中止。
  const now = new Date(2026, 11, 25, 23, 0, 0);
  const d = daily.computeDailyResults(venues, betsByKey, '2026-12-25', now);
  assert.strictEqual(d.rows[0].finished, 4, '結果ありは4レース');
  assert.strictEqual(d.rows[0].cancelled, 8, '中止は8レース');
  assert.strictEqual(d.rows[0].done, true, '結果4＋中止8＝12で確定');
  assert.strictEqual(d.total.cancelled, 8);
  const h = daily.dailyResultsHtml(d, '確率順');
  assert.ok(h.includes('確定'), '確定と表示');
  assert.ok(h.includes('中止 8'), '中止8と表示');
  // 境界：締切から59分ではまだ中止にならない。60分で中止。
  assert.strictEqual(daily.isCancelledRace({ deadline: '19:16', result: null }, '2026-12-25', new Date(2026, 11, 25, 20, 15, 0)), false, '59分ではまだ中止でない');
  assert.strictEqual(daily.isCancelledRace({ deadline: '19:16', result: null }, '2026-12-25', new Date(2026, 11, 25, 20, 16, 0)), true, '60分で中止');
  assert.strictEqual(daily.isCancelledRace({ deadline: '19:16', result: { trifecta: '1-2-3' } }, '2026-12-25', now), false, '結果があれば中止でない');
  assert.strictEqual(daily.isCancelledRace({ result: null }, '2026-12-25', now), false, '締切が無ければ中止でない');
  assert.strictEqual(daily.isCancelledRace({ deadline: '19:16', result: null }, null, now), false, '日付が無ければ中止でない');
});

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
