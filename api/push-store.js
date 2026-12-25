'use strict';
/**
 * api/push-store.js — プッシュ通知の購読・送信済み記録の保存場所。
 *
 * 推奨：Upstash Redis（Vercel Marketplace から作成。無料枠は
 * 1データベース・250MB・月50万コマンド・帯域10GB。2026-12-24 調査）。
 * Vercel KV は新規提供が終わり既存分も Upstash へ移行済みのため使わない。
 * Vercel プロジェクトの環境変数に Upstash の REST URL / TOKEN を置く。
 * （Vercel Marketplace で Redis を作ると自動で入る。）
 *
 * 保存するもの（購読エンドポイントは秘密情報。公開リポジトリの
 * ファイルには絶対に置かない）：
 *  - push:subs（集合）：購読のハッシュ一覧。
 *  - push:sub:<hash>（文字列）：購読 JSON（endpoint・keys）。
 *  - push:sent:<dedupKey>（文字列・TTL 48時間）：送信済みマーク。
 * ハッシュは endpoint の SHA-256（endpoint 自体をキーにしない）。
 *
 * テスト用の差し替え：global.__PUSH_STORE__ に同じインタフェースの
 * オブジェクトを置くとそれを使う（本番では使われない）。
 */
const crypto = require('crypto');

function upstashCall(url, token, parts, fetchImpl) {
  const path = parts.map(p => encodeURIComponent(String(p))).join('/');
  return fetchImpl(url.replace(/\/$/, '') + '/' + path, {
    headers: { Authorization: 'Bearer ' + token },
  }).then(r => r.json()).then(d => {
    if (d && d.error) throw new Error('upstash: ' + d.error);
    return d ? d.result : null;
  });
}

function createUpstashStore(fetchImpl) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const call = parts => upstashCall(url, token, parts, fetchImpl);
  return {
    sadd: (set, member) => call(['SADD', set, member]),
    srem: (set, member) => call(['SREM', set, member]),
    smembers: set => call(['SMEMBERS', set]).then(r => r || []),
    get: key => call(['GET', key]),
    set: (key, value) => call(['SET', key, value]).then(() => 'OK'),
    del: key => call(['DEL', key]),
    setnx: (key, value, ttlSec) => call(['SET', key, value, 'EX', String(ttlSec), 'NX'])
      .then(r => r === 'OK'),
  };
}

function createMemoryStore() {
  const sets = new Map(); // setName -> Set
  const kv = new Map(); // key -> value
  const setOf = name => {
    if (!sets.has(name)) sets.set(name, new Set());
    return sets.get(name);
  };
  return {
    _sets: sets, _kv: kv,
    sadd: async (set, member) => { setOf(set).add(member); return 1; },
    srem: async (set, member) => setOf(set).delete(member) ? 1 : 0,
    smembers: async set => Array.from(setOf(set)),
    get: async key => (kv.has(key) ? kv.get(key) : null),
    set: async (key, value) => { kv.set(key, value); return 'OK'; },
    del: async key => kv.delete(key) ? 1 : 0,
    setnx: async (key, value) => {
      if (kv.has(key)) return false;
      kv.set(key, value);
      return true;
    },
  };
}

function getStore(fetchImpl) {
  if (global.__PUSH_STORE__) return global.__PUSH_STORE__;
  const fetchFn = fetchImpl || ((typeof fetch !== 'undefined') ? fetch : null);
  if (!fetchFn) return null;
  return createUpstashStore(fetchFn);
}

function subscriptionHash(endpoint) {
  return crypto.createHash('sha256').update(String(endpoint), 'utf8').digest('hex');
}

module.exports = { getStore, createMemoryStore, createUpstashStore, subscriptionHash };
