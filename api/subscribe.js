'use strict';
/**
 * api/subscribe.js — プッシュ通知の購読登録・解除（Vercel サーバーレス関数）
 *
 * POST /api/subscribe { subscription: {endpoint, keys:{p256dh, auth}} }
 *   → 購読を Upstash Redis に保存する。{ok:true, subscribed:true}
 * DELETE /api/subscribe { endpoint }
 *   → 購読を削除する。{ok:true, removed:true}
 * GET → {ok:true, service:'boatrace-push-subscribe'}（ヘルスチェック）
 *
 * 購読エンドポイントは秘密情報。レスポンスに endpoint を返さない。
 * 保存場所は api/push-store.js（Upstash Redis）。公開リポジトリの
 * ファイルには置かない。Upstash の環境変数が無ければ config エラー。
 * CORS は GitHub Pages からの呼び出しのため全オリジンを許可する。
 */
const { getStore, subscriptionHash } = require('./push-store');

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

function validSubscription(s) {
  if (!s || typeof s !== 'object') return false;
  if (typeof s.endpoint !== 'string' || !s.endpoint.startsWith('https://')) return false;
  if (!s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return false;
  return true;
}

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method === 'GET') {
    send(res, 200, { ok: true, service: 'boatrace-push-subscribe' });
    return;
  }
  const store = getStore();
  if (!store) {
    send(res, 500, { error: 'config', message: 'プッシュ通知の設定がまだできてないみたい（保存場所未設定）。' });
    return;
  }
  if (req.method === 'POST') {
    const body = readBody(req);
    const sub = body.subscription;
    if (!validSubscription(sub)) {
      send(res, 400, { error: 'bad_request', message: '購読の情報が正しくないよ。' });
      return;
    }
    const hash = subscriptionHash(sub.endpoint);
    try {
      await store.set('push:sub:' + hash, JSON.stringify(sub));
      await store.sadd('push:subs', hash);
    } catch (e) {
      send(res, 502, { error: 'upstream', message: '保存に失敗したよ。もう一回試してみて。' });
      return;
    }
    send(res, 200, { ok: true, subscribed: true });
    return;
  }
  if (req.method === 'DELETE') {
    const body = readBody(req);
    const endpoint = body.endpoint;
    if (typeof endpoint !== 'string' || !endpoint) {
      send(res, 400, { error: 'bad_request', message: 'endpoint が要るよ。' });
      return;
    }
    const hash = subscriptionHash(endpoint);
    try {
      await store.del('push:sub:' + hash);
      await store.srem('push:subs', hash);
    } catch (e) {
      send(res, 502, { error: 'upstream', message: '削除に失敗したよ。もう一回試してみて。' });
      return;
    }
    send(res, 200, { ok: true, removed: true });
    return;
  }
  send(res, 405, { error: 'bad_request', message: 'POST / DELETE で送ってね。' });
}

module.exports = handler;
