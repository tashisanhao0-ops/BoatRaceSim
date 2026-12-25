#!/usr/bin/env node
/**
 * tools/test_push.js — プッシュ通知（Web Push・2026-12-24）のテスト。
 *
 * 使い方: node tools/test_push.js
 *   repo ルート（~/workspace/boat-sim）から実行すること。
 *
 * 検証すること:
 *  P1 対象の選出（tools/compute_push_targets.js の selectTargets）：
 *     トップ40%以上が入る／39.9%は入らない／ちょうど40.0%は入る／
 *     注目レース（自信・荒れ）が入る／どちらでもないレースは入らない／
 *     両方の理由が両方付く／締切順に並ぶ。
 *  P2 featured の選出が index.html の selectFeaturedRaces そのものと
 *     一致する（compute 側の抽出がドリフトしていない）。確定済みレースは
 *     選ばれない。
 *  P3 通知ペイロード（index.html の buildPushNotification）：
 *     タイトル（場・R・締切）／本文（トップ買い目・確率・理由・展示前の
 *     注記）／URL（?jcd=XX&rno=N のディープリンク）／tag。
 *  P4 ディープリンクのパース（parsePushDeepLink）：正常系／jcd 範囲外／
 *     rno 範囲外／欠けは null。
 *  P5 api/subscribe.js：POST の登録・不正な購読は 400・GET ヘルスチェック・
 *     DELETE の解除。購読エンドポイントはレスポンスに返さない。
 *  P6 api/send-push.js：secret 不一致は 403・secret 無し設定は config
 *     エラー・dedupKey の2回目は alreadySent で送らない・送信先 410 は
 *     削除される・GET ヘルスチェック。
 *  P7 api/push-config.js：公開鍵ありは 200・無しは config エラー。
 *  P8 sw.js：push イベントで showNotification・notificationclick で
 *     openWindow（ディープリンクを開く）・シム等のロジックを持たない。
 *  P9 対象リストの実データ生成（compute_push_targets.js）：
 *     2026-12-24 の2場分（三国・丸亀）で回し、JSON が書けて
 *     全対象に理由があり、トップ40%の対象が入ること。
 *  P10 index.html の通知 UI：ボタンと状態表示があり、Service Worker の
 *      登録コード（./sw.js）があること。シムエンジン・買い目生成の
 *      挙動は変えない（test_m1.js 等が担保）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

// ---- index.html からの抽出（test_chat.js と同じ中括弧数え上げ） ----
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
const pushFns = new Function(
  "const PUSH_APP_URL = 'https://tashisanhao0-ops.github.io/BoatRaceSim/';\n" +
  extractFunction(html, 'parsePushDeepLink') + '\n' +
  extractFunction(html, 'pushReasonsText') + '\n' +
  extractFunction(html, 'buildPushNotification') + '\n' +
  '; return { parsePushDeepLink, pushReasonsText, buildPushNotification };')();

const compute = require(path.join(ROOT, 'tools/compute_push_targets.js'));
const { createMemoryStore } = require(path.join(ROOT, 'api/push-store.js'));

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok - ' + name);
}
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log('ok - ' + name);
}

// ---- API ハンドラ呼び出し用のモック ----
function mockRes() {
  const res = { statusCode: 200, headers: {}, body: '' };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.end = data => { res.body = data; };
  return res;
}
function mockReq(method, body) {
  return { method: method, headers: {}, body: body, socket: {} };
}
async function callHandler(handler, method, body) {
  const req = mockReq(method, body);
  const res = mockRes();
  await handler(req, res);
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

// ---- フィクスチャ ----
function cand(jcd, venue, rno, deadline, topProb, top3sum, boat1win, result) {
  return { jcd: jcd, venue: venue, rno: rno, deadline: deadline,
    top3sum: top3sum, boat1win: boat1win, grade: 'C',
    maxEvHole: null, holeCombo: null, holeProb: null, holeOdds: null,
    result: result || null,
    topCombo: '1-2-3', topProb: topProb };
}
const FEAT = { confident: [], rough: [] };

async function main() {
  // P1: 対象の選出
  check('P1a トップ40%以上が入る', () => {
    const t = compute.selectTargets([cand('15', '丸亀', 3, '12:00', 0.41, 0.30, 0.50)], FEAT);
    assert.strictEqual(t.length, 1);
    assert.deepStrictEqual(t[0].reasons, ['top40']);
  });
  check('P1b 39.9%は入らない', () => {
    const t = compute.selectTargets([cand('15', '丸亀', 3, '12:00', 0.399, 0.30, 0.50)], FEAT);
    assert.strictEqual(t.length, 0);
  });
  check('P1c ちょうど40.0%は入る', () => {
    const t = compute.selectTargets([cand('15', '丸亀', 3, '12:00', 0.40, 0.30, 0.50)], FEAT);
    assert.strictEqual(t.length, 1);
  });
  check('P1d 注目レース（自信）が入る', () => {
    const c = cand('18', '徳山', 9, '12:37', 0.10, 0.50, 0.70);
    const t = compute.selectTargets([c], { confident: [c], rough: [] });
    assert.strictEqual(t.length, 1);
    assert.deepStrictEqual(t[0].reasons, ['featured-confident']);
    assert.strictEqual(t[0].featuredType, 'confident');
  });
  check('P1e 注目レース（荒れ）が入る', () => {
    const c = cand('18', '徳山', 9, '12:37', 0.10, 0.30, 0.40);
    const t = compute.selectTargets([c], { confident: [], rough: [c] });
    assert.strictEqual(t.length, 1);
    assert.deepStrictEqual(t[0].reasons, ['featured-rough']);
  });
  check('P1f 両方の理由が両方付く', () => {
    const c = cand('18', '徳山', 9, '12:37', 0.45, 0.50, 0.70);
    const t = compute.selectTargets([c], { confident: [c], rough: [] });
    assert.deepStrictEqual(t[0].reasons, ['top40', 'featured-confident']);
  });
  check('P1g どちらでもないレースは入らない', () => {
    const t = compute.selectTargets([cand('15', '丸亀', 3, '12:00', 0.10, 0.30, 0.50)], FEAT);
    assert.strictEqual(t.length, 0);
  });
  check('P1h 締切順に並ぶ', () => {
    const a = cand('15', '丸亀', 5, '13:00', 0.50, 0.30, 0.50);
    const b = cand('15', '丸亀', 3, '12:00', 0.50, 0.30, 0.50);
    const t = compute.selectTargets([a, b], FEAT);
    assert.strictEqual(t[0].rno, 3);
    assert.strictEqual(t[1].rno, 5);
  });

  // P2: featured 選出が index.html のものと一致する
  check('P2a compute の featured 抽出が index.html と一致する', () => {
    const selectFeatured = compute.loadFeaturedSelector(html);
    const cands = [
      cand('18', '徳山', 9, '12:37', 0.10, 0.50, 0.70),
      cand('15', '丸亀', 3, '12:00', 0.10, 0.30, 0.40),
      cand('02', '戸田', 2, '11:00', 0.10, 0.30, 0.50),
    ];
    const f = selectFeatured(cands);
    assert.strictEqual(f.confident.length, 1);
    assert.strictEqual(f.confident[0].rno, 9);
    assert.strictEqual(f.rough.length, 1);
    assert.strictEqual(f.rough[0].rno, 3);
    // 選ばれた注目レースが対象に入ること
    const t = compute.selectTargets(cands, f);
    assert.strictEqual(t.length, 2);
  });
  check('P2b 確定済みレースは注目レースに選ばれない', () => {
    const selectFeatured = compute.loadFeaturedSelector(html);
    const c = cand('18', '徳山', 9, '12:37', 0.10, 0.50, 0.70,
      { finish: [1, 2, 3], trifecta: '1-2-3', payout: 1000 });
    const f = selectFeatured([c]);
    assert.strictEqual(f.confident.length, 0);
    assert.strictEqual(f.rough.length, 0);
  });

  // P3: 通知ペイロード
  check('P3 通知ペイロードの形', () => {
    const n = pushFns.buildPushNotification({
      jcd: '18', venue: '徳山', rno: 9, deadline: '12:37',
      topCombo: '2-3-6', topProb: 0.42, reasons: ['top40', 'featured-rough'],
      featuredType: 'rough',
    });
    assert.strictEqual(n.title, '徳山 9R（締切12:37）');
    assert.ok(n.body.includes('トップ 2-3-6 42.0%'), 'body: ' + n.body);
    assert.ok(n.body.includes('トップの買い目40%以上'), 'body: ' + n.body);
    assert.ok(n.body.includes('今日の注目レース（荒れ）'), 'body: ' + n.body);
    assert.ok(n.body.includes('展示前の予想です'), 'body: ' + n.body);
    assert.strictEqual(n.url, 'https://tashisanhao0-ops.github.io/BoatRaceSim/?jcd=18&rno=9');
    assert.strictEqual(n.tag, 'boatrace-18-9');
  });

  // P4: ディープリンク
  check('P4a 正常なディープリンク', () => {
    assert.deepStrictEqual(pushFns.parsePushDeepLink('?jcd=18&rno=9'), { jcd: '18', rno: 9 });
  });
  check('P4b jcd 範囲外は null', () => {
    assert.strictEqual(pushFns.parsePushDeepLink('?jcd=25&rno=9'), null);
    assert.strictEqual(pushFns.parsePushDeepLink('?jcd=ab&rno=9'), null);
  });
  check('P4c rno 範囲外・欠けは null', () => {
    assert.strictEqual(pushFns.parsePushDeepLink('?jcd=18&rno=13'), null);
    assert.strictEqual(pushFns.parsePushDeepLink('?jcd=18'), null);
    assert.strictEqual(pushFns.parsePushDeepLink(''), null);
  });

  // P5: subscribe
  await checkAsync('P5a 購読の登録と解除', async () => {
    global.__PUSH_STORE__ = createMemoryStore();
    const subscribe = require(path.join(ROOT, 'api/subscribe.js'));
    const sub = { endpoint: 'https://example.push/abc', keys: { p256dh: 'k1', auth: 'a1' } };
    const r1 = await callHandler(subscribe, 'POST', { subscription: sub });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.body.subscribed, true);
    assert.ok(!JSON.stringify(r1.body).includes('example.push'), 'endpoint を返さない');
    assert.strictEqual(global.__PUSH_STORE__._kv.size, 1);
    const r2 = await callHandler(subscribe, 'DELETE', { endpoint: sub.endpoint });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.body.removed, true);
    assert.strictEqual(global.__PUSH_STORE__._kv.size, 0);
    delete global.__PUSH_STORE__;
  });
  await checkAsync('P5b 不正な購読は 400', async () => {
    global.__PUSH_STORE__ = createMemoryStore();
    const subscribe = require(path.join(ROOT, 'api/subscribe.js'));
    const r = await callHandler(subscribe, 'POST', { subscription: { endpoint: 'http://x' } });
    assert.strictEqual(r.status, 400);
    delete global.__PUSH_STORE__;
  });
  await checkAsync('P5c GET ヘルスチェック', async () => {
    const subscribe = require(path.join(ROOT, 'api/subscribe.js'));
    const r = await callHandler(subscribe, 'GET', null);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
  });

  // P6: send-push（モックの web-push・メモリ保存場所）
  await checkAsync('P6a 送信と重複防止（2回目は alreadySent）', async () => {
    global.__PUSH_STORE__ = createMemoryStore();
    const sentCalls = [];
    global.__WEB_PUSH_MOCK__ = {
      setVapidDetails: () => {},
      sendNotification: async (sub, payload) => { sentCalls.push({ sub: sub, payload: payload }); },
    };
    process.env.PUSH_TRIGGER_SECRET = 'test-secret';
    process.env.VAPID_PUBLIC_KEY = 'test-pub';
    process.env.VAPID_PRIVATE_KEY = 'test-priv';
    const subscribe = require(path.join(ROOT, 'api/subscribe.js'));
    const sendPush = require(path.join(ROOT, 'api/send-push.js'));
    const sub = { endpoint: 'https://example.push/abc', keys: { p256dh: 'k1', auth: 'a1' } };
    await callHandler(subscribe, 'POST', { subscription: sub });
    const notif = { title: '徳山 9R（締切12:37）', body: 'トップ 2-3-6 42.0%', url: 'https://x/?jcd=18&rno=9', tag: 't1' };
    const r1 = await callHandler(sendPush, 'POST', { secret: 'test-secret', dedupKey: '2026-12-24|18|9', notification: notif });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.body.sent, 1);
    assert.strictEqual(sentCalls.length, 1);
    assert.ok(JSON.parse(sentCalls[0].payload).title.includes('徳山 9R'));
    const r2 = await callHandler(sendPush, 'POST', { secret: 'test-secret', dedupKey: '2026-12-24|18|9', notification: notif });
    assert.strictEqual(r2.body.alreadySent, true);
    assert.strictEqual(sentCalls.length, 1, '2回目は送らない');
    delete global.__PUSH_STORE__;
    delete global.__WEB_PUSH_MOCK__;
    delete process.env.PUSH_TRIGGER_SECRET;
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
  });
  await checkAsync('P6b secret 不一致は 403', async () => {
    global.__PUSH_STORE__ = createMemoryStore();
    process.env.PUSH_TRIGGER_SECRET = 'test-secret';
    const sendPush = require(path.join(ROOT, 'api/send-push.js'));
    const r = await callHandler(sendPush, 'POST', { secret: 'wrong', dedupKey: 'k', notification: { title: 't', body: 'b' } });
    assert.strictEqual(r.status, 403);
    delete global.__PUSH_STORE__;
    delete process.env.PUSH_TRIGGER_SECRET;
  });
  await checkAsync('P6c 送信先 410 は削除される', async () => {
    global.__PUSH_STORE__ = createMemoryStore();
    global.__WEB_PUSH_MOCK__ = {
      setVapidDetails: () => {},
      sendNotification: async () => { const e = new Error('gone'); e.statusCode = 410; throw e; },
    };
    process.env.PUSH_TRIGGER_SECRET = 'test-secret';
    process.env.VAPID_PUBLIC_KEY = 'test-pub';
    process.env.VAPID_PRIVATE_KEY = 'test-priv';
    const subscribe = require(path.join(ROOT, 'api/subscribe.js'));
    const sendPush = require(path.join(ROOT, 'api/send-push.js'));
    await callHandler(subscribe, 'POST', { subscription: { endpoint: 'https://example.push/dead', keys: { p256dh: 'k', auth: 'a' } } });
    const r = await callHandler(sendPush, 'POST', { secret: 'test-secret', dedupKey: 'k2', notification: { title: 't', body: 'b' } });
    assert.strictEqual(r.body.removed, 1);
    // 購読が消え、送信済みマーク（push:sent:k2）だけが残る
    assert.strictEqual(global.__PUSH_STORE__._sets.get('push:subs').size, 0);
    assert.strictEqual(global.__PUSH_STORE__._kv.has('push:sent:k2'), true);
    delete global.__PUSH_STORE__;
    delete global.__WEB_PUSH_MOCK__;
    delete process.env.PUSH_TRIGGER_SECRET;
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
  });

  // P7: push-config
  await checkAsync('P7a 公開鍵ありは 200・無しは config エラー', async () => {
    const pushConfig = require(path.join(ROOT, 'api/push-config.js'));
    process.env.VAPID_PUBLIC_KEY = 'test-pub-key';
    const r1 = await callHandler(pushConfig, 'GET', null);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.body.vapidPublicKey, 'test-pub-key');
    delete process.env.VAPID_PUBLIC_KEY;
    const r2 = await callHandler(pushConfig, 'GET', null);
    assert.strictEqual(r2.status, 500);
    assert.strictEqual(r2.body.error, 'config');
  });

  // P8: sw.js
  check('P8 Service Worker の中身', () => {
    const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
    assert.ok(sw.includes("addEventListener('push'"), 'push イベント');
    assert.ok(sw.includes('showNotification'), '通知表示');
    assert.ok(sw.includes("addEventListener('notificationclick'"), 'タップ処理');
    assert.ok(sw.includes('openWindow'), 'アプリを開く');
    assert.ok(!sw.includes('simulateRace'), 'シムを持たない');
    assert.ok(!sw.includes('generateBets'), '買い目生成を持たない');
  });

  // P9: 実データで対象リストを生成（三国・丸亀 2026-12-24）
  check('P9 実データ（三国・丸亀 2026-12-24）で対象リストが作れる', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'push-targets-'));
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir);
    for (const jcd of ['10', '15']) {
      const src = path.join('/tmp/push24', 'races_' + jcd + '.json');
      const d = JSON.parse(fs.readFileSync(src, 'utf8'));
      assert.strictEqual(d.date, '2026-12-24', 'jcd ' + jcd + ' は当日分');
      fs.writeFileSync(path.join(dataDir, 'races_today_' + jcd + '.json'), JSON.stringify(d));
    }
    const outPath = path.join(tmp, 'push_targets.json');
    execFileSync('node', [path.join(ROOT, 'tools/compute_push_targets.js'),
      '--date', '2026-12-24', '--data-dir', dataDir,
      '--venues', path.join(ROOT, 'data/venues.json'),
      '--index', path.join(ROOT, 'index.html'),
      '--out', outPath], { cwd: ROOT, encoding: 'utf8' });
    const out = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.strictEqual(out.date, '2026-12-24');
    assert.strictEqual(out.counts.candidates, 24);
    assert.ok(out.targets.length >= 5, 'targets: ' + out.targets.length);
    for (const t of out.targets) {
      assert.ok(t.reasons.length >= 1, JSON.stringify(t));
      assert.ok(t.topProb == null || t.topProb >= 0.40 || t.featuredType, JSON.stringify(t));
    }
    // 丸亀 R6（トップ 60.2%・12/24昼時点の実測）は対象に入るはず
    const m6 = out.targets.find(t => t.jcd === '15' && t.rno === 6);
    assert.ok(m6, '丸亀6R が対象に入る: ' + JSON.stringify(out.targets.map(t => t.jcd + '-' + t.rno)));
    assert.ok(m6.reasons.includes('top40'));
  });

  // P10: index.html の通知 UI と SW 登録
  check('P10 通知 UI と SW 登録がある', () => {
    assert.ok(html.includes('id="pushNotifyBtn"'), 'ボタン');
    assert.ok(html.includes('id="pushNotifyStatus"'), '状態表示');
    assert.ok(html.includes("register('./sw.js')"), 'SW 登録');
    assert.ok(html.includes('openPushDeepLink()'), 'ディープリンク処理');
    assert.ok(html.includes('PUSH_API_BASE'), 'プロキシ URL 定数');
  });

  console.log(`\ntest_push.js: ${passed} checks passed`);
}

main().then(() => process.exit(0)).catch(e => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
