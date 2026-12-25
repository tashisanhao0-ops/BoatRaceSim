'use strict';
/**
 * sw.js — BoatRaceSim プッシュ通知用 Service Worker（2026-12-24）
 *
 * GitHub Pages のサイト直下（/BoatRaceSim/sw.js）に置く。index.html が
 * './sw.js' で登録する（スコープは /BoatRaceSim/）。
 * 役割は2つだけ：
 *  1. push イベント：サーバー（Vercel /api/send-push）から届いた
 *     {title, body, url, tag} を通知として表示する。
 *  2. notificationclick：通知をタップしたらアプリの該当レース詳細
 *     （?jcd=XX&rno=N）を開く。既に開いているタブがあればフォーカスする。
 * シム・買い目・学習のロジックは一切持たない。データも保存しない。
 */
self.addEventListener('push', function (event) {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { title: 'BoatRaceSim', body: (event.data && event.data.text()) || '' };
  }
  const title = data.title || 'BoatRaceSim';
  const options = {
    body: data.body || '',
    icon: 'icon-192.png',
    badge: 'favicon.png',
    tag: data.tag || 'boatrace-push',
    renotify: true,
    data: { url: data.url || './' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        try {
          if (new URL(c.url).pathname === new URL(url, self.registration.scope).pathname) {
            return c.focus().then(function () {
              if (c.navigate) return c.navigate(url);
              return undefined;
            });
          }
        } catch (e) { /* URL パース失敗時は開き直す */ }
      }
      return self.clients.openWindow(url);
    })
  );
});
