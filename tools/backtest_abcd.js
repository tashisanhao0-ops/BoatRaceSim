#!/usr/bin/env node
// 2・3着の条件付きモデル（補正係数方式）のバックテスト。
// 使い方: node tools/backtest_abcd.js [--index index.html] [--data /tmp/openapi_dec]
// Open API日次ファイル（2026-12-15〜30）からレースを再構成し、現行エンジンと
// 変更後エンジンの A・B・C・D を同じ入力で比較する。
//   A: 1着が当たったレースで、実際の2着がシム2連対確率の残り5艇中トップ2に入る率
//   B: 1着＋2着が当たったレースで、実際の3着がシム3連対確率の残り4艇中トップ2に入る率
//   C: 1着が当たったレースで、実際の3連単がシム上位6点に入る率
//   D: 確率順ぜんぶ買いの的中率・回収率
// 再構成の限界（正直に記録する）：Open APIには今節成績・潮・前走フラグ・
// 進入固定・風向ラベルが無いため、それらは null/false として扱う。展示タイム・
// 展示ST・進入コース・風速・風向は preview から取る。旧エンジンと新エンジンで
// 入力は同一のため、新旧の比較は有効。絶対値（A・B・C・D）は学習記録の
// ベースライン（0.629 / 0.680 / 0.318 / 23.0%・70.9%）と完全には一致しない。
// 併せてモデルの含意2着コース分布（1着コース別）と含意3着コース分布
// （1着1コース・2着別）を出し、補正係数の較正（実測／モデル含意）に使う。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const N_TRIALS = 10000;

const args = process.argv.slice(2);
let indexPath = path.join(ROOT, 'index.html');
let dataDir = '/tmp/openapi_dec';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--index') indexPath = args[++i];
  else if (args[i] === '--data') dataDir = args[++i];
}

function loadEngine(p) {
  const html = fs.readFileSync(p, 'utf8');
  const m = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//);
  if (!m) throw new Error('sim engine block not found in ' + p);
  // 場別 trial base が無い古いエンジン（2026-12-31以前）でも回せるよう、
  // trialBaseForJcd / setTrialBase / trialBaseNational は typeof 判定で
  // 存在確認してから返す（無い場合は undefined になり、呼び出し側で無視する）。
  const factory = new Function(m[1] +
    '; return { simulateRace, generateBets, defaultSeed,' +
    ' trialBaseForJcd: (typeof trialBaseForJcd === "function" ? trialBaseForJcd : undefined),' +
    ' setBase: function (v) { VENUE_ESCAPE_BASE = v; },' +
    ' setTrialBase: (typeof VENUE_TRIAL_BASE === "undefined" ? undefined : function (v) { VENUE_TRIAL_BASE = v; }),' +
    ' trialBaseNational: (typeof VENUE_TRIAL_BASE_NATIONAL === "undefined" ? undefined : function () {' +
    '   return { 1: VENUE_TRIAL_BASE_NATIONAL[1],' +
    '     2: VENUE_TRIAL_BASE_NATIONAL[2],' +
    '     3: VENUE_TRIAL_BASE_NATIONAL[3],' +
    '     4: VENUE_TRIAL_BASE_NATIONAL[4],' +
    '     5: VENUE_TRIAL_BASE_NATIONAL[5],' +
    '     6: VENUE_TRIAL_BASE_NATIONAL[6] }; }) };');
  return factory();
}
const engine = loadEngine(indexPath);

// --trialbase venue（既定）：場別 trial_base を使う。
// --trialbase national：全国値だけを使う（全国修正と場別化の分解用）。
let trialBaseMode = 'venue';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--trialbase') trialBaseMode = args[++i];
}

const venues = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/venues.json'), 'utf8')).venues;
function venueEscapeBase(jcd) {
  const v = (venues || []).find(x => String(x.jcd) === String(jcd));
  const rate = v && v.course && v.course['1'] ? v.course['1'].win_rate : null;
  if (v && typeof rate === 'number' && (v.races_n || 0) >= 100) return rate;
  return 0.551;
}
function venueTrialBase(jcd) {
  if (typeof engine.trialBaseNational !== 'function' &&
      typeof engine.trialBaseForJcd !== 'function') return null;
  if (trialBaseMode === 'national') return engine.trialBaseNational();
  const v = (venues || []).find(x => String(x.jcd) === String(jcd));
  const w = v && v.trial_base && v.trial_base.weights;
  if (v && w && (v.races_n || 0) >= 100) {
    return { 1: w['1'], 2: w['2'], 3: w['3'], 4: w['4'], 5: w['5'], 6: w['6'] };
  }
  return engine.trialBaseForJcd(jcd);
}

// Open APIの1レースをエンジン入力に再構成する。
function reconstructRace(prog, jcd) {
  const racers = prog.racers || {};
  const prev = prog.preview || {};
  const prevRacers = prev.racers || {};
  const res = prog.result || {};
  const resRacers = res.racers || {};
  const boats = [];
  const entry = [0, 0, 0, 0, 0, 0];
  for (let w = 1; w <= 6; w++) {
    const r = racers[String(w)];
    const pr = prevRacers[String(w)];
    if (!r || !pr) return null;
    const course = pr.course_number;
    if (!course || course < 1 || course > 6) return null;
    entry[course - 1] = w;
    boats.push({
      waku: w,
      win_rate: r.national_win_rate,
      local_win_rate: r.local_win_rate,
      motor_quinella: r.motor_top_2_percent,
      boat_quinella: r.boat_top_2_percent,
      avg_st: r.average_start_timing,
      exhibition_time: pr.exhibition_time,
      exhibition_st: pr.start_timing,
      exhibition_f: false,
      tilt: (typeof pr.tilt_adjustment === 'number') ? pr.tilt_adjustment : null,
      f: r.flying_count || 0,
      session_results: [],
    });
  }
  if (entry.some(x => x === 0)) return null;
  // 結果：着順・3連単・払戻・決まり手
  const finish = [0, 0, 0, 0, 0, 0];
  for (let w = 1; w <= 6; w++) {
    const rr = resRacers[String(w)];
    if (!rr || typeof rr.place_number !== 'number') return null;
    finish[rr.place_number - 1] = w;
  }
  if (finish.some(x => x === 0)) return null;
  const trifecta = finish.slice(0, 3).join('-');
  const pay = res.payouts && res.payouts.trifecta && res.payouts.trifecta[0];
  const payout = pay ? pay.amount : 0;
  if (!payout || payout <= 0) return null;
  const subtitle = prog.subtitle || '';
  return {
    boats: boats,
    entry: entry,
    grade: subtitle || '予選',
    rno: prog.race_number,
    weather: {
      wind_speed: (typeof prev.wind_speed === 'number') ? prev.wind_speed : null,
      wind_dir: prev.wind_direction_number_source || null,
      wind_class: null,
    },
    tide: null,
    prev_inside_win: false,
    prev_big_payout: false,
    night_temp_drop: false,
    fixed_entry: subtitle.indexOf('進入固定') >= 0,
    result: { finish: finish, trifecta: trifecta, payout: payout,
      kimarite: res.technique_number_source || null },
  };
}

function topK(probs, exclude, k) {
  // probs: {waku: prob}。exclude に入っていない艇の上位k艇を返す。
  return Object.keys(probs)
    .filter(w => !exclude.includes(Number(w)))
    .sort((a, b) => probs[b] - probs[a])
    .slice(0, k).map(Number);
}

const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.json')).sort();
let races = 0, skipped = 0;
let aDen = 0, aNum = 0, bDen = 0, bNum = 0, cDen = 0, cNum = 0;
let hits = 0, cost = 0, payout = 0;
// モデルの含意分布：1着コース -> 2着コースの確率質量（trifecta周辺化）
const impl2 = {}; // winnerCourse -> {candCourse: mass, total: mass}
const impl3 = {}; // 'w1-2c' -> {candCourse: mass, total: mass}
// 1着コースの周辺分布（モデル含意 vs 実測）：trial base の較正確認用
const implWin = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
const realWin = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
for (const f of files) {
  const day = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8'));
  const stadiums = (day.programs && day.programs.stadiums) || {};
  for (const jcd of Object.keys(stadiums)) {
    const racesObj = stadiums[jcd].races || {};
    engine.setBase(venueEscapeBase(jcd));
    if (typeof engine.setTrialBase === 'function') {
      const tb = venueTrialBase(jcd);
      if (tb) engine.setTrialBase(tb);
    }
    for (const rno of Object.keys(racesObj).sort((a, b) => a - b)) {
      const prog = racesObj[rno];
      const race = reconstructRace(prog, jcd);
      if (!race) { skipped++; continue; }
      const dateStr = prog.date;
      const seed = engine.defaultSeed(dateStr, Number(rno));
      const sim = engine.simulateRace(race, N_TRIALS, seed);
      const bets = engine.generateBets(race, sim, 'prob');
      const fin = race.result.finish;
      const actual1 = fin[0], actual2 = fin[1], actual3 = fin[2];
      // シムの1着率トップ艇
      let topWin = '1';
      for (const k of ['2', '3', '4', '5', '6']) {
        if (sim.probs[k].win > sim.probs[topWin].win) topWin = k;
      }
      const win1Correct = Number(topWin) === actual1;
      // A・B・C
      if (win1Correct) {
        aDen++;
        // 2連対確率で残り5艇のトップ2
        const q = {};
        for (const w of ['1', '2', '3', '4', '5', '6']) q[w] = sim.probs[w].quinella;
        const top2quin = topK(q, [actual1], 2);
        if (top2quin.includes(actual2)) {
          aNum++;
          bDen++;
          const t = {};
          for (const w of ['1', '2', '3', '4', '5', '6']) t[w] = sim.probs[w].trio;
          const top2trio = topK(t, [actual1, actual2], 2);
          if (top2trio.includes(actual3)) bNum++;
        }
        cDen++;
        const rankedTri = Object.entries(sim.trifecta)
          .sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k]) => k);
        if (rankedTri.includes(race.result.trifecta)) cNum++;
      }
      // D
      races++;
      cost += 600;
      if (bets.bets.some(b => b.combo === race.result.trifecta)) {
        hits++;
        payout += race.result.payout;
      }
      // 1着コースの周辺分布（モデル含意 vs 実測）
      {
        const courseOfWaku = {};
        race.entry.forEach((w, i) => { courseOfWaku[w] = i + 1; });
        realWin[courseOfWaku[actual1]]++;
        for (const w of ['1', '2', '3', '4', '5', '6']) {
          implWin[courseOfWaku[w]] += sim.probs[w].win;
        }
      }
      // 含意分布：trifecta周辺化（コース基準）
      const courseOfWaku = {};
      race.entry.forEach((w, i) => { courseOfWaku[w] = i + 1; });
      for (const [combo, p] of Object.entries(sim.trifecta)) {
        const parts = combo.split('-').map(Number);
        const wCourse = courseOfWaku[parts[0]];
        const c2 = courseOfWaku[parts[1]];
        const c3 = courseOfWaku[parts[2]];
        if (!impl2[wCourse]) impl2[wCourse] = { total: 0 };
        impl2[wCourse][c2] = (impl2[wCourse][c2] || 0) + p;
        impl2[wCourse].total += p;
        if (wCourse === 1) {
          const key = '1-' + c2;
          if (!impl3[key]) impl3[key] = { total: 0 };
          impl3[key][c3] = (impl3[key][c3] || 0) + p;
          impl3[key].total += p;
        }
      }
    }
  }
}

console.log(`index=${indexPath}`);
console.log(`races=${races} skipped=${skipped}`);
console.log(`A=${aNum}/${aDen} (${(aNum / aDen * 100).toFixed(2)}%)`);
console.log(`B=${bNum}/${bDen} (${(bNum / bDen * 100).toFixed(2)}%)`);
console.log(`C=${cNum}/${cDen} (${(cNum / cDen * 100).toFixed(2)}%)`);
console.log(`D=hits ${hits}/${races} (${(hits / races * 100).toFixed(2)}%) cost=${cost} payout=${payout} recovery=${(payout / cost * 100).toFixed(2)}%`);
console.log('--- winner-course shares: model implied vs real ---');
{
  const tot = Object.values(implWin).reduce((s, x) => s + x, 0);
  const rtot = Object.values(realWin).reduce((s, x) => s + x, 0);
  let mae = 0;
  for (let c = 1; c <= 6; c++) {
    const im = implWin[c] / tot, re = realWin[c] / rtot;
    mae += Math.abs(im - re);
    console.log(`  course ${c}: model=${im.toFixed(3)} real=${re.toFixed(3)} diff=${(im - re).toFixed(3)}`);
  }
  console.log(`  MAE=${(mae / 6).toFixed(4)} (trialbase=${trialBaseMode})`);
}
console.log('--- implied 2nd-course dist by winner course (model) ---');
for (const w of [1, 2, 3, 4, 5, 6]) {
  const row = impl2[w];
  if (!row) continue;
  const cells = [];
  for (let c = 1; c <= 6; c++) {
    if (c === w) continue;
    cells.push(`${c}C=${((row[c] || 0) / row.total).toFixed(3)}`);
  }
  console.log(`W${w}: ${cells.join(' ')} (n_mass=${row.total.toFixed(1)})`);
}
console.log('--- implied 3rd-course dist, winner course 1 (model) ---');
for (const key of Object.keys(impl3).sort()) {
  const row = impl3[key];
  const cells = [];
  for (let c = 1; c <= 6; c++) {
    if (key === '1-' + c) continue;
    if (c === 1) continue;
    cells.push(`${c}C=${((row[c] || 0) / row.total).toFixed(3)}`);
  }
  console.log(`${key}: ${cells.join(' ')} (n_mass=${row.total.toFixed(1)})`);
}
