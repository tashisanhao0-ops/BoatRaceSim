#!/usr/bin/env node
/**
 * tools/test_record_learning.js — tools/record_learning.js のテスト。
 *
 * 使い方: node tools/test_record_learning.js
 *   repo ルート（~/workspace/boat-sim）から実行すること。
 *
 * 検証すること:
 *  T1 M1 再現: 空の学習ファイルに 12/15 丸亀 9R を追記すると、買い目・
 *     1着率・的中が現行エンジンの出力と完全一致する（0/9 的中。
 *     3R の 2-6-5 は買い目外で 18番手 1.26%（2026-12-31のモーター2連率の
 *     再較正で 10番手 3.24% から下がった）。2026-12-31 の 2・3着条件付き
 *     補正の試験導入後の基準。R2 の 1-5-2 は 2着6コース＝実測4%のパターンで
 *     補正が意図通り確率を下げたため買い目外）。
 *     これが M1 受け入れの維持条件。エンジン文字列・決まり手・結果の
 *     天気は M1 が手入力のため比較対象外。決まり手はフィクスチャに
 *     公式値を補完済みのため、再現レコードの kimarite も入る。
 *     比較対象は保存済みの学習データ（data/boat_learning.json）ではなく
 *     ライブエンジン。保存済みデータは補正導入前のエンジンで記録された
 *     もので、2連対率・3連対率・買い目が全レースで変わっているため。
 *  T2 重複排除: 同じ日をもう一度回しても追加 0 件。
 *  T3 summary: 全体・場別・決まり手別・負け方別の集計が正しい。
 *  T4 負け方分類: 定義どおりの分類になること（1R は「軸は絡んだが勝てず」、
 *     3R は「的中」など）。分類の定義は OPERATIONS.md §5。
 *  T5 決まり手集計: 決まり手つきの合成レースファイルで、by_kimarite が
 *     決まり手ごとのレース数・的中率を出すこと。
 *  T6 結果なしスキップ: 結果が無いレースは追記されない（でっち上げない）。
 *  T12 番組種別（2026-12-31・P2・9番）: grade の正規化（準優勝戦が
 *     優勝戦に誤分類されないこと）・レコードへの program 記録・
 *     summary.by_program（番組種別ごとのレース数・的中率・回収率・
 *     1コース勝率・厳選の内訳）。古いレコード（program 無し）は
 *     grade から正規化して寄せる。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const assert = require('assert');
const { normalizeProgram, recomputeSummary } = require('./record_learning');

const ROOT = path.resolve(__dirname, '..');
const RECORDER = path.join(__dirname, 'record_learning.js');
const TMP = '/tmp/test_record_learning';

function resetTmp() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
}

function runRecorder(args) {
  return execFileSync('node', [RECORDER, ...args], { cwd: TMP, encoding: 'utf8' });
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n');
}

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

// ---- エンジン（T1-2 の比較用。recorder と同じ defaultSeed・10,000回で回す。
//      逃げ率基準は venues.json の丸亀 1コース勝率。recorder の venueEscapeBase
//      と同じ判定（n>=100 なら venues.json の値、丸亀は 0.5629）。
//      2026-12-31の場別 trial base 導入により、trial base も recorder と
//      同じく venues.json の trial_base から設定すること。設定しないと
//      全国値で回って 1着率が食い違う。） ----
function loadEngine() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const m = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//);
  if (!m) throw new Error('sim engine block not found in index.html');
  const factory = new Function(m[1] +
    '; return { simulateRace, generateBets, defaultSeed, trialBaseForJcd,' +
    ' setBase: function (v) { VENUE_ESCAPE_BASE = v; },' +
    ' setTrialBase: function (v) { VENUE_TRIAL_BASE = v; } };');
  return factory();
}
function round4(x) { return Math.round(x * 10000) / 10000; }

// ---- T1: M1 再現 ----
resetTmp();
// 12/15 のレースファイル（丸亀 9R、結果・決まり手つき）を per-venue ファイルとして置く。
// data/races_today.json は日々上書きされるため使わない。フィクスチャを読む。
const raceFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/fixtures/marugame_20261215.json'), 'utf8'));
writeJson(path.join(TMP, 'data/races_today_15.json'), raceFile);
fs.copyFileSync(path.join(ROOT, 'data/venues.json'), path.join(TMP, 'data/venues.json'));
fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(TMP, 'index.html'));
writeJson(path.join(TMP, 'data/boat_learning.json'), { version: 1, records: [], summary: null });

const out1 = runRecorder(['--date', '2026-12-15']);
console.log(out1.trim());
const learned = JSON.parse(fs.readFileSync(path.join(TMP, 'data/boat_learning.json'), 'utf8'));

check('T1-1 9件追記される', () => {
  assert.strictEqual(learned.records.length, 9);
});
// 2026-12-31の2・3着条件付き補正の試験導入により、M1は1/9→0/9に基準を更新。
// R2の1-5-2は2着6コース＝実測4%のパターンで、補正が意図通り確率を下げたため買い目外。
// 保存済みの学習データ（data/boat_learning.json）は補正導入前のエンジンで記録された
// もののため比較対象には使えない。代わりにライブエンジン（recorder と同じシード・
// 10,000回・逃げ率基準）で期待値を計算し、recorder の出力と完全一致することを検証する。
check('T1-2 買い目・1着率・的中が現行エンジンと完全一致（0/9 的中）', () => {
  const engine = loadEngine();
  const venues = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/venues.json'), 'utf8'));
  const mv = venues.venues.find(x => x.jcd === '15');
  engine.setBase(mv.course['1'].win_rate);
  // trial base も recorder と同じ判定（venues.json の trial_base）。
  const tw = mv.trial_base && mv.trial_base.weights;
  if (tw) {
    engine.setTrialBase({ 1: tw['1'], 2: tw['2'], 3: tw['3'], 4: tw['4'], 5: tw['5'], 6: tw['6'] });
  } else {
    engine.setTrialBase(engine.trialBaseForJcd('15'));
  }
  assert.strictEqual(learned.records.filter(r => r.hit).length, 0);
  for (const rec of learned.records) {
    const race = raceFile.races.find(r => r.rno === rec.rno);
    assert.ok(race, `${rec.rno}R がフィクスチャに無い`);
    const seed = engine.defaultSeed(raceFile.date, race.rno);
    const sim = engine.simulateRace(race, 10000, seed);
    const bets = engine.generateBets(race, sim, 'prob');
    assert.deepStrictEqual(rec.prediction.bets.map(b => b.combo), bets.bets.map(b => b.combo), `${rec.rno}R の買い目`);
    const winProb = {}, quinProb = {}, trioProb = {};
    for (const w of ['1', '2', '3', '4', '5', '6']) {
      winProb[w] = round4(sim.probs[w].win);
      quinProb[w] = round4(sim.probs[w].quinella);
      trioProb[w] = round4(sim.probs[w].trio);
    }
    assert.deepStrictEqual(rec.prediction.win_prob, winProb, `${rec.rno}R の 1着率`);
    assert.deepStrictEqual(rec.prediction.quinella_prob, quinProb, `${rec.rno}R の 2連対率`);
    assert.deepStrictEqual(rec.prediction.trio_prob, trioProb, `${rec.rno}R の 3連対率`);
    assert.strictEqual(rec.prediction.escape_rate, round4(sim.escapeRate), `${rec.rno}R の逃げ率`);
    const scenario = {};
    for (const k of Object.keys(sim.scenario)) scenario[k] = round4(sim.scenario[k]);
    assert.deepStrictEqual(rec.prediction.scenario, scenario, `${rec.rno}R のシナリオ`);
    assert.strictEqual(rec.hit, bets.bets.some(b => b.combo === race.result.trifecta), `${rec.rno}R の的中`);
    assert.strictEqual(rec.payout_received, rec.hit ? race.result.payout : 0, `${rec.rno}R の払戻`);
    assert.strictEqual(rec.cost, 600);
    assert.strictEqual(rec.data_source, 'auto');
  }
  const r3 = learned.records.find(r => r.rno === 3);
  assert.ok(!r3.prediction.bets.some(b => b.combo === '2-6-5'), '3R の買い目に 2-6-5 は無い（18番手）');
  const r2 = learned.records.find(r => r.rno === 2);
  assert.ok(!r2.hit, '2R はハズレ');
  assert.ok(!r2.prediction.bets.some(b => b.combo === '1-5-2'), '2R の買い目に 1-5-2 は無い（39番手）');
});

// ---- T2: 重複排除 ----
const out2 = runRecorder(['--date', '2026-12-15']);
console.log(out2.trim().split('\n')[0]);
check('T2 2回目は追加 0 件', () => {
  assert.ok(out2.includes('added=0'), out2);
  const again = JSON.parse(fs.readFileSync(path.join(TMP, 'data/boat_learning.json'), 'utf8'));
  assert.strictEqual(again.records.length, 9);
});

// ---- T3: summary ----
// 2026-12-31の2・3着条件付き補正の試験導入により、M1は1/9→0/9に基準を更新。
// R2の1-5-2は買い目外となり、全体・場別・決まり手別・負け方別の集計も変わる。
check('T3-1 全体集計（9レース・0的中・回収 0/5400）', () => {
  const s = learned.summary;
  assert.strictEqual(s.races, 9);
  assert.strictEqual(s.hits, 0);
  assert.strictEqual(s.hit_rate, 0);
  assert.strictEqual(s.total_cost, 5400);
  assert.strictEqual(s.total_payout, 0);
  assert.strictEqual(s.recovery_rate, 0);
  assert.strictEqual(s.course1_win_actual, 1);
});
check('T3-2 場別集計（丸亀 9レース・0的中）', () => {
  const bv = learned.summary.by_venue['15'];
  assert.ok(bv, '丸亀の場別集計がある');
  assert.strictEqual(bv.venue, '丸亀');
  assert.strictEqual(bv.races, 9);
  assert.strictEqual(bv.hits, 0);
  assert.strictEqual(bv.hit_rate, 0);
  assert.strictEqual(bv.recovery_rate, 0);
});
check('T3-3 決まり手別（フィクスチャに公式の決まり手つき）', () => {
  assert.deepStrictEqual(learned.summary.by_kimarite, {
    '抜き': { races: 2, hits: 0, hit_rate: 0 },
    '逃げ': { races: 1, hits: 0, hit_rate: 0 },
    '差し': { races: 2, hits: 0, hit_rate: 0 },
    'まくり差し': { races: 1, hits: 0, hit_rate: 0 },
    'まくり': { races: 3, hits: 0, hit_rate: 0 },
  });
});
// 2026-12-31のモーター2連率の再較正（試験導入）で、6R が「勝ち馬が予想外」
// から「軸が飛んだ」に変わった。6Rの勝ち馬3号艇はモーター2連率26.0%・
// 艇2連率24.68%で、旧表はモーター-3＋艇-3＝-6と埋められていたが、
// 2年分の実績では q2 25-30帯の2連対率は0.319（平均0.333）とほぼ平均。
// 新表は-1＋-1＝-2に圧縮され、3号艇が予想の上位3艇に入るようになり、
// 勝ち馬が「予想外」ではなくなった。軸が飛んだのは変わらない。
check('T3-4 負け方別の合計が 9 件', () => {
  const total = Object.values(learned.summary.loss_types).reduce((a, b) => a + b, 0);
  assert.strictEqual(total, 9);
  assert.strictEqual(learned.summary.loss_types['的中'], undefined);
  assert.deepStrictEqual(learned.summary.loss_types, {
    '軸は絡んだが勝てず': 4,
    '軸1着・ヒモ外れ': 1,
    '軸が飛んだ': 4,
  });
});

// ---- T4: 負け方分類の spot check ----
check('T4-1 1R は「軸は絡んだが勝てず」（軸1が3着）', () => {
  const r1 = learned.records.find(r => r.rno === 1);
  assert.strictEqual(r1.loss_type, '軸は絡んだが勝てず');
});
check('T4-2 3R は「軸が飛んだ」（2-6-5 は買い目外）', () => {
  const r3 = learned.records.find(r => r.rno === 3);
  assert.strictEqual(r3.loss_type, '軸が飛んだ');
});
check('T4-3 分類は既知の5値のみ', () => {
  const known = new Set(['的中', '勝ち馬が予想外', '軸1着・ヒモ外れ', '軸は絡んだが勝てず', '軸が飛んだ']);
  for (const r of learned.records) assert.ok(known.has(r.loss_type), `${r.rno}R: ${r.loss_type}`);
});

// ---- T5: 決まり手集計（合成ファイル） ----
resetTmp();
const synth = JSON.parse(JSON.stringify(raceFile));
synth.date = '2026-12-16';
synth.venue = { jcd: '15', name: '丸亀', title: '第19回マンスリーBOATRACE杯・4日目', grade: '一般', day: '4日目', nighter: true };
// 1R: 逃げで的中させる（結果を買い目に合わせる）、2R: 差しでハズレ、
// 3R: まくりで的中（2026-12-31の2・3着条件付き補正の試験導入で買い目に入るようになった）
synth.races = synth.races.slice(0, 3);
synth.races[0].result = { finish: [1, 3, 6, 2, 4, 5], trifecta: '1-3-6', payout: 1130, kimarite: '逃げ' };
synth.races[1].result = { finish: [2, 1, 5, 3, 4, 6], trifecta: '2-1-5', payout: 3000, kimarite: '差し' };
synth.races[2].result = { finish: [4, 2, 6, 1, 3, 5], trifecta: '4-2-6', payout: 5000, kimarite: 'まくり' };
writeJson(path.join(TMP, 'data/races_today_15.json'), synth);
fs.copyFileSync(path.join(ROOT, 'data/venues.json'), path.join(TMP, 'data/venues.json'));
fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(TMP, 'index.html'));
writeJson(path.join(TMP, 'data/boat_learning.json'), { version: 1, records: [], summary: null });
const out5 = runRecorder(['--date', '2026-12-16']);
console.log(out5.trim());
const learned5 = JSON.parse(fs.readFileSync(path.join(TMP, 'data/boat_learning.json'), 'utf8'));
check('T5-1 決まり手別のレース数・的中率', () => {
  const bk = learned5.summary.by_kimarite;
  assert.strictEqual(bk['逃げ'].races, 1);
  assert.strictEqual(bk['逃げ'].hits, 1);
  assert.strictEqual(bk['逃げ'].hit_rate, 1);
  assert.strictEqual(bk['差し'].races, 1);
  assert.strictEqual(bk['差し'].hits, 0);
  assert.strictEqual(bk['まくり'].races, 1);
  // 2026-12-31の2・3着条件付き補正の試験導入で、3R の 4-2-6 が買い目に入り的中
  // したが、同日のモーター2連率の再較正（試験導入）で 4-2-6 は 4番手 4.90%
  // から 9番手 3.72% に下がり買い目から外れたため、的中は 0 に戻った。
  // 2号艇（モーター34.78%・艇41.77%）のモーター＋艇項が旧+3から新+1に、
  // 5号艇（モーター38.10%）が旧+3から新+1に圧縮されたため。
  assert.strictEqual(bk['まくり'].hits, 0);
  assert.strictEqual(bk['まくり'].hit_rate, 0);
});
check('T5-2 決まり手がレコードに入る', () => {
  assert.strictEqual(learned5.records[0].result.kimarite, '逃げ');
  assert.strictEqual(learned5.records[1].result.kimarite, '差し');
  assert.strictEqual(learned5.records[2].result.kimarite, 'まくり');
});

// ---- T6: 結果なしスキップ ----
resetTmp();
const noResult = JSON.parse(JSON.stringify(raceFile));
noResult.date = '2026-12-16';
noResult.races = noResult.races.slice(0, 2);
noResult.races[0].result = null;
noResult.races[1].result = { finish: [1, 2, 3, 4, 5, 6], trifecta: '1-2-3', payout: 1000, kimarite: '逃げ' };
writeJson(path.join(TMP, 'data/races_today_15.json'), noResult);
fs.copyFileSync(path.join(ROOT, 'data/venues.json'), path.join(TMP, 'data/venues.json'));
fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(TMP, 'index.html'));
writeJson(path.join(TMP, 'data/boat_learning.json'), { version: 1, records: [], summary: null });
const out6 = runRecorder(['--date', '2026-12-16']);
console.log(out6.trim().split('\n')[0]);
const learned6 = JSON.parse(fs.readFileSync(path.join(TMP, 'data/boat_learning.json'), 'utf8'));
check('T6 結果なしは追記されず、結果ありだけ1件', () => {
  assert.strictEqual(learned6.records.length, 1);
  assert.strictEqual(learned6.records[0].rno, 2);
});

// ---- T8: 学習記録の追加フィールド（2026-12-22） ----
check('T8-1 mode は確率順（prob）で記録される', () => {
  for (const rec of learned.records) {
    assert.strictEqual(rec.prediction.mode, 'prob', `${rec.rno}R mode=${rec.prediction.mode}`);
  }
});
check('T8-2 pairSum はフォーメーション対象外のレースでも記録される', () => {
  for (const rec of learned.records) {
    // M1 の9レースは全てフォーメーション対象外（F6）だが pairSum は残る。
    assert.strictEqual(rec.prediction.formation.formation, false, `${rec.rno}R`);
    assert.strictEqual(typeof rec.prediction.pairSum, 'number', `${rec.rno}R pairSum`);
    assert.ok(rec.prediction.pairSum > 0 && rec.prediction.pairSum <= 1,
      `${rec.rno}R pairSum=${rec.prediction.pairSum}`);
  }
});
check('T8-3 展示ST・ST差・wind_class が記録される', () => {
  for (const rec of learned.records) {
    const st = rec.prediction.exhibition_st;
    assert.ok(st, `${rec.rno}R exhibition_st`);
    assert.deepStrictEqual(Object.keys(st).sort(), ['1', '2', '3', '4', '5', '6']);
    for (const w of ['1', '2', '3', '4', '5', '6']) {
      assert.ok(st[w] == null || typeof st[w] === 'number', `${rec.rno}R ${w}枠 ST`);
    }
    // ST差は 1号艇−2号艇と一致する（どちらか無ければ null）。
    if (st['1'] != null && st['2'] != null) {
      assert.ok(Math.abs(rec.prediction.st_diff_12 - (st['1'] - st['2'])) < 1e-9,
        `${rec.rno}R st_diff_12=${rec.prediction.st_diff_12}`);
    } else {
      assert.strictEqual(rec.prediction.st_diff_12, null, `${rec.rno}R st_diff_12`);
    }
    // M1 フィクスチャの weather には wind_class が無いため null。
    assert.strictEqual(rec.prediction.wind_class, null, `${rec.rno}R wind_class`);
    assert.strictEqual(rec.prediction.weather_input.wind_class, null, `${rec.rno}R weather_input.wind_class`);
  }
  // 1R の展示STはフィクスチャの値と一致する。
  const r1 = learned.records.find(r => r.rno === 1);
  assert.deepStrictEqual(r1.prediction.exhibition_st,
    { '1': 0.12, '2': 0.01, '3': 0.04, '4': 0.19, '5': 0.31, '6': 0.21 });
  assert.ok(Math.abs(r1.prediction.st_diff_12 - 0.11) < 1e-9, `1R st_diff_12=${r1.prediction.st_diff_12}`);
});

// ---- T7: 本命信頼度（2026-12-18） ----
check('T7 本命信頼度が記録される（top3sum・boat1win・grade）', () => {
  for (const rec of learned.records) {
    const c = rec.prediction.confidence;
    assert.ok(c, `${rec.rno}R に confidence が無い`);
    assert.strictEqual(typeof c.top3sum, 'number', `${rec.rno}R top3sum`);
    assert.ok(c.top3sum > 0 && c.top3sum <= 1, `${rec.rno}R top3sum=${c.top3sum}`);
    assert.strictEqual(typeof c.boat1win, 'number', `${rec.rno}R boat1win`);
    assert.ok(c.boat1win >= 0 && c.boat1win <= 1, `${rec.rno}R boat1win=${c.boat1win}`);
    assert.ok(['A', 'B', 'C'].includes(c.grade), `${rec.rno}R grade=${c.grade}`);
    // グレードとしきい値の整合性。
    if (c.grade === 'A') {
      assert.ok(c.top3sum >= 0.45 && c.boat1win >= 0.60, `${rec.rno}R Aだが top3sum=${c.top3sum} boat1win=${c.boat1win}`);
    } else if (c.grade === 'B') {
      assert.ok(c.top3sum >= 0.35 && c.boat1win >= 0.50, `${rec.rno}R Bだが top3sum=${c.top3sum} boat1win=${c.boat1win}`);
    }
  }
});

// ---- T9: 本番ST・wind_class が学習記録に入る（2026-12-31・P0） ----
resetTmp();
const withSt = JSON.parse(JSON.stringify(raceFile));
withSt.date = '2026-12-16';
withSt.races = withSt.races.slice(0, 2);
withSt.races[0].weather = { ...withSt.races[0].weather, wind_class: 'head' };
withSt.races[0].result = { ...withSt.races[0].result,
  start_times: [0.32, 0.17, 0.09, 0.15, 0.15, 0.23] };
withSt.races[1].result = { ...withSt.races[1].result,
  start_times: [0.10, 0.20, 0.30, 0.40, 0.50, 0.60] };
writeJson(path.join(TMP, 'data/races_today_15.json'), withSt);
fs.copyFileSync(path.join(ROOT, 'data/venues.json'), path.join(TMP, 'data/venues.json'));
fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(TMP, 'index.html'));
writeJson(path.join(TMP, 'data/boat_learning.json'), { version: 1, records: [], summary: null });
const out9 = runRecorder(['--date', '2026-12-16']);
console.log(out9.trim().split('\n')[0]);
const learned9 = JSON.parse(fs.readFileSync(path.join(TMP, 'data/boat_learning.json'), 'utf8'));
check('T9-1 本番STが result.start_times に入る', () => {
  assert.strictEqual(learned9.records.length, 2);
  assert.deepStrictEqual(learned9.records[0].result.start_times,
    [0.32, 0.17, 0.09, 0.15, 0.15, 0.23]);
  assert.deepStrictEqual(learned9.records[1].result.start_times,
    [0.10, 0.20, 0.30, 0.40, 0.50, 0.60]);
});
check('T9-2 wind_class が prediction・weather_input に入る', () => {
  assert.strictEqual(learned9.records[0].prediction.wind_class, 'head');
  assert.strictEqual(learned9.records[0].prediction.weather_input.wind_class, 'head');
  assert.strictEqual(learned9.records[0].result.weather.wind_class, 'head');
});
check('T9-3 start_times が無いレースは null のまま', () => {
  // M1 の9レース（フィクスチャに start_times 無し）は null のまま。
  for (const rec of learned.records) {
    assert.strictEqual(rec.result.start_times, null, `${rec.rno}R start_times`);
  }
});

// ---- T10: オリジナル展示（2026-12-31・P1） ----
resetTmp();
const withOriten = JSON.parse(JSON.stringify(raceFile));
withOriten.date = '2026-12-16';
withOriten.races = withOriten.races.slice(0, 2);
// 1レース目に丸亀のオリ展（ 一周／まわり足／直線）を入れる。2レース目は無し。
withOriten.races[0].oriten_status = '1';
withOriten.races[0].oriten_items = ['一周', 'まわり足', '直線'];
const oritenVals = [
  { '一周': 36.89, 'まわり足': 5.21, '直線': 6.95 },
  { '一周': 37.12, 'まわり足': 5.44, '直線': 7.02 },
  { '一周': 36.75, 'まわり足': 5.02, '直線': 6.88 },
  { '一周': 37.40, 'まわり足': 5.60, '直線': 7.11 },
  { '一周': 37.05, 'まわり足': 5.33, '直線': 6.97 },
  { '一周': 36.98, 'まわり足': 5.18, '直線': 7.05 },
];
withOriten.races[0].boats.forEach((b, i) => { b.oriten = oritenVals[i]; });
writeJson(path.join(TMP, 'data/races_today_15.json'), withOriten);
fs.copyFileSync(path.join(ROOT, 'data/venues.json'), path.join(TMP, 'data/venues.json'));
fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(TMP, 'index.html'));
writeJson(path.join(TMP, 'data/boat_learning.json'), { version: 1, records: [], summary: null });
const out10 = runRecorder(['--date', '2026-12-16']);
console.log(out10.trim().split('\n')[0]);
const learned10 = JSON.parse(fs.readFileSync(path.join(TMP, 'data/boat_learning.json'), 'utf8'));
check('T10-1 オリ展が prediction.oriten に入る', () => {
  assert.strictEqual(learned10.records.length, 2);
  const o = learned10.records[0].prediction.oriten;
  assert.strictEqual(o.status, '1');
  assert.deepStrictEqual(o.items, ['一周', 'まわり足', '直線']);
  assert.deepStrictEqual(o.boats['1'], { '一周': 36.89, 'まわり足': 5.21, '直線': 6.95 });
  assert.deepStrictEqual(o.boats['3'], { '一周': 36.75, 'まわり足': 5.02, '直線': 6.88 });
});
check('T10-2 オリ展が無いレースは null のまま・落ちない', () => {
  const o = learned10.records[1].prediction.oriten;
  assert.strictEqual(o.status, null);
  assert.strictEqual(o.items, null);
  for (const w of ['1', '2', '3', '4', '5', '6']) {
    assert.strictEqual(o.boats[w], null, `${w}枠`);
  }
});

// ---- T11: オッズ乖離の記録（2026-12-31・P2） ----
resetTmp();
const withOdds = JSON.parse(JSON.stringify(raceFile));
withOdds.date = '2026-12-16';
withOdds.races = withOdds.races.slice(0, 2);
// 1レース目に全120通りのオッズ（25.0倍・締切直前スナップショット）を入れる。
// 2レース目はオッズ無し。
const allCombos = [];
for (let a = 1; a <= 6; a++) for (let b = 1; b <= 6; b++) for (let c = 1; c <= 6; c++) {
  if (a !== b && b !== c && a !== c) allCombos.push(`${a}-${b}-${c}`);
}
const oddsMap = {};
for (const k of allCombos) oddsMap[k] = 25.0;
withOdds.races[0].odds = { trifecta: oddsMap, updated_at: '2026-12-16T14:20:00+09:00' };
writeJson(path.join(TMP, 'data/races_today_15.json'), withOdds);
fs.copyFileSync(path.join(ROOT, 'data/venues.json'), path.join(TMP, 'data/venues.json'));
fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(TMP, 'index.html'));
writeJson(path.join(TMP, 'data/boat_learning.json'), { version: 1, records: [], summary: null });
const out11 = runRecorder(['--date', '2026-12-16']);
console.log(out11.trim().split('\n')[0]);
const learned11 = JSON.parse(fs.readFileSync(path.join(TMP, 'data/boat_learning.json'), 'utf8'));
check('T11-1 オッズありの買い目は odds・expected（確率×オッズ）が入る', () => {
  assert.strictEqual(learned11.records.length, 2);
  for (const b of learned11.records[0].prediction.bets) {
    assert.strictEqual(b.odds, 25, `${b.combo} odds=${b.odds}`);
    // expected = round4(prob * 25)。prob は round4 済みの値から再計算する。
    assert.ok(Math.abs(b.expected - Math.round(b.prob * 25 * 10000) / 10000) < 1e-9,
      `${b.combo} expected=${b.expected} prob=${b.prob}`);
    assert.ok(b.expected > 0, `${b.combo} expected=${b.expected}`);
  }
});
check('T11-2 オッズ乖離の要約（mean_ev・max_ev・mean_log_div）が入る', () => {
  const d = learned11.records[0].prediction.odds_divergence;
  assert.strictEqual(d.bets_with_odds, 6);
  assert.strictEqual(d.odds_updated_at, '2026-12-16T14:20:00+09:00');
  const evs = learned11.records[0].prediction.bets.map(b => b.expected);
  assert.ok(Math.abs(d.mean_ev - Math.round(evs.reduce((s, v) => s + v, 0) / 6 * 10000) / 10000) < 1e-9,
    `mean_ev=${d.mean_ev}`);
  assert.strictEqual(d.max_ev, Math.max.apply(null, evs));
  const meanLog = evs.reduce((s, v) => s + Math.log(v), 0) / 6;
  assert.ok(Math.abs(d.mean_log_div - Math.round(meanLog * 10000) / 10000) < 1e-9,
    `mean_log_div=${d.mean_log_div}`);
});
check('T11-3 オッズ無しのレースは odds・expected・乖離要約が null のまま・落ちない', () => {
  for (const b of learned11.records[1].prediction.bets) {
    assert.strictEqual(b.odds, null, `${b.combo} odds`);
    assert.strictEqual(b.expected, null, `${b.combo} expected`);
  }
  const d = learned11.records[1].prediction.odds_divergence;
  assert.strictEqual(d.bets_with_odds, 0);
  assert.strictEqual(d.odds_updated_at, null);
  assert.strictEqual(d.mean_ev, null);
  assert.strictEqual(d.max_ev, null);
  assert.strictEqual(d.mean_log_div, null);
});
check('T11-4 既存レコード（M1・オッズ無し）の bets は expected null のまま', () => {
  // M1 の9レースはオッズが無いフィクスチャのため、全て null。
  for (const rec of learned.records) {
    for (const b of rec.prediction.bets) {
      assert.strictEqual(b.expected, null, `${rec.rno}R ${b.combo} expected`);
      assert.strictEqual(b.odds, null, `${rec.rno}R ${b.combo} odds`);
    }
    assert.strictEqual(rec.prediction.odds_divergence.bets_with_odds, 0,
      `${rec.rno}R bets_with_odds`);
  }
});

// ---- T12: 番組種別（2026-12-31・P2・9番） ----
check('T12-1 normalizeProgram：準優勝戦が優勝戦に誤分類されない', () => {
  assert.strictEqual(normalizeProgram('優勝戦'), '優勝戦');
  assert.strictEqual(normalizeProgram('準優勝戦'), '準優勝戦');
  assert.strictEqual(normalizeProgram('準優'), '準優勝戦');
  assert.strictEqual(normalizeProgram('準優勝戦（進入固定）'), '準優勝戦');
  assert.strictEqual(normalizeProgram('優勝戦（進入固定）'), '優勝戦');
  assert.strictEqual(normalizeProgram('予選選抜'), '予選選抜');
  assert.strictEqual(normalizeProgram('予選'), '予選');
  assert.strictEqual(normalizeProgram('予選（進入固定）'), '予選');
  assert.strictEqual(normalizeProgram('予選・企画'), '企画');
  assert.strictEqual(normalizeProgram('予選・企画（進入固定）'), '企画');
  assert.strictEqual(normalizeProgram('企画'), '企画');
  assert.strictEqual(normalizeProgram(''), '不明');
  assert.strictEqual(normalizeProgram(null), '不明');
  assert.strictEqual(normalizeProgram(undefined), '不明');
});

resetTmp();
const withProgram = JSON.parse(JSON.stringify(raceFile));
withProgram.date = '2026-12-16';
withProgram.races = withProgram.races.slice(0, 3);
withProgram.races[0].grade = '準優勝戦';
withProgram.races[1].grade = '優勝戦';
withProgram.races[2].grade = '予選・企画';
writeJson(path.join(TMP, 'data/races_today_15.json'), withProgram);
fs.copyFileSync(path.join(ROOT, 'data/venues.json'), path.join(TMP, 'data/venues.json'));
fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(TMP, 'index.html'));
writeJson(path.join(TMP, 'data/boat_learning.json'), { version: 1, records: [], summary: null });
const out12 = runRecorder(['--date', '2026-12-16']);
console.log(out12.trim().split('\n')[0]);
const learned12 = JSON.parse(fs.readFileSync(path.join(TMP, 'data/boat_learning.json'), 'utf8'));
check('T12-2 レコードに program が入る（grade はそのまま残る）', () => {
  assert.strictEqual(learned12.records.length, 3);
  assert.strictEqual(learned12.records[0].program, '準優勝戦');
  assert.strictEqual(learned12.records[0].grade, '準優勝戦');
  assert.strictEqual(learned12.records[1].program, '優勝戦');
  assert.strictEqual(learned12.records[1].grade, '優勝戦');
  assert.strictEqual(learned12.records[2].program, '企画');
  assert.strictEqual(learned12.records[2].grade, '予選・企画');
});
check('T12-3 summary.by_program が番組種別ごとの数字を出す', () => {
  const bp = learned12.summary.by_program;
  assert.ok(bp, 'by_program がある');
  assert.strictEqual(bp['準優勝戦'].races, 1);
  assert.strictEqual(bp['優勝戦'].races, 1);
  assert.strictEqual(bp['企画'].races, 1);
  assert.strictEqual(bp['予選'], undefined);
  for (const prog of ['準優勝戦', '優勝戦', '企画']) {
    const b = bp[prog];
    assert.strictEqual(b.hits, 0, `${prog} hits`);
    assert.strictEqual(b.hit_rate, 0, `${prog} hit_rate`);
    assert.strictEqual(b.total_cost, 600, `${prog} total_cost`);
    assert.strictEqual(b.total_payout, 0, `${prog} total_payout`);
    assert.strictEqual(b.recovery_rate, 0, `${prog} recovery_rate`);
    // 1コース勝率はフィクスチャの結果と一致する。
    const race = withProgram.races.find(r => normalizeProgram(r.grade) === prog);
    const c1 = race.result.finish[0] === 1 ? 1 : 0;
    assert.strictEqual(b.course1_win, c1, `${prog} course1_win`);
    assert.strictEqual(b.course1_win_rate, c1, `${prog} course1_win_rate`);
    // 厳選の内訳も入る（買ったかどうかは問わず構造だけ）。
    assert.strictEqual(typeof b.mochi.bought, 'number', `${prog} mochi.bought`);
    assert.strictEqual(typeof b.mochi.hit_rate, 'number', `${prog} mochi.hit_rate`);
    assert.strictEqual(typeof b.mochi.recovery_rate, 'number', `${prog} mochi.recovery_rate`);
  }
});
check('T12-4 古いレコード（program 無し）は grade から正規化して寄せる', () => {
  const oldRecs = [
    { date: '2026-12-15', jcd: '15', venue: '丸亀', rno: 1, grade: '準優勝戦',
      hit: true, cost: 600, payout_received: 2000, loss_type: '的中',
      result: { finish: [1, 2, 3, 4, 5, 6] },
      prediction: { win_prob: { '1': 0.7 },
        mochi: { buy: true, hit: true, cost: 600, payout_received: 2000 } } },
    { date: '2026-12-15', jcd: '15', venue: '丸亀', rno: 2, grade: '予選・企画',
      hit: false, cost: 600, payout_received: 0, loss_type: '軸が飛んだ',
      result: { finish: [2, 1, 3, 4, 5, 6] },
      prediction: { win_prob: { '1': 0.5 },
        mochi: { buy: false, hit: false, cost: 0, payout_received: 0 } } },
  ];
  const s = recomputeSummary(oldRecs);
  assert.strictEqual(s.by_program['準優勝戦'].races, 1);
  assert.strictEqual(s.by_program['準優勝戦'].hits, 1);
  assert.strictEqual(s.by_program['準優勝戦'].hit_rate, 1);
  assert.strictEqual(s.by_program['準優勝戦'].recovery_rate, 3.3333);
  assert.strictEqual(s.by_program['準優勝戦'].course1_win, 1);
  assert.strictEqual(s.by_program['準優勝戦'].course1_win_rate, 1);
  assert.strictEqual(s.by_program['準優勝戦'].mochi.bought, 1);
  assert.strictEqual(s.by_program['準優勝戦'].mochi.recovery_rate, 3.3333);
  assert.strictEqual(s.by_program['企画'].races, 1);
  assert.strictEqual(s.by_program['企画'].hits, 0);
  assert.strictEqual(s.by_program['企画'].course1_win, 0);
  assert.strictEqual(s.by_program['企画'].mochi.bought, 0);
});

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
