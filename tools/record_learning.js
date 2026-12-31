#!/usr/bin/env node
/**
 * tools/record_learning.js — 学習の自動追記（BoatRaceSim）
 *
 * 22:00 JST の results ジョブの後に回す。その日の data/races_today_*.json
 * （出走表＋展示＋結果が入ったもの）を読み、各レースについてアプリの
 * シミュエンジンをそのまま使って買い目を再計算し、実際の 3連単と
 * 照合して的中/ハズレ＋払戻を data/boat_learning.json に追記する。
 * 通常は 6点（600円）。フォーメーション条件を満たすレースは 8点（800円）
 * で、prediction.formation に formation: true と軸2艇を記録する。
 * cost は買い目の合計（600 または 800）を使う。
 * 厳選（2026-12-25・試験導入）：同じシムで mode 'mochi' の買い目も計算し、
 * 同一レコードの prediction.mochi に残す（tier・買う/見送り・点数・掛け金・
 * コスト・買い目）。別レコード化はしない（既存集計を壊すため）。
 * summary には mochi の累計（買ったレース数・的中率・回収率）も入る。
 *
 * 使い方:
 *   node tools/record_learning.js [--date YYYY-MM-DD] [--data-dir data]
 *     [--learning data/boat_learning.json] [--venues data/venues.json]
 *     [--index index.html] [--dry-run]
 *   --date を省略すると当日（JST）。--dry-run は書き込まずに内容だけ表示する。
 *
 * 設計上の決定（OPERATIONS.md §5 も参照）:
 * - エンジンは index.html の SIM_ENGINE_START〜SIM_ENGINE_END ブロックを
 *   そのまま読み込んで使う（Python への移植・再実装はしない）。
 *   シードと試行回数はアプリと同じ（defaultSeed(date, rno)・10,000回）。
 *   これにより、記録される買い目はアプリに出ていたものと一致する。
 * - 逃げ率の基準は venues.json の場別1コース勝率。アプリの
 *   venueEscapeBase() と同じ判定（races_n >= 100 の場合のみ採用し、
 *   それ以外は丸亀基準 0.56 にフォールバックする）。
 * - 前走フラグ（prev_inside_win / prev_big_payout / night_temp_drop）は
 *   レースファイルの値をそのまま使う。22:00 の results ジョブが実際の
 *   結果から再計算した値であり、M1 の 9レコードもこの値で生成されている
 *   （12/15 丸亀 9R で買い目が M1 と完全一致することを確認済み）。
 *   日中の表示は 07:00 の既定値（全て false）のままなので、表示と
 *   記録が食い違うレースが稀にある（12/15 3R がその例）。学習は
 *   「設計どおりの正しい入力でのモデルの振る舞い」を記録するものとし、
 *   日中のフラグ更新の遅れは別途の改善項目とする（ポーリングが
 *   フラグを再計算しないため）。
 * - (date, jcd, rno) で重複排除する。結果が無いレースは飛ばす
 *   （でっち上げない）。展示が無いレースはアプリと同じく中立で計算する。
 * - 負け方の分類（loss_type）はレコード自身のフィールドから導く。
 *   定義は OPERATIONS.md §5 を参照。
 * - summary は全レコードから毎回再計算する（全体＋場別＋決まり手別＋
 *   番組種別別＋負け方別）。既存レコードには触らない（M1 の calibration_note 等は残る）。
 */

'use strict';
const fs = require('fs');
const path = require('path');

const N_TRIALS = 10000;
// 1レースあたりのコストは買い目の合計（通常 600円・フォーメーション 800円）で、
// buildRecord で bets.total を使う。summary は各レコードの cost を合計する。
const MIN_VENUE_RACES = 100;
const FALLBACK_ESCAPE_BASE = 0.56;

// 負け方の分類。定義は OPERATIONS.md §5。
const LOSS_HIT = '的中';
const LOSS_WINNER_LONGSHOT = '勝ち馬が予想外';
const LOSS_AXIS_WIN_LEGS_MISS = '軸1着・ヒモ外れ';
const LOSS_AXIS_PLACED_NO_WIN = '軸は絡んだが勝てず';
const LOSS_AXIS_OUT = '軸が飛んだ';

// 番組種別（2026-12-31・P2・9番）：race.grade（出走表タイトル由来）を
// 集計用の5区分＋不明に正規化する。「（進入固定）」は種別ではないので
// 除く。「予選・企画」は企画に寄せる（結果ページ側の分類「企画」と
// 同じ意味）。「準優勝戦」は「優勝戦」を部分文字列に含むため、準優の
// 判定を先にする――フェッチャー側の grade_from_title も同じ順序に
// 直してある（2026-12-31以前の記録は準優勝戦が優勝戦に誤分類された
// まま残るため、過去分の by_program は Open API subtitle との照合で
// 別途集計した。詳細は boatrace-program-distinction-2026-12-31.md）。
function normalizeProgram(grade) {
  const g = String(grade || '').replace(/（進入固定）/g, '');
  if (g.includes('準優勝戦') || g.includes('準優')) return '準優勝戦';
  if (g.includes('優勝戦')) return '優勝戦';
  if (g.startsWith('予選選抜')) return '予選選抜';
  // 「予選・企画」は「予選」から始まるため、企画の判定を先にする。
  if (g === '企画' || g.startsWith('予選・企画')) return '企画';
  if (g.startsWith('予選')) return '予選';
  return '不明';
}

function parseArgs(argv) {
  const args = { date: null, dataDir: 'data', learning: 'data/boat_learning.json',
    venues: 'data/venues.json', index: 'index.html', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') args.date = argv[++i];
    else if (a === '--data-dir') args.dataDir = argv[++i];
    else if (a === '--learning') args.learning = argv[++i];
    else if (a === '--venues') args.venues = argv[++i];
    else if (a === '--index') args.index = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else { console.error(`unknown arg: ${a}`); process.exit(2); }
  }
  return args;
}

function todayJst() {
  const now = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function round4(x) {
  return Math.round(x * 10000) / 10000;
}

// index.html からシムエンジンをそのまま読み込む。DOM には触らない。
function loadEngine(indexPath) {
  const html = fs.readFileSync(indexPath, 'utf8');
  const m = html.match(/\/\*__SIM_ENGINE_START__\*\/([\s\S]*?)\/\*__SIM_ENGINE_END__\*\//);
  if (!m) throw new Error(`sim engine block not found in ${indexPath}`);
  const factory = new Function(m[1] +
    '; return { simulateRace, generateBets, defaultSeed, computeConfidence,' +
    ' formationMetrics, trialBaseForJcd,' +
    ' setBase: function (v) { VENUE_ESCAPE_BASE = v; },' +
    ' setTrialBase: function (v) { VENUE_TRIAL_BASE = v; } };');
  return factory();
}

// アプリの venueEscapeBase() と同じ判定（index.html）。
function venueEscapeBase(jcd, venues) {
  const v = (venues || []).find(x => x.jcd === jcd);
  const rate = v && v.course && v.course['1'] ? v.course['1'].win_rate : null;
  if (v && typeof rate === 'number' && (v.races_n || 0) >= MIN_VENUE_RACES) {
    return { base: rate, fromVenues: true };
  }
  return { base: FALLBACK_ESCAPE_BASE, fromVenues: false };
}

// アプリの venueTrialBase() と同じ判定（index.html）。venues.json の
// trial_base が優先、無ければエンジンの2年分テーブル、無ければ全国値。
// engine.trialBaseForJcd はエンジンブロック由来（無い古いエンジンでは null）。
function venueTrialBase(jcd, venues, engine) {
  const v = (venues || []).find(x => x.jcd === jcd);
  const w = v && v.trial_base && v.trial_base.weights;
  if (v && w && (v.races_n || 0) >= MIN_VENUE_RACES) {
    return { 1: w['1'], 2: w['2'], 3: w['3'], 4: w['4'], 5: w['5'], 6: w['6'] };
  }
  if (engine && typeof engine.trialBaseForJcd === 'function') {
    return engine.trialBaseForJcd(jcd);
  }
  return null;
}

function weather6(w) {
  const x = w || {};
  return { condition: x.condition ?? null, temp: x.temp ?? null,
    water_temp: x.water_temp ?? null, wave: x.wave ?? null,
    wind_dir: x.wind_dir ?? null, wind_speed: x.wind_speed ?? null,
    // 風向分類（2026-12-22）：boatcast TSVの「（向い風）」「（追い風）」ラベル由来。
    // 較正レビューで風向補正の再集計をするため記録する。無ければ null。
    wind_class: x.wind_class ?? null };
}

function classifyLoss(winProb, finish, hit) {
  if (hit) return LOSS_HIT;
  // 軸＝1着率1位の枠。勝ち馬の予測順位。
  let axis = '1';
  for (const k of ['2', '3', '4', '5', '6']) {
    if (winProb[k] > winProb[axis]) axis = k;
  }
  const winner = String(finish[0]);
  const ranked = ['1', '2', '3', '4', '5', '6']
    .sort((a, b) => winProb[b] - winProb[a]);
  const winnerRank = ranked.indexOf(winner) + 1;
  if (winnerRank >= 4) return LOSS_WINNER_LONGSHOT;
  if (winner === axis) return LOSS_AXIS_WIN_LEGS_MISS;
  if (finish.slice(0, 3).includes(Number(axis))) return LOSS_AXIS_PLACED_NO_WIN;
  return LOSS_AXIS_OUT;
}

function isValidResult(res) {
  if (!res || !Array.isArray(res.finish) || res.finish.length !== 6) return false;
  if (JSON.stringify([...res.finish].sort((a, b) => a - b)) !== '[1,2,3,4,5,6]') return false;
  if (typeof res.trifecta !== 'string' || !res.trifecta) return false;
  if (typeof res.payout !== 'number' || res.payout <= 0) return false;
  return true;
}

function buildRecord(engine, race, venue, dateStr, baseInfo) {
  const seed = engine.defaultSeed(dateStr, race.rno);
  const sim = engine.simulateRace(race, N_TRIALS, seed);
  // 買い目の並べ替えモード（2026-12-22）：既定を確率順に切り替えたため
  // mode 'prob' を明示的に渡す（将来の既定変更に左右されないため）。
  const bets = engine.generateBets(race, sim, 'prob');
  // 本命信頼度（2026-12-18）：後日の分析でグレード別の的中率を検証できるよう記録する。
  const conf = engine.computeConfidence(sim);
  // フォーメーションの軸2艇の順序ペア確率合計 pairSum（2026-12-22）：
  // 発動の有無にかかわらず全レース分を記録する。次回レビューで本命信頼度の
  // pairSum 軸での再設計とフォーメーション条件の再検証に使う。
  // formationMetrics が無い古いエンジンでは null。
  const fm = (typeof engine.formationMetrics === 'function')
    ? engine.formationMetrics(sim) : null;
  const pairSum = fm ? round4(fm.pairSum) : null;
  // 展示ST（2026-12-22）：各艇の展示スタートタイミングと1号艇−2号艇のST差。
  // 風向補正とST差lookupの再集計の材料にする。無ければ null。
  const exhSt = {};
  for (const w of ['1', '2', '3', '4', '5', '6']) {
    const b = race.boats.find(x => String(x.waku) === w) || {};
    exhSt[w] = (typeof b.exhibition_st === 'number') ? round4(b.exhibition_st) : null;
  }
  const stDiff12 = (exhSt['1'] != null && exhSt['2'] != null)
    ? round4(exhSt['1'] - exhSt['2']) : null;
  const windClass = (race.weather && race.weather.wind_class) || null;
  // オリジナル展示（2026-12-31・P1）：boatcast bc_oriten の項目名・値を
  // そのまま記録する。スコア化はしない。無い場・計測できなかったレース・
  // 未取得のレースは status/items/boats が null のまま。項目は場によって
  // 違う（桐生は半周ラップ／まわり足／直線、多くは一周／まわり足／直線、
  // 住之江・徳山は一周／まわり足の2項目）ため、項目名をキーにして残す。
  const oritenItems = Array.isArray(race.oriten_items) ? race.oriten_items : null;
  const oritenStatus = race.oriten_status || null;
  const oritenByWaku = {};
  for (const w of ['1', '2', '3', '4', '5', '6']) {
    const b = race.boats.find(x => String(x.waku) === w) || {};
    if (b.oriten && typeof b.oriten === 'object') {
      const vals = {};
      for (const k of Object.keys(b.oriten)) {
        vals[k] = (typeof b.oriten[k] === 'number') ? round4(b.oriten[k]) : null;
      }
      oritenByWaku[w] = vals;
    } else {
      oritenByWaku[w] = null;
    }
  }
  const res = race.result;
  const hit = bets.bets.some(b => b.combo === res.trifecta);
  // オッズ乖離（2026-12-31・P2）：generateBets は各買い目に odds・ev
  // （期待値 = 確率 × オッズ）を付けているのに、記録側が expected: null を
  // ハードコードして捨てていたのが原因。オッズと期待値をそのまま残す。
  // 乖離の定義：市場含意確率 q = 1/odds、シム確率 p、EV = p/q。
  // EV>1 はシムが市場より高く見積もっている買い目。記録だけ。買い目への
  // 反映はしない。オッズは締切60分前〜締切のスナップショット（締切後は
  // 更新されないため、22:00時点の値が締切直前の市場そのもの）。
  const oddsUpdatedAt = (race.odds && race.odds.updated_at) || null;
  const betEvs = bets.bets
    .map(b => (typeof b.ev === 'number' ? b.ev : null))
    .filter(v => v != null);
  const logEvs = betEvs.filter(v => v > 0);
  const oddsDivergence = {
    bets_with_odds: betEvs.length,
    odds_updated_at: oddsUpdatedAt,
    mean_ev: betEvs.length
      ? round4(betEvs.reduce((s, v) => s + v, 0) / betEvs.length) : null,
    max_ev: betEvs.length ? round4(Math.max.apply(null, betEvs)) : null,
    // log乖離 d = ln(p/q) = ln(EV) の平均。EV の幾何平均に相当。
    mean_log_div: logEvs.length
      ? round4(logEvs.reduce((s, v) => s + Math.log(v), 0) / logEvs.length) : null,
  };
  // 厳選（2026-12-25・試験導入）：同じシムで mode 'mochi' の買い目も計算する。
  // tier: 'formation'（8点）/ 'prob6'（6点）/ 'skip'（見送り）。
  const mochiBets = engine.generateBets(race, sim, 'mochi');
  const mochiTier = mochiBets.formation ? 'formation' : (mochiBets.skip ? 'skip' : 'prob6');
  const mochiHit = !mochiBets.skip && mochiBets.bets.some(b => b.combo === res.trifecta);
  const winProb = {};
  const quinProb = {};
  const trioProb = {};
  for (const w of ['1', '2', '3', '4', '5', '6']) {
    winProb[w] = round4(sim.probs[w].win);
    quinProb[w] = round4(sim.probs[w].quinella);
    trioProb[w] = round4(sim.probs[w].trio);
  }
  const scenario = {};
  for (const k of Object.keys(sim.scenario)) scenario[k] = round4(sim.scenario[k]);
  const weather = weather6(race.weather);
  const baseTxt = (baseInfo.base * 100).toFixed(1).replace(/\.0$/, '');
  // 1号艇の強さ（較正レビューで逃げ率の写像を見るための帯分けに使う）。
  // M1 レコードには無いため、無ければ較正側で「不明」に寄せる。
  const boat1 = race.boats.find(b => b.waku === 1) || {};
  const boat1Info = {
    motor_quinella: boat1.motor_quinella ?? null,
    win_rate: boat1.win_rate ?? null,
    score: sim.scores[1] ? round4(sim.scores[1].total) : null,
  };
  return {
    date: dateStr,
    jcd: venue.jcd,
    venue: venue.name,
    title: venue.title || '',
    rno: race.rno,
    grade: race.grade || '',
    // 番組種別（2026-12-31・P2・9番）：grade を正規化したもの。grade は
    // そのまま残す（後方互換）。summary.by_program の集計キーになる。
    program: normalizeProgram(race.grade),
    deadline: race.deadline || '',
    data_source: 'auto',
    prediction: {
      engine: `sim v0（tools/record_learning.js。index.html のエンジンをそのまま使用。` +
        `逃げ率基準 ${venue.name}${baseTxt}%${baseInfo.fromVenues ? '' : '（n<100 のため丸亀基準）'}）`,
      seed: seed,
      trials: N_TRIALS,
      // 買い目の並べ替えモード（Gemini監修 2026-12-18：学習記録にモードを
      // 記録し、後日の分析で「どのモードの買い目か」が分かるようにする）。
      // 2026-12-22の較正レビューで既定を確率順に切り替えたため 'prob' を
      // 明示的に渡す。EV順は2026-12-25にトグルから外れた。学習記録は確率順で
      // 取り、厳選は下の prediction.mochi に記録する。
      mode: bets.mode || 'prob',
      // 本命信頼度（2026-12-18）：top3sum・1号艇1着率・グレード。後日の分析で
      // グレード別の的中率を検証する。しきい値は333レースで較正（OPERATIONS.md §6）。
      confidence: { top3sum: round4(conf.top3sum), boat1win: round4(conf.boat1win),
        grade: conf.grade },
      // フォーメーションの軸2艇の順序ペア確率合計（2026-12-22）：発動の有無に
      // かかわらず全レース分。次回レビューで本命信頼度の pairSum 軸での再設計と
      // フォーメーション条件の再検証に使う。発動したレースは formation にも残る。
      pairSum: pairSum,
      // 風向分類（2026-12-22）：boatcast TSVラベル由来。風向補正の再集計用。
      wind_class: windClass,
      // 展示ST（2026-12-22）：各艇の展示スタートタイミングと1号艇−2号艇のST差。
      // ST差lookupの再集計用。展示が無い艇は null。
      exhibition_st: exhSt,
      st_diff_12: stDiff12,
      // オリジナル展示（2026-12-31・P1）：boatcast bc_oriten の項目名・値。
      // status "1"＝計測あり、"2"＝計測できず、null＝無い場・未取得。
      // スコア化はしない。相関を測ってから次のステップで検討する。
      oriten: { status: oritenStatus, items: oritenItems, boats: oritenByWaku },
      // フォーメーション（2026-12-18）：条件を満たしたレースは prediction に
      // formation: true と軸2艇・確率合計・順序比を記録する。満たさない
      // レースは formation: false。合計金額は total（600 または 800）。
      formation: bets.formation
        ? { formation: true, axis: bets.formation.axis,
            pairSum: round4(bets.formation.pairSum), ratio: round4(bets.formation.ratio) }
        : { formation: false },
      // 厳選（2026-12-25・試験導入）：mode 'mochi' の買い目を同一レコードに
      // 記録する。tier: 'formation'（8点）/ 'prob6'（6点）/ 'skip'（見送り）。
      // 掛け金は100円/点フラット。見送りは cost 0・bets []・skip_reason 付き。
      mochi: {
        tier: mochiTier,
        buy: !mochiBets.skip,
        points: mochiBets.bets.length,
        stake: 100,
        cost: mochiBets.total,
        bets: mochiBets.bets.map(b => b.combo),
        skip_reason: mochiBets.skip ? (mochiBets.skipReason || null) : null,
        hit: mochiHit,
        payout_received: mochiHit ? res.payout : 0,
      },
      win_prob: winProb,
      quinella_prob: quinProb,
      trio_prob: trioProb,
      escape_rate: round4(sim.escapeRate),
      scenario: scenario,
      bets: bets.bets.map(b => ({ combo: b.combo, prob: round4(b.prob),
        odds: (typeof b.odds === 'number' ? round4(b.odds) : null),
        expected: (typeof b.ev === 'number' ? round4(b.ev) : null),
        adjusted: !!b.adjusted })),
      // オッズ乖離（2026-12-31・P2）：買い目ごとの EV とレース単位の要約。
      // 乖離と的中率・回収率の関係は別途集計した（2026-12-31の分析ファイル
      // 参照）。買い目への反映はしない。
      odds_divergence: oddsDivergence,
      total: bets.total,
      weather_input: weather,
      boat1: boat1Info,
    },
    result: {
      finish: res.finish,
      trifecta: res.trifecta,
      payout: res.payout,
      kimarite: res.kimarite ?? null,
      // 本番ST（2026-12-31）：Open API 経路の race.result.start_times
      //（艇番順のリスト、ST 無しの艇は null）をそのまま残す。無い場合は null。
      // ST サンプリングの較正材料にする。過去分は後入れしない。
      start_times: (Array.isArray(res.start_times) ? res.start_times : null),
      weather: weather,
      source: 'boatrace.jp 公式結果ページ',
    },
    hit: hit,
    cost: bets.total,
    payout_received: hit ? res.payout : 0,
    loss_type: classifyLoss(winProb, res.finish, hit),
  };
}

function recomputeSummary(records) {
  const n = records.length;
  const hits = records.filter(r => r.hit).length;
  const totalCost = records.reduce((s, r) => s + (r.cost || 0), 0);
  const totalPayout = records.reduce((s, r) => s + (r.payout_received || 0), 0);
  let c1Win = 0;
  let c1PredSum = 0;
  const byVenue = {};
  const byKimarite = {};
  const byProgram = {};
  const lossTypes = {};
  for (const r of records) {
    if (r.result && r.result.finish && r.result.finish[0] === 1) c1Win++;
    if (r.prediction && r.prediction.win_prob) {
      c1PredSum += r.prediction.win_prob['1'] || 0;
    }
    // 番組種別別（2026-12-31・P2・9番）：program が無い古いレコードは
    // grade から正規化して寄せる（過去分の誤分類は直らないが、区分が
    // 付かないよりはまし。過去分の正しい集計は Open API 照合の分析
    // ファイルを参照）。
    const prog = r.program || normalizeProgram(r.grade || '');
    const bp = byProgram[prog] || (byProgram[prog] = { races: 0, hits: 0,
      total_cost: 0, total_payout: 0, course1_win: 0,
      mochi_bought: 0, mochi_hits: 0, mochi_cost: 0, mochi_payout: 0 });
    bp.races++;
    if (r.hit) bp.hits++;
    bp.total_cost += r.cost || 0;
    bp.total_payout += r.payout_received || 0;
    if (r.result && r.result.finish && r.result.finish[0] === 1) bp.course1_win++;
    const mm = r.prediction && r.prediction.mochi;
    if (mm && mm.buy) {
      bp.mochi_bought++;
      if (mm.hit) bp.mochi_hits++;
      bp.mochi_cost += mm.cost || 0;
      bp.mochi_payout += mm.payout_received || 0;
    }
    const jcd = r.jcd;
    const bv = byVenue[jcd] || (byVenue[jcd] = { venue: r.venue, races: 0, hits: 0,
      total_cost: 0, total_payout: 0, loss_types: {} });
    bv.races++;
    if (r.hit) bv.hits++;
    bv.total_cost += r.cost || 0;
    bv.total_payout += r.payout_received || 0;
    bv.loss_types[r.loss_type || '不明'] = (bv.loss_types[r.loss_type || '不明'] || 0) + 1;
    const km = (r.result && r.result.kimarite) || '不明';
    const bk = byKimarite[km] || (byKimarite[km] = { races: 0, hits: 0 });
    bk.races++;
    if (r.hit) bk.hits++;
    lossTypes[r.loss_type || '不明'] = (lossTypes[r.loss_type || '不明'] || 0) + 1;
  }
  for (const jcd of Object.keys(byVenue)) {
    const bv = byVenue[jcd];
    bv.hit_rate = bv.races ? round4(bv.hits / bv.races) : 0;
    bv.recovery_rate = bv.total_cost ? round4(bv.total_payout / bv.total_cost) : 0;
  }
  for (const km of Object.keys(byKimarite)) {
    const bk = byKimarite[km];
    bk.hit_rate = bk.races ? round4(bk.hits / bk.races) : 0;
  }
  for (const prog of Object.keys(byProgram)) {
    const bp = byProgram[prog];
    bp.hit_rate = bp.races ? round4(bp.hits / bp.races) : 0;
    bp.recovery_rate = bp.total_cost ? round4(bp.total_payout / bp.total_cost) : 0;
    bp.course1_win_rate = bp.races ? round4(bp.course1_win / bp.races) : 0;
    bp.mochi = {
      bought: bp.mochi_bought,
      hits: bp.mochi_hits,
      hit_rate: bp.mochi_bought ? round4(bp.mochi_hits / bp.mochi_bought) : 0,
      total_cost: bp.mochi_cost,
      total_payout: bp.mochi_payout,
      recovery_rate: bp.mochi_cost ? round4(bp.mochi_payout / bp.mochi_cost) : 0,
    };
    delete bp.mochi_bought;
    delete bp.mochi_hits;
    delete bp.mochi_cost;
    delete bp.mochi_payout;
  }
  // 厳選の累計（2026-12-25・試験導入）：prediction.mochi があるレコードだけ
  // 集計する。導入前のレコードには無いため、records は「厳選を記録した
  // レコード数」で、bought が実際に買ったレース数。
  const mochiRecs = records.filter(r => r.prediction && r.prediction.mochi);
  const mochiBought = mochiRecs.filter(r => r.prediction.mochi.buy);
  const mochiHits = mochiBought.filter(r => r.prediction.mochi.hit).length;
  const mochiCost = mochiBought.reduce((s, r) => s + (r.prediction.mochi.cost || 0), 0);
  const mochiPayout = mochiBought.reduce((s, r) => s + (r.prediction.mochi.payout_received || 0), 0);
  const mochi = mochiRecs.length ? {
    records: mochiRecs.length,
    bought: mochiBought.length,
    hits: mochiHits,
    hit_rate: mochiBought.length ? round4(mochiHits / mochiBought.length) : 0,
    total_cost: mochiCost,
    total_payout: mochiPayout,
    recovery_rate: mochiCost ? round4(mochiPayout / mochiCost) : 0,
  } : null;
  const marugame = byVenue['15'] ? byVenue['15'].races : 0;
  const note = n < 1000
    ? `n=${n} のため較正には不十分。目標は丸亀300レース（現在${marugame}）・全場1,000レース。` +
      `回収率${totalCost ? (totalPayout / totalCost * 100).toFixed(1) : '—'}%は tiny sample のため期待値ではない。` +
      `1コース実績勝率 ${n ? c1Win + '/' + n : '—'}（${n ? (c1Win / n * 100).toFixed(1) : '—'}%）に対し` +
      `予測1着率の平均は約${n ? (c1PredSum / n * 100).toFixed(1) : '—'}%。`
    : `n=${n}。較正レビューの対象（丸亀300レース・全場1,000レースのどちらか早い方に到達）。`;
  return {
    races: n,
    hits: hits,
    hit_rate: n ? round4(hits / n) : 0,
    total_cost: totalCost,
    total_payout: totalPayout,
    recovery_rate: totalCost ? round4(totalPayout / totalCost) : 0,
    course1_win_actual: c1Win,
    course1_win_rate_actual: n ? round4(c1Win / n) : 0,
    course1_win_prob_pred_mean: n ? round4(c1PredSum / n) : 0,
    by_venue: byVenue,
    by_kimarite: byKimarite,
    by_program: byProgram,
    loss_types: lossTypes,
    mochi: mochi,
    note: note,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dateStr = args.date || todayJst();
  const root = process.cwd();
  const engine = loadEngine(path.resolve(root, args.index));
  let venues = [];
  try {
    const vj = JSON.parse(fs.readFileSync(path.resolve(root, args.venues), 'utf8'));
    venues = vj.venues || [];
  } catch (e) {
    console.warn(`venues.json が読めないため逃げ率基準は全場 0.56: ${e.message}`);
  }
  let learning;
  try {
    learning = JSON.parse(fs.readFileSync(path.resolve(root, args.learning), 'utf8'));
  } catch (e) {
    learning = { version: 1, records: [], summary: null };
  }
  if (!Array.isArray(learning.records)) learning.records = [];
  const seen = new Set(learning.records.map(r => `${r.date}|${r.jcd}|${r.rno}`));

  const dataDir = path.resolve(root, args.dataDir);
  const files = fs.readdirSync(dataDir)
    .filter(f => /^races_today_\d{2}\.json$/.test(f))
    .sort();
  let added = 0;
  let skippedNoResult = 0;
  let skippedDup = 0;
  const perVenue = {};
  for (const file of files) {
    const venueData = JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8'));
    if (venueData.date !== dateStr) continue;
    const venue = venueData.venue || {};
    const jcd = venue.jcd || file.match(/races_today_(\d{2})\.json/)[1];
    const baseInfo = venueEscapeBase(jcd, venues);
    engine.setBase(baseInfo.base);
    const tb = venueTrialBase(jcd, venues, engine);
    if (tb) engine.setTrialBase(tb);
    for (const race of venueData.races || []) {
      if (!isValidResult(race.result)) { skippedNoResult++; continue; }
      const key = `${dateStr}|${jcd}|${race.rno}`;
      if (seen.has(key)) { skippedDup++; continue; }
      const rec = buildRecord(engine, race, venue, dateStr, baseInfo);
      learning.records.push(rec);
      seen.add(key);
      added++;
      perVenue[jcd] = (perVenue[jcd] || 0) + 1;
    }
  }
  learning.summary = recomputeSummary(learning.records);
  if (!args.dryRun && added > 0) {
    const outPath = path.resolve(root, args.learning);
    const tmp = outPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(learning, null, 2) + '\n');
    fs.renameSync(tmp, outPath);
  }
  console.log(`date=${dateStr} added=${added} skipped_dup=${skippedDup} ` +
    `skipped_no_result=${skippedNoResult} total_records=${learning.records.length}`);
  console.log(`per_venue_added=${JSON.stringify(perVenue)}`);
  console.log(`summary: races=${learning.summary.races} hits=${learning.summary.hits} ` +
    `hit_rate=${learning.summary.hit_rate} recovery=${learning.summary.recovery_rate}`);
  console.log(`by_venue=${JSON.stringify(learning.summary.by_venue)}`);
  console.log(`by_kimarite=${JSON.stringify(learning.summary.by_kimarite)}`);
  console.log(`loss_types=${JSON.stringify(learning.summary.loss_types)}`);
  if (args.dryRun) console.log('(dry-run: 書き込んでいない)');
  return 0;
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (e) {
    console.error(e.stack || e.message);
    process.exit(1);
  }
}

module.exports = { classifyLoss, recomputeSummary, venueEscapeBase, isValidResult, buildRecord, normalizeProgram };
