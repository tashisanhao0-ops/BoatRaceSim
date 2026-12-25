'use strict';
/**
 * api/push-config.js — プッシュ通知の公開設定（Vercel サーバーレス関数）
 *
 * GET /api/push-config → { ok:true, vapidPublicKey }。
 * 公開鍵は秘密ではない（購読の作成に使うもの）ため返してよい。
 * 秘密鍵（VAPID_PRIVATE_KEY）はこのファイルにもレスポンスにも出さない。
 * 環境変数 VAPID_PUBLIC_KEY が無ければ {error:'config'} を返す。
 * CORS は GitHub Pages からの呼び出しのため全オリジンを許可する。
 */
function send(res, status, obj) {
  res.setHeader('Content-Type', 'application/json');
  res.statusCode = status;
  res.end(JSON.stringify(obj));
}

function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method !== 'GET') {
    send(res, 405, { error: 'bad_request', message: 'GET で取ってね。' });
    return;
  }
  const pub = process.env.VAPID_PUBLIC_KEY;
  if (!pub) {
    send(res, 500, { error: 'config', message: 'プッシュ通知の設定がまだできてないみたい（公開鍵未設定）。' });
    return;
  }
  send(res, 200, { ok: true, vapidPublicKey: pub });
}

module.exports = handler;
