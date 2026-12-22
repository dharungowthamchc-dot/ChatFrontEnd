self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = { title: 'WhatsChat', body: 'New notification' };
  try {
    if (event.data) {
      payload = { ...payload, ...event.data.json() };
    }
  } catch {
    if (event.data) {
      payload.body = event.data.text();
    }
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      const hasFocusedWindow = windowClients.some(
        (c) => c.focused && c.visibilityState === 'visible'
      );
      if (hasFocusedWindow && payload.kind !== 'call') {
        return;
      }
      return self.registration.showNotification(payload.title || 'WhatsChat', {
        body: payload.body || '',
        icon: 'favicon.ico',
        badge: 'favicon.ico',
        tag: payload.tag || 'whatschat-msg',
        renotify: true,
        requireInteraction: payload.kind === 'call',
        vibrate: payload.kind === 'call' ? [300, 150, 300, 150, 300] : [180, 80, 180],
        data: {
          peerId: payload.peerId || null,
          kind: payload.kind || 'message',
        },
      });
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const peerId = event.notification?.data?.peerId || null;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) {
          client.focus();
          if (peerId) {
            client.postMessage({ type: 'notification:open-chat', peerId });
          }
          return;
        }
      }
      const targetUrl = new URL(
        peerId ? `?chatWith=${encodeURIComponent(peerId)}` : '',
        self.registration.scope
      ).href;
      return self.clients.openWindow(targetUrl);
    })
  );
});
