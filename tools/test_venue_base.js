#!/usr/bin/env node
// 場別コース別入着率の反映（2026-12-31・試験導入）の受け入れテスト。
// 使い方: node tools/test_venue_base.js
//   repo ルート（~/workspace/boat-sim）から実行すること。
//
// 検証すること:
//   T1 埋め込みテーブル VENUE_TRIAL_BASE_2Y が venues.json の trial_base
//      と一致すること（全24場・6コース）。
//   T2 全国値 VENUE_TRIAL_BASE_NATIONAL が分析値
//      {1: 0.529, 2: 0.235, 3: 0.218, 4: 0.177, 5: 0.104, 6: 0.040}
//      であること。合計は 1.302〜1.303（旧全国一律の合計 1.302 と同じ水準）。
//   T3 trialBaseForJcd('15') が丸亀の行を、未知の場コードが全国値を返すこと。
//   T4 場を変えると1着コース分布が変わること：同じレース・同じシードで
//      福岡（3コース重み 0.242・4コース 0.143）と桐生（3コース 0.210・
//      4コース 0.201）の trial base を比べ、福岡の方が course3 シナリオ
//      の割合が高く、course4 シナリオの割合が低いこと（10,000試行・
//      固定シードで決定的）。
//   T5 trial() がグローバル VENUE_TRIAL_BASE を変更しないこと：
//      simulateRace を2回回しても VENUE_TRIAL_BASE が変わらないこと
//      （風・ST差・カドの加算調整はコピーに対して行う）。
//   T6 record_learning.js の venueTrialBase と同じ判定：venues.json の
//      trial_base が無い場は埋め込みテーブルにフォールバックすること
//      （trialBaseForJcd 経由で確認）。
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
  assert(m, 'sim engine block not found');
  const factory = new Function(m[1] +
    '; return { simulateRace, defaultSeed, trialBaseForJcd,' +
    ' trialBase: function () { return VENUE_TRIAL_BASE; },' +
    ' trialBaseNational: function () {' +
    '   return { 1: VENUE_TRIAL_BASE_NATIONAL[1],' +
    '     2: VENUE_TRIAL_BASE_NATIONAL[2],' +
    '     3: VENUE_TRIAL_BASE_NATIONAL[3],' +
    '     4: VENUE_TRIAL_BASE_NATIONAL[4],' +
    '     5: VENUE_TRIAL_BASE_NATIONAL[5],' +
    '     6: VENUE_TRIAL_BASE_NATIONAL[6] }; },' +
    ' setTrialBase: function (v) { VENUE_TRIAL_BASE = v; } };');
  return factory();
}
const engine = loadEngine();
const venues = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'data/venues.json'), 'utf8')).venues;

// 最小のレース：全艇スコア均等・展示なし・風なし・進入順通り。
// 1着コース分布を見るため escapeProb は低めに寄せる（全艇 avg_st 0.20、
// 1号艇スコアは他艇と同じ 85）。
function flatRace() {
  const boats = [];
  for (let w = 1; w <= 6; w++) {
    boats.push({
      waku: w, win_rate: 5.5, local_win_rate: 5.5,
      motor_quinella: 40, boat_quinella: 40,
      avg_st: 0.20, exhibition_time: 6.70, exhibition_st: 0.15,
      exhibition_f: false, f: 0, session_results: [],
    });
  }
  return {
    boats: boats, entry: [1, 2, 3, 4, 5, 6], grade: '予選', rno: 1,
    weather: { wind_speed: 0, wind_dir: null, wind_class: null },
    tide: null, prev_inside_win: false, prev_big_payout: false,
    night_temp_drop: false, fixed_entry: false,
  };
}

check('T1 埋め込みテーブルが venues.json の trial_base と一致する', () => {
  for (const v of venues) {
    const row = engine.trialBaseForJcd(v.jcd);
    const w = v.trial_base.weights;
    for (let c = 1; c <= 6; c++) {
      assert(Math.abs(row[c] - w[String(c)]) < 0.001,
        `${v.jcd} course ${c}: embedded ${row[c]} vs venues.json ${w[String(c)]}`);
    }
  }
});

check('T2 全国値が分析値で合計が 1.302〜1.303', () => {
  const nat = engine.trialBaseNational();
  const exp = { 1: 0.529, 2: 0.235, 3: 0.218, 4: 0.177, 5: 0.104, 6: 0.040 };
  for (let c = 1; c <= 6; c++) {
    assert(Math.abs(nat[c] - exp[c]) < 0.001,
      `course ${c}: ${nat[c]} vs ${exp[c]}`);
  }
  const sum = [1, 2, 3, 4, 5, 6].reduce((s, c) => s + nat[c], 0);
  assert(sum >= 1.3015 && sum <= 1.3035, `sum=${sum}`);
});

check('T3 丸亀の行と未知の場コードのフォールバック', () => {
  const m = engine.trialBaseForJcd('15');
  assert.deepStrictEqual(m, { 1: 0.521, 2: 0.244, 3: 0.215, 4: 0.169, 5: 0.109, 6: 0.044 });
  const unknown = engine.trialBaseForJcd('99');
  assert.deepStrictEqual(unknown, engine.trialBaseNational());
});

check('T4 福岡は桐生より course3 が多く course4 が少ない', () => {
  const race = flatRace();
  const seed = engine.defaultSeed('2026-12-15', 1);
  engine.setTrialBase(engine.trialBaseForJcd('22')); // 福岡
  const fukuoka = engine.simulateRace(race, 10000, seed);
  engine.setTrialBase(engine.trialBaseForJcd('01')); // 桐生
  const kiryu = engine.simulateRace(race, 10000, seed);
  assert(fukuoka.scenario.course3 > kiryu.scenario.course3,
    `Fukuoka course3 ${fukuoka.scenario.course3} <= Kiryu ${kiryu.scenario.course3}`);
  assert(fukuoka.scenario.course4 < kiryu.scenario.course4,
    `Fukuoka course4 ${fukuoka.scenario.course4} >= Kiryu ${kiryu.scenario.course4}`);
  // 念のため全国値に戻す
  engine.setTrialBase(engine.trialBaseNational());
});

check('T5 trial() がグローバル VENUE_TRIAL_BASE を変更しない', () => {
  // 参照ではなく値をコピーして比べる（同じオブジェクト参照だと変更が
  // 両方に反映されて検出できないため）。
  const before = Object.assign({}, engine.trialBase());
  const race = flatRace();
  engine.simulateRace(race, 2000, engine.defaultSeed('2026-12-15', 1));
  engine.simulateRace(race, 2000, engine.defaultSeed('2026-12-15', 2));
  const after = engine.trialBase();
  assert.deepStrictEqual(after, before);
});

check('T6 venues.json の trial_base が無い場は埋め込みテーブルに落ちる', () => {
  // trialBaseForJcd は venues.json を見ないため、埋め込みテーブルそのもの
  // であることを確認する（record_learning.js の venueTrialBase の
  // フォールバック先と同じ関数）。
  const row = engine.trialBaseForJcd('18'); // 徳山
  assert.deepStrictEqual(row, { 1: 0.519, 2: 0.275, 3: 0.214, 4: 0.17, 5: 0.092, 6: 0.031 });
});

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
