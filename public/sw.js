const AUTH_META_CACHE = 'whatschat-push-meta-v1';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

async function closeCallNotifications(callId) {
  if (!callId || !self.registration?.getNotifications) return;
  const list = await self.registration.getNotifications({ tag: `call:${callId}` });
  for (const item of list) {
    item.close();
  }
}

async function declineCallInBackground(callId) {
  if (!callId || typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(AUTH_META_CACHE);
    const metaKey = new URL('auth-meta', self.registration.scope).href;
    const cached = await cache.match(metaKey);
    if (!cached) return;
    const meta = await cached.json();
    if (!meta?.backendUrl || !meta?.userId || !meta?.sessionToken) return;
    await fetch(`${meta.backendUrl}/api/call/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callId,
        userId: meta.userId,
        sessionToken: meta.sessionToken,
      }),
    });
  } catch {
    // Best-effort background decline
  }
}

async function incrementBadgeBestEffort() {
  try {
    if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
      await self.navigator.setAppBadge();
    }
  } catch {
    // Badging API not supported in this browser
  }
}

function resolveIconUrl(relPath) {
  try {
    return new URL(relPath, self.registration.scope).href;
  } catch {
    return relPath;
  }
}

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

  const iconUrl = resolveIconUrl('icons/icon-192.png');
  const badgeUrl = resolveIconUrl('icons/badge-96.png');

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windowClients) => {
      const hasFocusedWindow = windowClients.some(
        (c) => c.focused && c.visibilityState === 'visible'
      );

      if (payload.kind === 'call-ended') {
        await closeCallNotifications(payload.callId);
        if (payload.reason === 'missed' && !hasFocusedWindow) {
          return self.registration.showNotification(payload.title || 'Missed call', {
            body: payload.body || '',
            icon: iconUrl,
            badge: badgeUrl,
            tag: `missed:${payload.callId || Date.now()}`,
            renotify: true,
            silent: false,
            data: {
              peerId: payload.peerId || null,
              kind: 'message',
            },
          });
        }
        return;
      }

      if (hasFocusedWindow && payload.kind !== 'call') {
        return;
      }

      await incrementBadgeBestEffort();

      const isCall = payload.kind === 'call';
      const notifOptions = {
        body: payload.body || '',
        icon: iconUrl,
        badge: badgeUrl,
        tag: payload.tag || (isCall && payload.callId ? `call:${payload.callId}` : 'whatschat-msg'),
        renotify: true,
        silent: false,
        requireInteraction: isCall,
        vibrate: isCall ? [500, 250, 500, 250, 500, 250, 500] : [180, 80, 180],
        data: {
          peerId: payload.peerId || null,
          kind: payload.kind || 'message',
          callId: payload.callId || null,
          callType: payload.callType || null,
        },
      };

      if (isCall) {
        notifOptions.actions = [
          { action: 'accept', title: 'Answer' },
          { action: 'decline', title: 'Decline' },
        ];
      }

      return self.registration.showNotification(payload.title || 'WhatsChat', notifOptions);
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification?.data || {};
  const peerId = data.peerId || null;
  const kind = data.kind || 'message';
  const callId = data.callId || null;

  if (event.action === 'decline' && kind === 'call' && callId) {
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
        if (windowClients.length > 0) {
          windowClients[0].postMessage({
            type: 'notification:call-action',
            action: 'decline',
            peerId,
            callId,
          });
          return;
        }
        return declineCallInBackground(callId);
      })
    );
    return;
  }

  const callAction = kind === 'call' ? (event.action === 'accept' ? 'accept' : 'open') : null;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) {
          await client.focus();
          if (kind === 'call' && callId) {
            client.postMessage({
              type: 'notification:call-action',
              action: callAction,
              peerId,
              callId,
            });
          } else if (peerId) {
            client.postMessage({ type: 'notification:open-chat', peerId });
          }
          return;
        }
      }

      const targetUrl = new URL(self.registration.scope);
      if (peerId) {
        targetUrl.searchParams.set('chatWith', peerId);
      }
      if (kind === 'call' && callId) {
        targetUrl.searchParams.set('callId', callId);
        targetUrl.searchParams.set('callAction', callAction || 'open');
      }
      return self.clients.openWindow(targetUrl.href);
    })
  );
});
