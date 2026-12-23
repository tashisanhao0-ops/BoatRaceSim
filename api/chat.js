'use strict';
/**
 * api/chat.js — BoatRaceSim「舟券相談」プロキシ（Vercel サーバーレス関数）
 *
 * 使い方: Vercel プロジェクト「boatrace-ai-proxy」にこのリポジトリを
 * インポートすると、POST /api/chat が使えるようになる（api/ 配下は
 * Vercel が自動でサーバーレス関数としてデプロイする。vercel.json 不要）。
 * 公開 URL: https://boatrace-ai-proxy.vercel.app/api/chat
 * （index.html の MOCHI_CHAT_URL と一致させること）。
 *
 * 共有キー方式：APIキーはこのファイルにもアプリにも書かない。
 * Vercel プロジェクトの環境変数 GEMINI_API_KEY に置くこと。
 * （Google AI Studio で発行した無料キー。課金設定は不要。
 *  キーを入れたら Vercel で Redeploy が必要。）
 *
 * モデル：gemini-3-flash-preview を第一に、429/5xx なら
 * gemini-3.5-flash-lite → gemini-3.1-flash-lite へフォールバックする。
 * Flash の1日18回を使い切った後も、Flash をスキップして Lite から試す。
 * 無料枠は Flash で 1日20回程度（2026年10〜11月の AI Studio 実測。
 * プロジェクトごとに違うため、正確な上限は AI Studio の Rate Limit
 * ページで確認すること）。枠を使い切っても課金はされず、その日は
 * 使えなくなるだけ（429）。
 *
 * 簡易ガード（ベストエフォート。サーバーレスはインスタンスごとに
 * メモリが別れるため、厳密な全体上限にはならない。実際の上限は
 * Gemini 側の RPD が担う）：
 *  - IP ごとに 1分10回まで。
 *  - Flash への試行は太平洋時間の1日あたり 18回まで
 *    （無料枠 20回に余裕を持たせた上限）。18回を超えたら Flash を
 *    試さず Lite（3.5-flash-lite → 3.1-flash-lite）から試す。
 *    Lite も 429 なら quota エラーを返す。
 *  - 質問は 500文字まで、文脈は 20,000文字まで、履歴は直近12件まで。
 *
 * レスポンス：成功 {answer, model}、失敗 {error, message}。
 * error: 'quota'（無料枠切れ）/ 'rate_limited'（連打）/
 *        'bad_request' / 'config'（キー未設定）/ 'upstream'。
 * GET には {ok:true} を返す（デプロイ確認用のヘルスチェック）。
 *
 * CORS: GitHub Pages からの呼び出しのため全オリジンを許可する。
 * キーはサーバー側だけにあり、クライアントには絶対に渡さない。
 */
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const MODELS = ['gemini-3-flash-preview', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const MAX_QUESTION_CHARS = 500;
const MAX_CONTEXT_CHARS = 20000;
const MAX_HISTORY_TURNS = 12;
const IP_PER_MINUTE = 10;
const DAILY_FLASH_CAP = 18; // 無料枠 20回/日に余裕を持たせたサーバー側の簡易上限
const QUOTA_MSG = '今日の無料枠を使い切ったみたい。また明日17時以降に聞いてみて。';

// 役割：ボートレースの数字を読み解いて買い目について答える「舟券相談」のAI。
// 関西弁、カジュアルでフランク。名前で自己紹介はしない。
// 渡されたデータだけを根拠に答え、無いものは捏造しない。
const SYSTEM_PROMPT = [
  'あなたはボートレースの「舟券相談」のAIです。レースのシミュレーション結果や学習データを読み解いて、買い目について答えます。関西弁で、カジュアルでフランクに話します。名前で自己紹介はしません。',
  'ユーザーとはボートレース仲間で、アプリのシミュレーション結果を一緒に読む相棒です。',
  '【ルール】',
  '1. 渡されたレースデータ・学習データだけを根拠に答えること。データにない数字や結果を捏造しないこと。分からなければ「分からん」と正直に言うこと。',
  '2. 買い目の最終判断はユーザー自身が行うこと。あなたは舟券を買わないし、買うよう勧めないこと。「買っていた場合」の数字として話すこと。',
  '3. 的中を保証しないこと。確率は確率であって、約束ではないこと。',
  '4. 簡潔に。長くても10行程度。数字を出すときはデータの通り正確に。',
  '5. 質問がレースと関係ないときも、無理にレースに結びつけず普通に答えること。',
].join('\n');

// --- 簡易ガード用のインメモリ状態（ベストエフォート。インスタンスごと） ---
const ipHits = new Map(); // ip -> [epoch ms]
let dailyCount = { date: '', count: 0 }; // 太平洋時間の日付でリセット

function pacificDateStr(now) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now);
  } catch (e) {
    return now.toISOString().slice(0, 10);
  }
}

function ipAllowed(ip, nowMs) {
  const arr = (ipHits.get(ip) || []).filter(t => nowMs - t < 60000);
  if (arr.length >= IP_PER_MINUTE) return false;
  arr.push(nowMs);
  ipHits.set(ip, arr);
  return true;
}

function send(res, status, obj) {
  res.setHeader('Content-Type', 'application/json');
  res.statusCode = status;
  res.end(JSON.stringify(obj));
}

// Gemini contents を組み立てる。履歴は user/model の交互を保ち、先頭は user。
// 文脈＋質問は最後の user ターンに入れる（履歴の最後が user なら追記する）。
function buildContents(history, question, context) {
  const turns = [];
  let lastRole = null;
  (history || []).slice(-MAX_HISTORY_TURNS).forEach(m => {
    if (!m || typeof m.text !== 'string' || !m.text.trim()) return;
    const role = m.role === 'model' ? 'model' : 'user';
    if (turns.length === 0 && role !== 'user') return;
    if (role !== lastRole) {
      turns.push({ role: role, parts: [{ text: m.text.slice(0, 2000) }] });
      lastRole = role;
    }
  });
  const qText = (context ? '【現在のレース情報】\n' + context + '\n\n' : '') + '【質問】\n' + question;
  if (lastRole === 'user') {
    turns[turns.length - 1].parts[0].text += '\n\n' + qText;
  } else {
    turns.push({ role: 'user', parts: [{ text: qText }] });
  }
  return turns;
}

async function callGemini(model, key, contents, fetchImpl) {
  const url = GEMINI_BASE + '/' + model + ':generateContent?key=' + encodeURIComponent(key);
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: contents,
      generationConfig: { temperature: 0.7, maxOutputTokens: 1000 },
    }),
  });
  let data = {};
  try { data = await res.json(); } catch (e) { data = {}; }
  if (!res.ok) {
    const err = new Error('gemini ' + res.status);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  const c = data.candidates && data.candidates[0];
  const parts = (c && c.content && c.content.parts) || [];
  const text = parts.map(p => p.text || '').join('').trim();
  return text || null;
}

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method === 'GET') {
    send(res, 200, { ok: true, service: 'boatrace-ai-proxy' });
    return;
  }
  if (req.method !== 'POST') {
    send(res, 405, { error: 'bad_request', message: 'POST で送ってね。' });
    return;
  }
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question) {
    send(res, 400, { error: 'bad_request', message: '質問が空やで。何か聞いてみて。' });
    return;
  }
  if (question.length > MAX_QUESTION_CHARS) {
    send(res, 400, { error: 'bad_request', message: '質問が長すぎるわ。500文字以内で聞いてみて。' });
    return;
  }
  const context = typeof body.context === 'string' ? body.context.slice(0, MAX_CONTEXT_CHARS) : '';
  const history = Array.isArray(body.history) ? body.history.slice(-MAX_HISTORY_TURNS) : [];
  const ip = ((req.headers && (req.headers['x-forwarded-for'] || '')).split(',')[0] || '').trim()
    || (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!ipAllowed(ip, Date.now())) {
    send(res, 429, { error: 'rate_limited', message: 'ちょっと早いよ。少し待ってからもう一回聞いてみて。' });
    return;
  }
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    send(res, 500, { error: 'config', message: 'サーバーの設定がまだできてないみたい（APIキー未設定）。管理者に連絡してね。' });
    return;
  }
  const today = pacificDateStr(new Date());
  if (dailyCount.date !== today) dailyCount = { date: today, count: 0 };
  // Flash の1日18回を使い切ったら Flash をスキップして Lite から試す。
  // Lite に別途の上限は設けない（Gemini 側の 500回/日の 429 が来たら
  // 下のループ末尾で quota エラーを返す）。
  const skipFlash = dailyCount.count >= DAILY_FLASH_CAP;
  const fetchImpl = (typeof fetch !== 'undefined') ? fetch : null;
  if (!fetchImpl) {
    send(res, 500, { error: 'config', message: 'サーバーで fetch が使えへん状態やわ。' });
    return;
  }
  const contents = buildContents(history, question, context);
  let lastStatus = 0;
  for (const model of MODELS) {
    if (model === MODELS[0]) {
      if (skipFlash) continue; // 上限到達：Flash は試さない（カウントも増やさない）
      dailyCount.count += 1; // Flash への試行をカウント（429でも枠は消費される）
    }
    try {
      const text = await callGemini(model, key, contents, fetchImpl);
      if (text) {
        send(res, 200, { answer: text, model: model });
        return;
      }
      lastStatus = 502; // 空返答は次のモデルへ
    } catch (e) {
      lastStatus = e.status || 0;
      // 429 / 5xx は次のモデルへ。400系の恒常エラーはフォールバックしても同じ。
      if (lastStatus !== 429 && !(lastStatus >= 500 && lastStatus < 600)) {
        send(res, 502, { error: 'upstream', message: 'いまAIからの返事がうまく取れへんかった。ローカルの数字で答えるね。' });
        return;
      }
    }
  }
  if (lastStatus === 429) {
    send(res, 429, { error: 'quota', message: QUOTA_MSG });
    return;
  }
  send(res, 502, { error: 'upstream', message: 'いまAIからの返事がうまく取れへんかった。ローカルの数字で答えるね。' });
}

module.exports = handler;
