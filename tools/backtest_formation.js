#!/usr/bin/env node
// BoatRaceSim フォーメーション買い目（12-12-全・8点・800円）のバックテスト。
// 使い方: node tools/backtest_formation.js [--index index.html]
// Dec 16+17 のレースファイル（/tmp/backtest/）324レースでシムを回し、
//  - 軸2艇（2連対率1・2位）の順序ペア確率合計 pairSum と両者の比 ratio を計算
//  - しきい値の組み合わせごとに、フォーメーション対象レース数・的中数・
//    払戻と、導入前後（通常6点600円 → フォーメーション8点800円）の
//    全体的な的中率・回収率を比較する
//  - M1（Dec 15 丸亀9レース）の各レースの pairSum / ratio も出し、
//    フォーメーションが M1 受け入れ（1/9）を壊さないか確認する
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_DIRS = ['/tmp/backtest/2026-12-16', '/tmp/backtest/2026-12-17'];
const N_TRIALS = 10000;

function loadEngine(indexPath) {
  const html = fs.readFileSync(indexPath, 'utf8');
  const m = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//);
  if (!m) throw new Error('sim engine block not found in ' + indexPath);
  const factory = new Function(m[1] +
    '; return { simulateRace, generateBets, defaultSeed,' +
    ' setBase: function (v) { VENUE_ESCAPE_BASE = v; } };');
  return factory();
}

const venues = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/venues.json'), 'utf8')).venues;
const MIN_VENUE_RACES = 100;
const FALLBACK_ESCAPE_BASE = 0.551;
function venueEscapeBase(jcd) {
  const v = (venues || []).find(x => x.jcd === jcd);
  const rate = v && v.course && v.course['1'] ? v.course['1'].win_rate : null;
  if (v && typeof rate === 'number' && (v.races_n || 0) >= MIN_VENUE_RACES) return rate;
  return FALLBACK_ESCAPE_BASE;
}

function isValidResult(res) {
  if (!res || !Array.isArray(res.finish) || res.finish.length !== 6) return false;
  if (JSON.stringify([...res.finish].sort((a, b) => a - b)) !== '[1,2,3,4,5,6]') return false;
  if (typeof res.trifecta !== 'string' || !res.trifecta) return false;
  if (typeof res.payout !== 'number' || res.payout <= 0) return false;
  return true;
}

// 軸2艇＝2連対率（quinella）1・2位。順序ペアの確率合計と比を返す。
// pairSum = P(A-B-*) + P(B-A-*)（3着は残り4艇のいずれか）。
// ratio = min(P_AB, P_BA) / max(P_AB, P_BA)（1に近いほど両方向が拮抗）。
function formationMetrics(sim) {
  const ranked = ['1', '2', '3', '4', '5', '6']
    .sort((a, b) => sim.probs[b].quinella - sim.probs[a].quinella);
  const a = ranked[0], b = ranked[1];
  let pAB = 0, pBA = 0;
  for (const x of ['1', '2', '3', '4', '5', '6']) {
    if (x === a || x === b) continue;
    pAB += sim.trifecta[a + '-' + b + '-' + x] || 0;
    pBA += sim.trifecta[b + '-' + a + '-' + x] || 0;
  }
  const pairSum = pAB + pBA;
  const ratio = Math.max(pAB, pBA) > 0 ? Math.min(pAB, pBA) / Math.max(pAB, pBA) : 0;
  const others = ['1', '2', '3', '4', '5', '6'].filter(x => x !== a && x !== b);
  const combos = [];
  for (const x of others) { combos.push(a + '-' + b + '-' + x); combos.push(b + '-' + a + '-' + x); }
  return { axis: [a, b], pAB: pAB, pBA: pBA, pairSum: pairSum, ratio: ratio, combos: combos };
}

function main() {
  const indexPath = process.argv.includes('--index')
    ? process.argv[process.argv.indexOf('--index') + 1]
    : path.join(ROOT, 'index.html');
  const engine = loadEngine(indexPath);

  // 全レースを一度だけシムで回し、結果を保持する。
  const rows = [];
  for (const dir of DATA_DIRS) {
    for (const f of fs.readdirSync(dir).filter(x => x.startsWith('races_today_') && x.endsWith('.json'))) {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const jcd = f.replace('races_today_', '').replace('.json', '');
      const dateStr = j.date;
      engine.setBase(venueEscapeBase(jcd));
      for (const race of j.races) {
        if (!isValidResult(race.result)) continue;
        const seed = engine.defaultSeed(dateStr, race.rno);
        const sim = engine.simulateRace(race, N_TRIALS, seed);
        // 導入前のベースライン（通常6点）：probs を外したシムで呼ぶと
        // detectFormation が null を返して従来の6点パスだけが走る。
        const simNoProbs = Object.assign({}, sim, { probs: undefined });
        const baseBets = engine.generateBets(race, simNoProbs);
        // 導入後（実装どおり）：フォーメーション条件なら8点が返る。
        const bets = engine.generateBets(race, sim);
        const fm = formationMetrics(sim);
        rows.push({ date: dateStr, jcd: jcd, rno: race.rno,
          result: race.result.trifecta, payout: race.result.payout,
          baseHit: baseBets.bets.some(b => b.combo === race.result.trifecta),
          baseBets: baseBets.bets.map(b => b.combo),
          newHit: bets.bets.some(b => b.combo === race.result.trifecta),
          newIsFormation: !!bets.formation,
          fm: fm,
          formHit: fm.combos.includes(race.result.trifecta) });
      }
    }
  }
  console.log(`races=${rows.length}`);

  // ベースライン（通常6点・600円）の全体成績。
  const baseHits = rows.filter(r => r.baseHit).length;
  const basePayout = rows.filter(r => r.baseHit).reduce((s, r) => s + r.payout, 0);
  const baseCost = rows.length * 600;
  console.log(`BASELINE 6pts: hits=${baseHits} hit_rate=${(baseHits / rows.length * 100).toFixed(2)}% ` +
    `cost=${baseCost} payout=${basePayout} recovery=${(basePayout / baseCost * 100).toFixed(2)}%`);

  // pairSum / ratio の分布（しきい値選びの材料）。
  const sums = rows.map(r => r.fm.pairSum).sort((a, b) => a - b);
  const q = p => sums[Math.floor(sums.length * p)];
  console.log(`pairSum distribution: p10=${q(0.1).toFixed(3)} p25=${q(0.25).toFixed(3)} ` +
    `median=${q(0.5).toFixed(3)} p75=${q(0.75).toFixed(3)} p90=${q(0.9).toFixed(3)} max=${sums[sums.length - 1].toFixed(3)}`);
  // フォーメーション対象レースでの「3着が軸2艇以外」＝フォーメーションで拾える条件の実績。
  // （formHit はそのまま 8点に実際の3連単が含まれるか）
  const formCand = rows.filter(r => r.fm.pairSum >= 0.45 && r.fm.pairSum <= 0.60);
  console.log(`pairSum 0.45-0.60: n=${formCand.length} formHit=${formCand.filter(r => r.formHit).length} ` +
    `baseHit=${formCand.filter(r => r.baseHit).length}`);

  // しきい値スイープ。
  const sumThresholds = [0.35, 0.40, 0.45, 0.50, 0.55];
  const ratioThresholds = [0.5, 0.6, 0.7, 0.8];
  console.log('-- threshold sweep (formation replaces normal bets on triggered races) --');
  for (const st of sumThresholds) {
    for (const rt of ratioThresholds) {
      const trig = rows.filter(r => r.fm.pairSum >= st && r.fm.ratio >= rt);
      const fHits = trig.filter(r => r.formHit).length;
      const fPayout = trig.filter(r => r.formHit).reduce((s, r) => s + r.payout, 0);
      const rest = rows.filter(r => !(r.fm.pairSum >= st && r.fm.ratio >= rt));
      const rHits = rest.filter(r => r.baseHit).length;
      const rPayout = rest.filter(r => r.baseHit).reduce((s, r) => s + r.payout, 0);
      const totHits = fHits + rHits;
      const totCost = trig.length * 800 + rest.length * 600;
      const totPayout = fPayout + rPayout;
      console.log(`sum>=${st.toFixed(2)} ratio>=${rt.toFixed(1)}: nForm=${trig.length} ` +
        `formHits=${fHits}/${trig.length} formPayout=${fPayout} ` +
        `TOTAL hits=${totHits} hit_rate=${(totHits / rows.length * 100).toFixed(2)}% ` +
        `cost=${totCost} payout=${totPayout} recovery=${(totPayout / totCost * 100).toFixed(2)}%`);
    }
  }

  // M1（Dec 15 丸亀9レース）の各レースの指標。
  const fixture = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'tools/fixtures/marugame_20261215.json'), 'utf8'));
  engine.setBase(0.563);
  console.log('-- M1 (2026-12-15 Marugame, base=0.563) --');
  let m1BaseHits = 0, m1FormTrig = 0;
  for (const race of fixture.races) {
    const sim = engine.simulateRace(race, N_TRIALS, engine.defaultSeed(fixture.date, race.rno));
    const bets = engine.generateBets(race, sim);
    const fm = formationMetrics(sim);
    const baseHit = bets.bets.some(b => b.combo === race.result.trifecta);
    const formHit = fm.combos.includes(race.result.trifecta);
    if (baseHit) m1BaseHits++;
    console.log(`R${race.rno} axis=${fm.axis.join(',')} pairSum=${fm.pairSum.toFixed(3)} ` +
      `pAB=${(fm.pAB * 100).toFixed(1)}% pBA=${(fm.pBA * 100).toFixed(1)}% ratio=${fm.ratio.toFixed(2)} ` +
      `result=${race.result.trifecta} baseHit=${baseHit} formHit=${formHit}`);
  }
  console.log(`M1 baseline hits=${m1BaseHits}/9`);

  // 実装どおりのエンジン（しきい値 pairSum 0.45〜0.60・ratio>=0.20。
  // 2026-12-22の較正レビューで 0.40〜 → 0.45〜0.60 に絞った）での全体成績。
  // 旧しきい値（sum>=0.40 ratio>=0.20）のスイープ予測は nForm=26・hits=81・
  // recovery=95.63% だったが、新条件では対象レース数が変わるため、下の
  // INTEGRATED の実測値で確認すること。/tmp/backtest のデータが無い環境では
  // このスクリプトは走らない（Dec 16-17 のレースファイルが必要）。
  const intHits = rows.filter(r => r.newHit).length;
  const intPayout = rows.filter(r => r.newHit).reduce((s, r) => s + r.payout, 0);
  const intCost = rows.reduce((s, r) => s + (r.newIsFormation ? 800 : 600), 0);
  const intForm = rows.filter(r => r.newIsFormation).length;
  console.log(`INTEGRATED (engine as implemented): nForm=${intForm} hits=${intHits} ` +
    `hit_rate=${(intHits / rows.length * 100).toFixed(2)}% cost=${intCost} ` +
    `payout=${intPayout} recovery=${(intPayout / intCost * 100).toFixed(2)}%`);
}

main();
