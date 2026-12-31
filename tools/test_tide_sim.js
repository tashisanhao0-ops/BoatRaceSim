#!/usr/bin/env node
/**
 * tools/test_tide_sim.js — シムの潮位補正が発動することのテスト。
 *
 * 使い方: node tools/test_tide_sim.js
 *   repo ルート（~/workspace/boat-sim）から実行すること。
 *
 * 検証すること（index.html のエンジンをそのまま使う）:
 *  T1 escapeProb：toward_high は +0.02、toward_low は −0.02（null との差）。
 *  T2 simulateRace：同じシードで escapeRate が
 *     toward_high > null > toward_low の順になる。
 *  T3 trial の干潮時補正：toward_low のとき 3〜5コースの 1着率合計が
 *     null のときより上がる（まくり有利の ×1.15）。
 *  T4 M1 受け入れの回帰：tide=null のとき 12/15 丸亀 9R が較正後の M1 基準
 *     （1/9 的中・3R の 2-6-5 は 7番手で買い目外）を維持すること
 *     （潮位が無い日の挙動が変わらない）。
 *
 * テスト対象のレースは 12/15 丸亀 3R（1伯母が弱く潮位の影響が出やすい）。
 * 3R の締切 16:08 は丸亀 12/15 の満潮 15:18・干潮 21:50 の間なので
 * toward_low が正しい向きだが、ここでは補正の発動そのものを確かめるため
 * 3つの tide 値を人工的に入れて比べる。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const engineBlock = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//)[1];
const engine = new Function(engineBlock +
  '; return { simulateRace, generateBets, defaultSeed, escapeProb, scoreRace,' +
  ' setBase: v => { VENUE_ESCAPE_BASE = v; } };')();
engine.setBase(0.56);

// M1 のレースファイルはフィクスチャ（12/15 丸亀 9R）から読む。
// data/races_today.json は日々の運用で上書きされるため、テストの土台には使わない。
const raceFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/fixtures/marugame_20261215.json'), 'utf8'));
const race3 = JSON.parse(JSON.stringify(raceFile.races.find(r => r.rno === 3)));
const seed3 = engine.defaultSeed(raceFile.date, 3);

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

function withTide(tide) {
  const r = JSON.parse(JSON.stringify(race3));
  r.tide = tide;
  return r;
}

check('T1 escapeProb：toward_high +0.02 / toward_low −0.02', () => {
  const scores = engine.scoreRace(race3);
  const pNull = engine.escapeProb({ ...race3, tide: null }, scores);
  const pHigh = engine.escapeProb(withTide('toward_high'), scores);
  const pLow = engine.escapeProb(withTide('toward_low'), scores);
  assert.ok(Math.abs((pHigh - pNull) - 0.02) < 1e-9, `high-null=${pHigh - pNull}`);
  assert.ok(Math.abs((pNull - pLow) - 0.02) < 1e-9, `null-low=${pNull - pLow}`);
  console.log(`  escapeProb null=${pNull.toFixed(4)} high=${pHigh.toFixed(4)} low=${pLow.toFixed(4)}`);
});

check('T2 escapeRate：toward_high > null > toward_low（同じシード）', () => {
  const rNull = engine.simulateRace(withTide(null), 10000, seed3);
  const rHigh = engine.simulateRace(withTide('toward_high'), 10000, seed3);
  const rLow = engine.simulateRace(withTide('toward_low'), 10000, seed3);
  console.log(`  escapeRate high=${rHigh.escapeRate} null=${rNull.escapeRate} low=${rLow.escapeRate}`);
  assert.ok(rHigh.escapeRate > rNull.escapeRate, 'high > null');
  assert.ok(rNull.escapeRate > rLow.escapeRate, 'null > low');
});

check('T3 toward_low で 3〜5コースの 1着率合計が上がる', () => {
  const rNull = engine.simulateRace(withTide(null), 10000, seed3);
  const rLow = engine.simulateRace(withTide('toward_low'), 10000, seed3);
  const sum = (sim) => ['3', '4', '5'].reduce((s, w) => s + sim.probs[w].win, 0);
  console.log(`  3-5コース 1着率合計 null=${sum(rNull).toFixed(4)} low=${sum(rLow).toFixed(4)}`);
  assert.ok(sum(rLow) > sum(rNull), 'low > null');
});

// 【2026-12-31 更新】2・3着の条件付き補正の試験導入により、M1は1/9→0/9に基準を更新。
// R2の1-5-2は2着6コース＝実測4%のパターンで、補正が意図通り確率を下げたため。
// 3R の 2-6-5 は 10番手で買い目外。旧基準（1/9 的中・3R 2-6-5 は 8番手）は
// 補正導入前のエンジンのもの。
check('T4 M1 受け入れ維持：tide=null で 12/15 丸亀 9R が 0/9 的中・3R 2-6-5 は買い目外', () => {
  let hits = 0;
  for (const race of raceFile.races) {
    const r = JSON.parse(JSON.stringify(race));
    r.tide = null;
    const seed = engine.defaultSeed(raceFile.date, race.rno);
    const sim = engine.simulateRace(r, 10000, seed);
    const bets = engine.generateBets(r, sim);
    if (bets.bets.some(b => b.combo === race.result.trifecta)) hits++;
    if (race.rno === 3) assert.ok(!bets.bets.some(b => b.combo === '2-6-5'), '3R 2-6-5 は買い目外（10番手）');
  }
  assert.strictEqual(hits, 0, `hits=${hits}`);
});

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
