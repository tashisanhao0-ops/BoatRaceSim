'use strict';
/**
 * api/send-push.js — プッシュ通知の送信（Vercel サーバーレス関数）
 *
 * 呼ぶのは GitHub Actions のポーリング run だけ（tools/send_push_notifications.py）。
 * POST /api/send-push { secret, dedupKey, notification: {title, body, url, tag} }
 *   secret は Vercel / GitHub 両方の環境変数 PUSH_TRIGGER_SECRET と一致
 *   しなければ 403。公開エンドポイントなので secret 無しでは送れない。
 *   dedupKey（例：2026-12-24|18|9）は push:sent:<dedupKey> に SET NX
 *  （TTL 48時間）し、既にあれば {alreadySent:true} を返して送らない。
 *   これが重複送信防止の要（ポーリングは2分おきに同じ対象を呼び続ける）。
 * GET → {ok:true, service:'boatrace-push-send'}（ヘルスチェック）
 *
 * 送信は web-push（VAPID）。VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY /
 * VAPID_SUBJECT は Vercel 環境変数。秘密鍵はここにもレスポンスにも出さない。
 * 送信先が 404/410 を返した購読（解除済み・期限切れ）は保存場所から消す。
 * テスト用の差し替え：global.__WEB_PUSH_MOCK__ に {sendNotification}
 * を置くとそれを使う（本番では使われない）。
 */
const { getStore } = require('./push-store');

const SENT_TTL_SECONDS = 48 * 60 * 60; // 48時間

function send(res, status, obj) {
  res.setHeader('Content-Type', 'application/json');
  res.statusCode = status;
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  return body || {};
}

function loadWebPush() {
  if (global.__WEB_PUSH_MOCK__) return global.__WEB_PUSH_MOCK__;
  return require('web-push');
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
    send(res, 200, { ok: true, service: 'boatrace-push-send' });
    return;
  }
  if (req.method !== 'POST') {
    send(res, 405, { error: 'bad_request', message: 'POST で送ってね。' });
    return;
  }
  const body = readBody(req);
  const secret = process.env.PUSH_TRIGGER_SECRET;
  if (!secret) {
    send(res, 500, { error: 'config', message: '送信の設定がまだできてないみたい（共有シークレット未設定）。' });
    return;
  }
  if (body.secret !== secret) {
    send(res, 403, { error: 'forbidden', message: '送れへんよ。' });
    return;
  }
  const dedupKey = body.dedupKey;
  const notification = body.notification || {};
  if (typeof dedupKey !== 'string' || !dedupKey || /[\s]/.test(dedupKey)
    || typeof notification.title !== 'string' || !notification.title
    || typeof notification.body !== 'string') {
    send(res, 400, { error: 'bad_request', message: 'dedupKey と notification（title・body）が要るよ。' });
    return;
  }
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) {
    send(res, 500, { error: 'config', message: '送信の設定がまだできてないみたい（VAPID鍵未設定）。' });
    return;
  }
  const store = getStore();
  if (!store) {
    send(res, 500, { error: 'config', message: '送信の設定がまだできてないみたい（保存場所未設定）。' });
    return;
  }
  let first;
  try {
    first = await store.setnx('push:sent:' + dedupKey, '1', SENT_TTL_SECONDS);
  } catch (e) {
    send(res, 502, { error: 'upstream', message: '重複チェックに失敗したよ。' });
    return;
  }
  if (!first) {
    send(res, 200, { ok: true, alreadySent: true, sent: 0 });
    return;
  }
  let hashes = [];
  try {
    hashes = (await store.smembers('push:subs')) || [];
  } catch (e) {
    hashes = [];
  }
  let webPush;
  try {
    webPush = loadWebPush();
    webPush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'https://tashisanhao0-ops.github.io/BoatRaceSim/',
      pub, priv);
  } catch (e) {
    send(res, 500, { error: 'config', message: '送信ライブラリの設定に失敗したよ。' });
    return;
  }
  const payload = JSON.stringify({
    title: notification.title,
    body: notification.body,
    url: notification.url || 'https://tashisanhao0-ops.github.io/BoatRaceSim/',
    tag: notification.tag || ('boatrace-' + dedupKey),
  });
  let sent = 0, failed = 0, removed = 0;
  for (const hash of hashes) {
    let subJson = null;
    try { subJson = await store.get('push:sub:' + hash); } catch (e) { subJson = null; }
    if (!subJson) {
      try { await store.srem('push:subs', hash); removed++; } catch (e) { /* ignore */ }
      continue;
    }
    let sub = null;
    try { sub = JSON.parse(subJson); } catch (e) { sub = null; }
    if (!sub || !sub.endpoint) {
      try { await store.del('push:sub:' + hash); await store.srem('push:subs', hash); removed++; } catch (e) { /* ignore */ }
      continue;
    }
    try {
      await webPush.sendNotification(sub, payload);
      sent++;
    } catch (e) {
      const status = (e && e.statusCode) || 0;
      if (status === 404 || status === 410) {
        try { await store.del('push:sub:' + hash); await store.srem('push:subs', hash); removed++; } catch (err) { /* ignore */ }
      } else {
        failed++;
      }
    }
  }
  send(res, 200, { ok: true, alreadySent: false, sent: sent, failed: failed, removed: removed });
}

module.exports = handler;
