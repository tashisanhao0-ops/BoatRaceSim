#!/usr/bin/env node
/**
 * tools/test_chat.js — 「もちに聞く」AIチャット（共有キー方式）のテスト。
 *
 * 使い方: node tools/test_chat.js
 *   repo ルート（~/workspace/boat-sim）から実行すること。
 *
 * 検証すること:
 *  C1 buildRaceChatContext：場・R・締切・全艇のデータ・シム確率・
 *     買い目（確率・オッズ・EV）・フォーメーション・本命信頼度・
 *     結果（ある場合）が入ること。
 *  C2 cutBoatInfo：買い目に入らなかった艇のうち最上位の艇を返すこと
 *     （徳山9Rの例：5号艇・最上位 5-3-6・7番手・6番手は 2-6-3）。
 *     全艇が買い目に入っているときは null。
 *  C3 betPickReasons：各買い目に1着率・2連対率・3連対率・スコア・
 *     展示STの理由が付くこと。
 *  C4 あらかじめ学習させる知識（MOCHI_KNOWLEDGE）が文脈に入ること
 *     （確率順vsEV順、A崩壊、フォーメーション条件、差し5.7%、
 *     徳山62.4%、△の意味、04:00切り替わり）。
 *  C5 buildLearningChatContext：通算成績と80倍以上の的中5回が出ること。
 *  C6 buildTodayChatContext：今日の確定レース数・的中・回収率が出ること。
 *     確定レースが無ければ「まだ集計できない」。
 *  C7 localChatReply の定型回答：買い目の理由／艇について／切った理由／
 *     今日の調子／80倍以上／この場の成績／本命信頼度／△って何？／
 *     結果／不明な質問（上位買い目の要約）。データが無ければ正直に言う。
 *  C8 suggestChatQuestions：レース文脈があるときは切った艇の番号が
 *     実データで埋まること。レースが無ければ汎用チップだけ。
 *  C9 askMochiChat：プロキシ成功時はプロキシ回答。fetch失敗・
 *     429（無料枠切れ）・その他エラーのときはローカル回答に切り替わり、
 *     無言・空返答にならないこと。429時は分かりやすい文言が付くこと。
 *  C10 MOCHI_CHAT_URL が 'https://boatrace-ai-proxy.vercel.app/api/chat'。
 *  C11 △判定 isUnderEv100：表示値の確率（%の数字）× オッズ < 100。
 *     17.1×5.0 → △、17.1×6.0 → なし、ちょうど100 → なし、
 *     EV 0.99 → △、EV 1.00 → なし、EV 1.01 → なし、オッズ無し → なし。
 *  C12 api/chat.js（Vercelプロキシ）：GET ヘルスチェック、POST の
 *     バリデーション（空・長すぎ）、キー未設定時の config エラー、
 *     Flash 429 → Lite へのフォールバック、全部429 → quota エラー、
 *     CORS ヘッダー、OPTIONS 204。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const chatBlock = html.match(/\/\*__MOCHI_CHAT_START__\*\/([\s\S]*?)\/\*__MOCHI_CHAT_END__\*\//);
if (!chatBlock) throw new Error('mochi chat block not found in index.html');
function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('function not found: ' + name);
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces: ' + name);
}
const underEvFn = extractFunction(html, 'isUnderEv100');
const chat = new Function(chatBlock[1] + '\n' + underEvFn + '\n' +
  '; return { MOCHI_CHAT_URL, MOCHI_QUOTA_MSG, MOCHI_KNOWLEDGE, cutBoatInfo,' +
  ' cutBoatInfoFor, cutReasonText,' +
  ' betPickReasons, buildRaceChatContext, buildLearningChatContext,' +
  ' buildTodayChatContext, bigHitsOf, findMentionedBoat, localChatReply,' +
  ' askMochiChat, suggestChatQuestions, isUnderEv100 };')();
const chatHandler = require(path.join(ROOT, 'api/chat.js'));

// ---- フィクスチャ：徳山9R（2026-12-23）の実データに近い合成データ ----
// 買い目（確率順・上位6点）は 1-3-6 / 1-6-3 / 3-6-1 / 2-3-6 / 4-3-6 / 2-6-3。
// 5号艇はどの買い目にも入らず、最上位の組み合わせ 5-3-6 は 3.98% で7番手。
function synthRace() {
  return {
    rno: 9, grade: '一般', deadline: '12:37', entry: [1, 2, 3, 4, 5, 6],
    fixed_entry: false,
    weather: { condition: '晴', temp: 13, wind_speed: 1, wind_dir: '南東', wave: 1 },
    boats: [
      { waku: 1, name: '小林京平', grade: 'B1', win_rate: 6.21, local_win_rate: 3.87, motor_quinella: 25.5, boat_quinella: 10.53, avg_st: 0.18, exhibition_time: 6.77, exhibition_st: 0.11 },
      { waku: 2, name: '松下誉士', grade: 'B1', win_rate: 4.22, local_win_rate: 3.81, motor_quinella: 36.36, boat_quinella: 33.33, avg_st: 0.19, exhibition_time: 6.84, exhibition_st: 0.09 },
      { waku: 3, name: '植田太一', grade: 'A2', win_rate: 5.9, local_win_rate: 5.95, motor_quinella: 36.46, boat_quinella: 50.0, avg_st: 0.16, exhibition_time: 6.79, exhibition_st: 0.01 },
      { waku: 4, name: '福島陽子', grade: 'B1', win_rate: 3.84, local_win_rate: 4.68, motor_quinella: 31.93, boat_quinella: 16.0, avg_st: 0.19, exhibition_time: 6.84, exhibition_st: 0.11 },
      { waku: 5, name: '伊藤喜智', grade: 'A2', win_rate: 5.27, local_win_rate: 4.89, motor_quinella: 32.89, boat_quinella: 44.83, avg_st: 0.18, exhibition_time: 6.88, exhibition_st: 0.12 },
      { waku: 6, name: '中山雄太', grade: 'B2', win_rate: 5.01, local_win_rate: 6.55, motor_quinella: 36.24, boat_quinella: 34.78, avg_st: 0.13, exhibition_time: 6.84, exhibition_st: 0.05 },
    ],
    result: null,
  };
}
function synthSim() {
  const trifecta = {
    '1-3-6': 0.30, '1-6-3': 0.17, '3-6-1': 0.12, '2-3-6': 0.075,
    '4-3-6': 0.064, '2-6-3': 0.041, '5-3-6': 0.0398,
  };
  // 残りを他の組み合わせに薄く振る（合計が1に近づくよう）。
  const keys = [];
  for (const a of ['1', '2', '3', '4', '5', '6'])
    for (const b of ['1', '2', '3', '4', '5', '6']) {
      if (b === a) continue;
      for (const c of ['1', '2', '3', '4', '5', '6']) {
        if (c === a || c === b) continue;
        const k = a + '-' + b + '-' + c;
        if (!trifecta[k]) keys.push(k);
      }
    }
  keys.forEach(k => { trifecta[k] = 0.2 / keys.length; });
  const probs = {
    1: { win: 0.479, quinella: 0.494, trio: 0.657 },
    2: { win: 0.127, quinella: 0.128, trio: 0.161 },
    3: { win: 0.190, quinella: 0.715, trio: 0.988 },
    4: { win: 0.111, quinella: 0.111, trio: 0.119 },
    5: { win: 0.068, quinella: 0.069, trio: 0.102 },
    6: { win: 0.025, quinella: 0.483, trio: 0.974 },
  };
  const scores = {
    1: { total: 78.68 }, 2: { total: 73.12 }, 3: { total: 98.40 },
    4: { total: 69.08 }, 5: { total: 73.64 }, 6: { total: 95.24 },
  };
  return { trifecta: trifecta, probs: probs, scores: scores, escapeRate: 0.48,
    scenario: { escape: 0.48, course2: 0.128, course3: 0.189, course4: 0.111, course5: 0.068, course6: 0.024 },
    n: 10000 };
}
function synthBets() {
  const odds = { '1-3-6': 10.6, '1-6-3': 52.1, '3-6-1': 94.4, '2-3-6': 291.6, '4-3-6': 1017.0, '2-6-3': 733.3 };
  const probs = { '1-3-6': 0.30, '1-6-3': 0.17, '3-6-1': 0.12, '2-3-6': 0.075, '4-3-6': 0.064, '2-6-3': 0.041 };
  return { bets: Object.keys(probs).map(c => ({ combo: c, prob: probs[c], odds: odds[c], ev: probs[c] * odds[c], adjusted: false })),
    total: 600, evRanked: false, mode: 'prob', formation: null };
}
function synthCtx() {
  const race = synthRace();
  const sim = synthSim();
  const bets = synthBets();
  return { kind: 'race', race: race, sim: sim, bets: bets,
    confidence: { top3sum: 0.64, boat1win: 0.545, grade: 'B' },
    venueName: '徳山', jcd: '18', dateStr: '2026-12-23', title: 'BTS田布施10周年記念',
    learning: learningFixture(), daily: dailyFixture() };
}
// 学習データのフィクスチャ：80倍以上の的中5回は実データ（12/15〜22）。
function learningFixture() {
  return {
    summary: { races: 1084, hits: 194, hit_rate: 0.179, total_cost: 666600,
      total_payout: 398330, recovery_rate: 0.598,
      by_venue: { '18': { venue: '徳山', races: 24, hits: 8, hit_rate: 0.3333, total_cost: 14400, total_payout: 12000, recovery_rate: 0.8333 } } },
    records: [
      { date: '2026-12-17', venue: '浜名湖', rno: 12, hit: true, payout_received: 52050, result: { trifecta: '4-1-3', payout: 52050 } },
      { date: '2026-12-17', venue: '丸亀', rno: 5, hit: true, payout_received: 21750, result: { trifecta: '4-3-6', payout: 21750 } },
      { date: '2026-12-20', venue: '浜名湖', rno: 2, hit: true, payout_received: 13120, result: { trifecta: '2-1-3', payout: 13120 } },
      { date: '2026-12-15', venue: '丸亀', rno: 2, hit: true, payout_received: 12980, result: { trifecta: '1-5-2', payout: 12980 } },
      { date: '2026-12-18', venue: '江戸川', rno: 5, hit: true, payout_received: 8670, result: { trifecta: '1-6-2', payout: 8670 } },
      { date: '2026-12-21', venue: '桐生', rno: 8, hit: false, payout_received: 0, result: { trifecta: '6-3-2', payout: 309170 } },
    ],
  };
}
function dailyFixture() {
  return { rows: [{ jcd: '18', name: '徳山', finished: 7, total: 12, computed: 7, hits: 2, cost: 4200, payout: 36290, done: false, collecting: false }],
    total: { finished: 7, computed: 7, hits: 2, cost: 4200, payout: 36290 }, done: false, collecting: false };
}

let failures = 0;
const checks = [];
function check(name, fn) { checks.push({ name: name, fn: fn }); }
async function runChecks() {
  for (const c of checks) {
    try { await c.fn(); console.log('PASS ' + c.name); }
    catch (e) { failures++; console.log('FAIL ' + c.name + ': ' + e.message); }
  }
  console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURES');
  process.exit(failures === 0 ? 0 : 1);
}

// ---- C1: レース文脈 ----
check('C1-1 レース文脈に場・R・締切・全艇・シム・買い目が入る', () => {
  const ctx = synthCtx();
  const t = chat.buildRaceChatContext(ctx);
  assert.ok(t.includes('徳山'), t);
  assert.ok(t.includes('9R'), t);
  assert.ok(t.includes('12:37'), t);
  assert.ok(t.includes('小林京平'), t);
  assert.ok(t.includes('伊藤喜智'), t);
  assert.ok(t.includes('1-3-6'), t);
  assert.ok(t.includes('10.6倍'), t);
  assert.ok(t.includes('本命信頼度】B'), t);
  assert.ok(t.includes('まだ確定していない'), t);
});
check('C1-2 結果があるレースの文脈には結果と的中/ハズレが入る', () => {
  const ctx = synthCtx();
  ctx.race.result = { finish: [2, 3, 6, 5, 1, 4], trifecta: '2-3-6', payout: 36290, kimarite: '抜き' };
  const t = chat.buildRaceChatContext(ctx);
  assert.ok(t.includes('2-3-6'), t);
  assert.ok(t.includes('36,290'), t);
  assert.ok(t.includes('的中'), t);
  assert.ok(t.includes('抜き'), t);
});
check('C1-3 フォーメーションのレースの文脈に軸と pairSum が入る', () => {
  const ctx = synthCtx();
  ctx.bets = { bets: ['1-2-3', '1-2-4', '1-2-5', '1-2-6', '2-1-3', '2-1-4', '2-1-5', '2-1-6']
      .map(c => ({ combo: c, prob: 0.05, odds: null, ev: null, adjusted: false })),
    total: 800, evRanked: false, mode: 'prob', formation: { axis: ['1', '2'], pairSum: 0.5, ratio: 0.5 } };
  const t = chat.buildRaceChatContext(ctx);
  assert.ok(t.includes('フォーメーション'), t);
  assert.ok(t.includes('50.0%'), t);
});

// ---- C2: 切った艇 ----
check('C2-1 切った艇は5号艇・最上位 5-3-6・7番手・6番手は 2-6-3', () => {
  const ctx = synthCtx();
  const cut = chat.cutBoatInfo(ctx.race, ctx.sim, ctx.bets);
  assert.ok(cut, 'cut が返るはず');
  assert.strictEqual(cut.waku, 5);
  assert.strictEqual(cut.bestCombo, '5-3-6');
  assert.ok(Math.abs(cut.bestProb - 0.0398) < 1e-9, 'bestProb=' + cut.bestProb);
  assert.strictEqual(cut.rank, 7);
  assert.strictEqual(cut.sixth.combo, '2-6-3');
  assert.ok(Math.abs(cut.sixth.prob - 0.041) < 1e-9, 'sixth=' + cut.sixth.prob);
  assert.strictEqual(cut.course, 5);
  const t = chat.buildRaceChatContext(ctx);
  assert.ok(t.includes('買い目から漏れた艇】5号艇'), t);
  assert.ok(t.includes('5-3-6'), t);
  assert.ok(t.includes('7番手'), t);
});
check('C2-2 全艇が買い目に入っているときは切った艇は null', () => {
  const ctx = synthCtx();
  ctx.bets = { bets: ['1-2-3', '1-2-4', '1-2-5', '1-2-6', '2-1-3', '2-1-4', '2-1-5', '2-1-6']
      .map(c => ({ combo: c, prob: 0.05, odds: null, ev: null, adjusted: false })),
    total: 800, evRanked: false, mode: 'prob', formation: { axis: ['1', '2'], pairSum: 0.5, ratio: 0.5 } };
  assert.strictEqual(chat.cutBoatInfo(ctx.race, ctx.sim, ctx.bets), null);
  assert.ok(chat.buildRaceChatContext(ctx).includes('漏れた艇】なし'), '漏れた艇なしの文言');
});
check('C2-3 cutBoatInfoFor：指定した艇の切った理由を返す／買い目に入っている艇は null', () => {
  const ctx = synthCtx();
  const info5 = chat.cutBoatInfoFor(ctx.race, ctx.sim, ctx.bets, 5);
  assert.ok(info5, '5号艇は切られているはず');
  assert.strictEqual(info5.bestCombo, '5-3-6');
  assert.strictEqual(info5.rank, 7);
  assert.strictEqual(chat.cutBoatInfoFor(ctx.race, ctx.sim, ctx.bets, 1), null, '1号艇は買い目に入っている');
  assert.strictEqual(chat.cutBoatInfoFor(ctx.race, ctx.sim, ctx.bets, 3), null, '3号艇は買い目に入っている');
});

// ---- C3: 買い目の理由 ----
check('C3 買い目の理由に1着率・2連対率・3連対率・スコア・展示STが付く', () => {
  const ctx = synthCtx();
  const reasons = chat.betPickReasons(ctx.race, ctx.sim, ctx.bets);
  assert.strictEqual(reasons.length, 6);
  assert.ok(reasons[0].includes('1-3-6'), reasons[0]);
  assert.ok(reasons[0].includes('1着率'), reasons[0]);
  assert.ok(reasons[0].includes('2連対率'), reasons[0]);
  assert.ok(reasons[0].includes('3連対率'), reasons[0]);
  assert.ok(reasons[0].includes('スコア'), reasons[0]);
  assert.ok(reasons[0].includes('展示ST'), reasons[0]);
  assert.ok(reasons[0].includes('10.6倍'), reasons[0]);
});

// ---- C4: あらかじめ学習させる知識 ----
check('C4 文脈に較正レビュー・場の得意不得意・注記・△・04:00が入る', () => {
  const t = chat.buildRaceChatContext(synthCtx());
  assert.ok(t.includes('確率順が的中率28.0%'), t);
  assert.ok(t.includes('Aは12/18以降の実績で17.0%'), t);
  assert.ok(t.includes('0.45〜0.60'), t);
  assert.ok(t.includes('5.7%'), t);
  assert.ok(t.includes('徳山の1コース勝率62.4%'), t);
  assert.ok(t.includes('蒲郡'), t);
  assert.ok(t.includes('1着率15%未満・2連対率90%超え'), t);
  assert.ok(t.includes('△は確率×オッズが100未満'), t);
  assert.ok(t.includes('04:00'), t);
  assert.ok(chat.MOCHI_KNOWLEDGE.includes('△は確率×オッズが100未満'), '知識ブロックにも△の意味');
});

// ---- C5: 学習サマリ文脈 ----
check('C5-1 学習サマリ文脈に通算成績と80倍以上の的中5回が出る', () => {
  const t = chat.buildLearningChatContext(learningFixture());
  assert.ok(t.includes('1084レース'), t);
  assert.ok(t.includes('的中率17.9%'), t);
  assert.ok(t.includes('回収率59.8%'), t);
  assert.ok(t.includes('80倍以上の的中（5回）'), t);
  assert.ok(t.includes('52,050'), t);
  assert.ok(t.includes('4-1-3'), t);
  assert.ok(t.includes('1-6-2'), t);
});
check('C5-2 bigHitsOf は払戻の大きい順に5件だけ返す', () => {
  const big = chat.bigHitsOf(learningFixture());
  assert.strictEqual(big.length, 5);
  assert.strictEqual(big[0].payout, 52050);
  assert.strictEqual(big[4].payout, 8670);
  assert.deepStrictEqual(chat.bigHitsOf(null), []);
  assert.deepStrictEqual(chat.bigHitsOf({ records: [] }), []);
});

// ---- C6: 今日の文脈 ----
check('C6-1 今日の文脈に確定レース数・的中・回収率が出る', () => {
  const t = chat.buildTodayChatContext(dailyFixture());
  assert.ok(t.includes('確定7レース'), t);
  assert.ok(t.includes('的中2'), t);
  assert.ok(t.includes('回収率864.0%'), t);
  assert.ok(t.includes('徳山'), t);
});
check('C6-2 確定レースが無ければ「まだ集計できない」', () => {
  assert.ok(chat.buildTodayChatContext(null).includes('まだ集計できない'));
  assert.ok(chat.buildTodayChatContext({ total: { finished: 0 } }).includes('まだ集計できない'));
});

// ---- C7: ローカルフォールバックの定型回答 ----
check('C7-1 買い目の理由 → 上位3点と確率・オッズ', () => {
  const a = chat.localChatReply('なんでこの買い目にしたの？', synthCtx());
  assert.ok(a.includes('1-3-6'), a);
  assert.ok(a.includes('1-6-3'), a);
  assert.ok(a.includes('3-6-1'), a);
  assert.ok(a.includes('確率順'), a);
});
check('C7-2 艇について → 1着率・2連対率・3連対率・スコア・展示ST', () => {
  const a = chat.localChatReply('5号艇はどう？', synthCtx());
  assert.ok(a.includes('5号艇 伊藤喜智'), a);
  assert.ok(a.includes('1着率6.8%'), a);
  assert.ok(a.includes('2連対率6.9%'), a);
  assert.ok(a.includes('3連対率10.2%'), a);
  assert.ok(a.includes('スコア73.6'), a);
  assert.ok(a.includes('買い目には入ってへん'), a);
});
check('C7-3 切った理由 → 最上位の組み合わせと順位', () => {
  const a = chat.localChatReply('5号艇はなんで切ったの？', synthCtx());
  assert.ok(a.includes('5-3-6'), a);
  assert.ok(a.includes('7番手'), a);
  assert.ok(a.includes('2-6-3'), a);
});
check('C7-3b 名指しの艇が買い目に入っているときは「切ってへん」と言う', () => {
  // 買い目を差し替え：5号艇は 1-3-5 で入っており、切ったのは4号艇だけ。
  const ctx = synthCtx();
  const probs = { '1-3-6': 0.30, '1-6-3': 0.17, '3-6-1': 0.12, '2-3-6': 0.075, '2-6-3': 0.041, '1-3-5': 0.02 };
  ctx.bets = { bets: Object.keys(probs).map(c => ({ combo: c, prob: probs[c], odds: null, ev: null, adjusted: false })),
    total: 600, evRanked: false, mode: 'prob', formation: null };
  const a = chat.localChatReply('5号艇はなんで切ったの？', ctx);
  assert.ok(a.includes('5号艇 伊藤喜智は切ってへんで'), a);
  assert.ok(a.includes('1-3-5'), a);
  assert.ok(a.includes('切ったのは4号艇'), a);
  assert.ok(a.includes('4-3-6'), a);
});
check('C7-3c 名指しの艇が切られている（最上位でない）ときはその艇について答える', () => {
  // 同じ差し替え：切った艇は4号艇だけ。4号艇の最上位は 4-3-6（6.4%・5番手）。
  const ctx = synthCtx();
  const probs = { '1-3-6': 0.30, '1-6-3': 0.17, '3-6-1': 0.12, '2-3-6': 0.075, '2-6-3': 0.041, '1-3-5': 0.02 };
  ctx.bets = { bets: Object.keys(probs).map(c => ({ combo: c, prob: probs[c], odds: null, ev: null, adjusted: false })),
    total: 600, evRanked: false, mode: 'prob', formation: null };
  const a = chat.localChatReply('4号艇はなんで切ったの？', ctx);
  assert.ok(a.includes('4号艇 福島陽子は買い目から漏れてるで'), a);
  assert.ok(a.includes('4-3-6'), a);
  assert.ok(a.includes('5番手'), a);
});
check('C7-4 今日の調子 → 当日の確定レース数・的中数・的中率・回収率', () => {
  const a = chat.localChatReply('今日の調子はどう？', synthCtx());
  assert.ok(a.includes('確定7レース'), a);
  assert.ok(a.includes('的中2'), a);
  assert.ok(a.includes('28.6%'), a);
});
check('C7-5 今日の調子（データなし）→ 「まだ確定したレースがない」', () => {
  const ctx = synthCtx();
  ctx.daily = null;
  const a = chat.localChatReply('今日の調子はどう？', ctx);
  assert.ok(a.includes('まだ確定したレースがない'), a);
});
check('C7-6 80倍以上 → 実データの5回の一覧', () => {
  const a = chat.localChatReply('80倍以上当てたことある？', synthCtx());
  assert.ok(a.includes('5回'), a);
  assert.ok(a.includes('52,050'), a);
  assert.ok(a.includes('4-1-3'), a);
  assert.ok(a.includes('1-6-2'), a);
  assert.ok(a.includes('10万円超えの払戻が1件'), a);
});
check('C7-7 80倍以上（学習データなし）→ 正直に分からんと言う', () => {
  const a = chat.localChatReply('80倍以上当てたことある？', { learning: null });
  assert.ok(a.includes('分からへん'), a);
});
check('C7-8 この場の成績 → 学習サマリの場別的中率・回収率', () => {
  const a = chat.localChatReply('この場の成績は？', synthCtx());
  assert.ok(a.includes('徳山'), a);
  assert.ok(a.includes('33.3%'), a);
  assert.ok(a.includes('83.3%'), a);
});
check('C7-9 本命信頼度って何 → A/B/Cの定義と事後実績', () => {
  const a = chat.localChatReply('本命信頼度って何？', synthCtx());
  assert.ok(a.includes('Aは上位3つの3連単'), a);
  assert.ok(a.includes('17.0%'), a);
  assert.ok(a.includes('18.0%'), a);
  assert.ok(a.includes('11.6%'), a);
});
check('C7-10 △って何 → 確率×オッズ100未満の説明', () => {
  const a = chat.localChatReply('△って何？', synthCtx());
  assert.ok(a.includes('確率×オッズが100未満'), a);
  assert.ok(a.includes('17.1×5.0=85.5'), a);
});
check('C7-11 結果 → 確定済みなら着順・払戻・的中/ハズレ', () => {
  const ctx = synthCtx();
  ctx.race.result = { finish: [2, 3, 6, 5, 1, 4], trifecta: '2-3-6', payout: 36290, kimarite: '抜き' };
  const a = chat.localChatReply('結果どうなった？', ctx);
  assert.ok(a.includes('2-3-6'), a);
  assert.ok(a.includes('36,290'), a);
  assert.ok(a.includes('的中'), a);
});
check('C7-12 不明な質問 → 空ではなく上位買い目の要約', () => {
  const a = chat.localChatReply('明日は雨？', synthCtx());
  assert.ok(a.length > 0, '空返答はダメ');
  assert.ok(a.includes('1-3-6'), a);
});

// ---- C8: サジェスト質問 ----
check('C8-1 レース文脈では切った艇の番号が実データで埋まる', () => {
  const chips = chat.suggestChatQuestions(synthCtx());
  assert.ok(chips.includes('なんでこの買い目にしたの？'), chips.join(' / '));
  assert.ok(chips.includes('5号艇はなんで切ったの？'), chips.join(' / '));
  assert.ok(chips.includes('今日の調子はどう？'), chips.join(' / '));
  assert.ok(chips.includes('80倍以上当てたことある？'), chips.join(' / '));
  assert.ok(chips.includes('この場の成績は？'), chips.join(' / '));
  assert.ok(chips.includes('本命信頼度って何？'), chips.join(' / '));
});
check('C8-2 レースが無ければ汎用チップだけ（艇のチップは無い）', () => {
  const chips = chat.suggestChatQuestions({ learning: learningFixture() });
  assert.ok(!chips.some(c => /号艇/.test(c)), chips.join(' / '));
  assert.ok(chips.includes('80倍以上当てたことある？'), chips.join(' / '));
  assert.ok(chips.includes('本命信頼度って何？'), chips.join(' / '));
});
check('C8-3 切った艇が無いときは「1号艇はどう？」になる', () => {
  const ctx = synthCtx();
  ctx.bets = { bets: ['1-2-3', '1-2-4', '1-2-5', '1-2-6', '2-1-3', '2-1-4', '2-1-5', '2-1-6']
      .map(c => ({ combo: c, prob: 0.05, odds: null, ev: null, adjusted: false })),
    total: 800, evRanked: false, mode: 'prob', formation: { axis: ['1', '2'], pairSum: 0.5, ratio: 0.5 } };
  const chips = chat.suggestChatQuestions(ctx);
  assert.ok(chips.includes('1号艇はどう？'), chips.join(' / '));
});

// ---- C9: askMochiChat ----
check('C9-1 プロキシ成功時はプロキシ回答（URL・ボディを確認）', async () => {
  let got = null;
  const fetchImpl = async (url, opts) => {
    got = { url: url, body: JSON.parse(opts.body) };
    return { ok: true, status: 200, json: async () => ({ answer: 'プロキシからの回答やで', model: 'gemini-3-flash-preview' }) };
  };
  const r = await chat.askMochiChat('なんでこの買い目にしたの？', 'レース文脈', [{ role: 'user', text: 'こんにちは' }], { fetchImpl: fetchImpl, localCtx: synthCtx() });
  assert.strictEqual(r.via, 'proxy');
  assert.strictEqual(r.answer, 'プロキシからの回答やで');
  assert.strictEqual(got.url, chat.MOCHI_CHAT_URL);
  assert.strictEqual(got.body.question, 'なんでこの買い目にしたの？');
  assert.strictEqual(got.body.context, 'レース文脈');
  assert.strictEqual(got.body.history.length, 1);
});
check('C9-2 fetch失敗時はローカル回答に切り替わり、空にならない', async () => {
  const fetchImpl = async () => { throw new Error('network down'); };
  const r = await chat.askMochiChat('なんでこの買い目にしたの？', 'レース文脈', [], { fetchImpl: fetchImpl, localCtx: synthCtx() });
  assert.strictEqual(r.via, 'local');
  assert.ok(r.answer.length > 0, '空返答はダメ');
  assert.ok(r.answer.includes('プロキシに繋がらへんかった'), r.answer);
  assert.ok(r.answer.includes('1-3-6'), r.answer);
});
check('C9-3 429（無料枠切れ）時は分かりやすい文言＋ローカル回答', async () => {
  const fetchImpl = async () => ({ ok: false, status: 429,
    json: async () => ({ error: 'quota', message: '今日の無料枠を使い切ったみたい。また明日17時以降に聞いてみて。' }) });
  const r = await chat.askMochiChat('5号艇はどう？', 'レース文脈', [], { fetchImpl: fetchImpl, localCtx: synthCtx() });
  assert.strictEqual(r.via, 'local');
  assert.strictEqual(r.quotaHit, true);
  assert.ok(r.answer.includes('無料枠を使い切った'), r.answer);
  assert.ok(r.answer.includes('5号艇'), r.answer);
});
check('C9-4 その他のエラー時もローカル回答（無言にしない）', async () => {
  const fetchImpl = async () => ({ ok: false, status: 502,
    json: async () => ({ error: 'upstream', message: 'いまAIからの返事がうまく取れへんかった。ローカルの数字で答えるね。' }) });
  const r = await chat.askMochiChat('なんでこの買い目にしたの？', 'レース文脈', [], { fetchImpl: fetchImpl, localCtx: synthCtx() });
  assert.strictEqual(r.via, 'local');
  assert.ok(r.answer.length > 0, '空返答はダメ');
  assert.ok(r.answer.includes('1-3-6'), r.answer);
});

// ---- C10: プロキシURL ----
check('C10 MOCHI_CHAT_URL が Vercel プロキシの URL', () => {
  assert.strictEqual(chat.MOCHI_CHAT_URL, 'https://boatrace-ai-proxy.vercel.app/api/chat');
});

// ---- C11: △判定 ----
check('C11-1 17.1%×5.0=85.5 → △あり', () => {
  assert.strictEqual(chat.isUnderEv100(0.171, 5.0), true);
});
check('C11-2 17.1%×6.0=102.6 → △なし', () => {
  assert.strictEqual(chat.isUnderEv100(0.171, 6.0), false);
});
check('C11-3 ちょうど100（20.0%×5.0）→ △なし', () => {
  assert.strictEqual(chat.isUnderEv100(0.20, 5.0), false);
});
check('C11-4 EV 0.99（9.9%×10.0=99）→ △あり', () => {
  assert.strictEqual(chat.isUnderEv100(0.099, 10.0), true);
});
check('C11-5 EV 1.00（10.0%×10.0=100）→ △なし', () => {
  assert.strictEqual(chat.isUnderEv100(0.10, 10.0), false);
});
check('C11-6 EV 1.01（10.1%×10.0=101）→ △なし', () => {
  assert.strictEqual(chat.isUnderEv100(0.101, 10.0), false);
});
check('C11-7 オッズ無し → △なし', () => {
  assert.strictEqual(chat.isUnderEv100(0.171, null), false);
  assert.strictEqual(chat.isUnderEv100(0.171, undefined), false);
});

// ---- C12: api/chat.js（Vercelプロキシ） ----
function fakeReq(method, body, ip) {
  return { method: method, body: body,
    headers: { 'x-forwarded-for': ip || '10.0.0.1' }, socket: { remoteAddress: '10.0.0.1' } };
}
function fakeRes() {
  const r = { statusCode: 0, headers: {}, body: '',
    setHeader(k, v) { this.headers[k] = v; },
    end(s) { this.body = s; } };
  r.json = () => JSON.parse(r.body);
  return r;
}
const origFetch = global.fetch;
const origKey = process.env.GEMINI_API_KEY;
function restoreFetchAndKey() {
  if (origFetch === undefined) delete global.fetch; else global.fetch = origFetch;
  if (origKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = origKey;
}
check('C12-1 GET はヘルスチェック {ok:true}', async () => {
  const res = fakeRes();
  await chatHandler(fakeReq('GET', null), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.json().ok, true);
  assert.strictEqual(res.headers['Access-Control-Allow-Origin'], '*');
});
check('C12-2 OPTIONS は 204', async () => {
  const res = fakeRes();
  await chatHandler(fakeReq('OPTIONS', null), res);
  assert.strictEqual(res.statusCode, 204);
});
check('C12-3 空の質問は 400', async () => {
  const res = fakeRes();
  await chatHandler(fakeReq('POST', { question: '  ' }, '10.0.0.2'), res);
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.json().error, 'bad_request');
});
check('C12-4 501文字の質問は 400', async () => {
  const res = fakeRes();
  await chatHandler(fakeReq('POST', { question: 'あ'.repeat(501) }, '10.0.0.3'), res);
  assert.strictEqual(res.statusCode, 400);
});
check('C12-5 キー未設定時は config エラー（500）', async () => {
  delete process.env.GEMINI_API_KEY;
  try {
    const res = fakeRes();
    await chatHandler(fakeReq('POST', { question: 'こんにちは' }, '10.0.0.4'), res);
    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(res.json().error, 'config');
  } finally { restoreFetchAndKey(); }
});
check('C12-6 Flash 成功時は回答とモデルを返す', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  let gotUrl = null, gotBody = null;
  global.fetch = async (url, opts) => {
    gotUrl = url; gotBody = JSON.parse(opts.body);
    return { ok: true, status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: 'Flashの回答やで' }] } }] }) };
  };
  try {
    const res = fakeRes();
    await chatHandler(fakeReq('POST', { question: 'なんで5号艇を切ったの？', context: 'レース文脈', history: [] }, '10.0.0.5'), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.json().answer, 'Flashの回答やで');
    assert.strictEqual(res.json().model, 'gemini-3-flash-preview');
    assert.ok(gotUrl.includes('gemini-3-flash-preview'), gotUrl);
    assert.ok(gotBody.contents[0].parts[0].text.includes('なんで5号艇を切ったの？'), '質問が contents に入る');
    assert.ok(gotBody.system_instruction.parts[0].text.includes('もち'), 'システムプロンプトに人格');
  } finally { restoreFetchAndKey(); }
});
check('C12-7 Flash 429 → Lite へフォールバックして回答を返す', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  const called = [];
  global.fetch = async (url) => {
    called.push(url);
    if (url.includes('gemini-3-flash-preview')) {
      return { ok: false, status: 429, json: async () => ({ error: { message: 'quota' } }) };
    }
    return { ok: true, status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: 'Liteの回答やで' }] } }] }) };
  };
  try {
    const res = fakeRes();
    await chatHandler(fakeReq('POST', { question: 'こんにちは' }, '10.0.0.6'), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.json().answer, 'Liteの回答やで');
    assert.strictEqual(res.json().model, 'gemini-3.5-flash-lite');
    assert.ok(called.some(u => u.includes('gemini-3-flash-preview')), 'Flash を先に呼ぶ');
  } finally { restoreFetchAndKey(); }
});
check('C12-8 全部429 → quota エラー（429）', async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  global.fetch = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'quota' } }) });
  try {
    const res = fakeRes();
    await chatHandler(fakeReq('POST', { question: 'こんにちは' }, '10.0.0.7'), res);
    assert.strictEqual(res.statusCode, 429);
    assert.strictEqual(res.json().error, 'quota');
    assert.ok(res.json().message.includes('無料枠を使い切った'), res.json().message);
  } finally { restoreFetchAndKey(); }
});

runChecks();
