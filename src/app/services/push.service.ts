import { Injectable, OnDestroy, computed, effect, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Subscription, firstValueFrom } from 'rxjs';
import { ChatService } from './chat.service';
import { environment } from '../../environments/environment';
import { base64UrlToUint8Array } from '../utils/webauthn';
import { formatAttachmentLabel } from '../utils/formatters';

const AUTH_META_CACHE = 'whatschat-push-meta-v1';
const PROMPT_DISMISSED_KEY = 'whatschat_push_prompt_dismissed_v1';
const INSTALL_DISMISSED_KEY = 'whatschat_install_prompt_dismissed_v1';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export interface InAppNotificationBanner {
  id: string;
  title: string;
  body: string;
  peerId: string | null;
  kind: 'message' | 'call';
}

interface LocalNotificationExtra {
  kind?: 'message' | 'call';
  callId?: string | null;
  callType?: string | null;
  requireInteraction?: boolean;
  vibrate?: number[];
  actions?: Array<{ action: string; title: string }>;
}

@Injectable({
  providedIn: 'root',
})
export class PushService implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly chat = inject(ChatService);
  private readonly subs = new Subscription();
  private registration: ServiceWorkerRegistration | null = null;
  private bannerTimer: ReturnType<typeof setTimeout> | null = null;
  private deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
  private readonly handleBeforeInstall = (ev: Event) => {
    ev.preventDefault();
    this.deferredInstallPrompt = ev as BeforeInstallPromptEvent;
    this.canInstallApp.set(true);
  };
  private readonly handleAppInstalled = () => {
    this.deferredInstallPrompt = null;
    this.canInstallApp.set(false);
    this.isStandalone.set(true);
  };

  readonly supported = signal<boolean>(
    typeof window !== 'undefined' && 'Notification' in window
  );
  readonly permission = signal<NotificationPermission>(
    typeof Notification !== 'undefined' ? Notification.permission : 'default'
  );
  readonly subscribed = signal<boolean>(false);
  readonly busy = signal<boolean>(false);
  readonly statusMessage = signal<string | null>(null);
  readonly inAppBanner = signal<InAppNotificationBanner | null>(null);
  readonly promptDismissed = signal<boolean>(this.loadSessionFlag(PROMPT_DISMISSED_KEY));
  readonly installDismissed = signal<boolean>(this.loadSessionFlag(INSTALL_DISMISSED_KEY));
  readonly canInstallApp = signal<boolean>(false);
  readonly isStandalone = signal<boolean>(this.detectStandaloneMode());
  readonly isIos = signal<boolean>(this.detectIosBrowser());

  readonly showEnablePrompt = computed<boolean>(() => {
    if (!this.chat.currentUser()) return false;
    if (!this.supported() || this.promptDismissed()) return false;
    return this.permission() === 'default' || (this.permission() === 'granted' && !this.subscribed());
  });

  readonly showInstallPrompt = computed<boolean>(() => {
    if (!this.chat.currentUser() || this.showEnablePrompt()) return false;
    if (this.isStandalone() || this.installDismissed()) return false;
    return this.canInstallApp() || this.isIos();
  });

  constructor() {
    this.initServiceWorkerListener();
    this.initInstallPromptListeners();

    effect(() => {
      const user = this.chat.currentUser();
      const token = this.chat.sessionToken();
      if (user && token) {
        void this.syncAuthMetaCache(user.id, token);
        if (this.permission() === 'granted') {
          void this.syncExistingSubscription();
        }
      } else {
        this.subscribed.set(false);
        void this.clearAuthMetaCache();
      }
    });

    effect(() => {
      const unread = this.chat.currentUser() ? this.chat.totalUnreadCount() : 0;
      this.syncAppBadge(unread);
    });

    this.subs.add(
      this.chat.incomingMessageAlert$.subscribe((msg) => {
        const body =
          msg.attachment && !msg.text
            ? formatAttachmentLabel(msg.attachment, msg.type)
            : msg.text;
        const title = msg.senderName || 'New message';

        this.showInAppBanner({
          id: msg.id || String(Date.now()),
          title,
          body,
          peerId: msg.senderId,
          kind: 'message',
        });

        if (this.permission() === 'granted') {
          void this.showLocalNotification(title, body, `msg:${msg.conversationId}`, msg.senderId, {
            kind: 'message',
            vibrate: [180, 80, 180],
          });
        }
      })
    );

    this.subs.add(
      this.chat.callSignal$.subscribe(({ event, payload }) => {
        const data = (payload || {}) as {
          callId?: string;
          callType?: string;
          fromUser?: { id?: string; displayName?: string };
        };

        if (event === 'call:ended' || event === 'call:accepted' || event === 'call:sync-close') {
          if (data.callId) {
            void this.closeCallNotification(data.callId);
          }
          return;
        }

        if (event !== 'call:incoming' || this.permission() !== 'granted') return;
        const isFocused =
          typeof document !== 'undefined'
            ? !document.hidden && (typeof document.hasFocus === 'function' ? document.hasFocus() : true)
            : true;
        if (isFocused) return;

        const label = data.callType === 'audio' ? 'Voice Call' : 'Video Call';
        void this.showLocalNotification(
          `${data.fromUser?.displayName || 'Incoming'} (${label})`,
          'Incoming WhatsChat call — Answer or Decline',
          `call:${data.callId || 'incoming'}`,
          data.fromUser?.id || null,
          {
            kind: 'call',
            callId: data.callId || null,
            callType: data.callType || 'video',
            requireInteraction: true,
            vibrate: [500, 250, 500, 250, 500, 250, 500],
            actions: [
              { action: 'accept', title: 'Answer' },
              { action: 'decline', title: 'Decline' },
            ],
          }
        );
      })
    );
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
    if (this.bannerTimer) {
      clearTimeout(this.bannerTimer);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeinstallprompt', this.handleBeforeInstall);
      window.removeEventListener('appinstalled', this.handleAppInstalled);
    }
  }

  private detectStandaloneMode(): boolean {
    if (typeof window === 'undefined') return false;
    const matchStandalone =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches;
    const navStandalone = (navigator as unknown as { standalone?: boolean }).standalone === true;
    return Boolean(matchStandalone || navStandalone);
  }

  private detectIosBrowser(): boolean {
    if (typeof navigator === 'undefined') return false;
    return /iphone|ipad|ipod/i.test(navigator.userAgent || '');
  }

  private initInstallPromptListeners(): void {
    if (typeof window === 'undefined') return;
    window.addEventListener('beforeinstallprompt', this.handleBeforeInstall);
    window.addEventListener('appinstalled', this.handleAppInstalled);
  }

  private syncAppBadge(unreadCount: number): void {
    if (typeof navigator === 'undefined') return;
    const nav = navigator as unknown as {
      setAppBadge?: (count?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    try {
      if (unreadCount > 0 && typeof nav.setAppBadge === 'function') {
        void nav.setAppBadge(unreadCount).catch(() => undefined);
      } else if (typeof nav.clearAppBadge === 'function') {
        void nav.clearAppBadge().catch(() => undefined);
      }
    } catch {
      // Ignore badging API errors
    }
  }

  private loadSessionFlag(key: string): boolean {
    try {
      return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) === '1' : false;
    } catch {
      return false;
    }
  }

  dismissEnablePrompt(): void {
    this.promptDismissed.set(true);
    try {
      sessionStorage.setItem(PROMPT_DISMISSED_KEY, '1');
    } catch {
      // Ignore storage failures
    }
  }

  dismissInstallPrompt(): void {
    this.installDismissed.set(true);
    try {
      sessionStorage.setItem(INSTALL_DISMISSED_KEY, '1');
    } catch {
      // Ignore storage failures
    }
  }

  async installToHomeScreen(): Promise<boolean> {
    if (!this.deferredInstallPrompt) return false;
    try {
      await this.deferredInstallPrompt.prompt();
      const choice = await this.deferredInstallPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        this.canInstallApp.set(false);
        this.deferredInstallPrompt = null;
        return true;
      }
    } catch {
      // Ignore cancelled install prompt
    }
    return false;
  }

  scheduleTestHomeAlert(delayMs = 3000): boolean {
    if (this.permission() !== 'granted') return false;
    setTimeout(() => {
      void this.showLocalNotification(
        'WhatsChat Home Screen Alert',
        'OS & Home Screen notifications are working!',
        `test-alert:${Date.now()}`,
        null,
        {
          kind: 'message',
          vibrate: [250, 120, 250],
        }
      );
    }, delayMs);
    return true;
  }

  async enableNotifications(): Promise<void> {
    if (!this.supported() || this.busy()) return;
    const user = this.chat.currentUser();
    const token = this.chat.sessionToken();
    if (!user || !token) return;

    this.busy.set(true);
    this.statusMessage.set(null);
    try {
      await this.subscribe(user.id, token);
    } finally {
      this.busy.set(false);
    }
  }

  openInAppBanner(): void {
    const current = this.inAppBanner();
    this.dismissInAppBanner();
    if (current?.peerId) {
      void this.chat.selectPeer(current.peerId);
    }
  }

  dismissInAppBanner(): void {
    if (this.bannerTimer) {
      clearTimeout(this.bannerTimer);
      this.bannerTimer = null;
    }
    this.inAppBanner.set(null);
  }

  private showInAppBanner(banner: InAppNotificationBanner): void {
    this.inAppBanner.set(banner);
    if (this.bannerTimer) {
      clearTimeout(this.bannerTimer);
    }
    this.bannerTimer = setTimeout(() => {
      this.inAppBanner.set(null);
      this.bannerTimer = null;
    }, 5000);
  }

  private initServiceWorkerListener(): void {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data as
        | {
            type?: string;
            peerId?: string | null;
            action?: 'accept' | 'decline' | 'open';
            callId?: string | null;
          }
        | undefined;
      if (data?.type === 'notification:open-chat' && data.peerId) {
        void this.chat.selectPeer(data.peerId);
        return;
      }
      if (data?.type === 'notification:call-action' && data.callId) {
        this.chat.callSignal$.next({
          event: 'local:notification-call-action',
          payload: {
            callId: data.callId,
            action: data.action || 'open',
            peerId: data.peerId || null,
          },
        });
      }
    });
  }

  private async ensureServiceWorker(): Promise<ServiceWorkerRegistration | null> {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return null;
    }
    if (this.registration) return this.registration;
    try {
      this.registration = await navigator.serviceWorker.register('sw.js');
      return this.registration;
    } catch {
      return null;
    }
  }

  private async syncAuthMetaCache(userId: string, sessionToken: string): Promise<void> {
    if (typeof caches === 'undefined') return;
    try {
      const reg = await this.ensureServiceWorker();
      const scope = reg?.scope || window.location.href;
      const cache = await caches.open(AUTH_META_CACHE);
      const key = new URL('auth-meta', scope).href;
      await cache.put(
        key,
        new Response(
          JSON.stringify({
            backendUrl: environment.backendUrl,
            userId,
            sessionToken,
          }),
          { headers: { 'Content-Type': 'application/json' } }
        )
      );
    } catch {
      // Ignore cache API restrictions
    }
  }

  private async clearAuthMetaCache(): Promise<void> {
    if (typeof caches === 'undefined') return;
    try {
      await caches.delete(AUTH_META_CACHE);
    } catch {
      // Ignore cleanup errors
    }
  }

  private async closeCallNotification(callId: string): Promise<void> {
    try {
      const reg = await this.ensureServiceWorker();
      if (!reg?.getNotifications) return;
      const list = await reg.getNotifications({ tag: `call:${callId}` });
      for (const note of list) {
        note.close();
      }
    } catch {
      // Ignore notification close errors
    }
  }

  private async syncExistingSubscription(): Promise<void> {
    const user = this.chat.currentUser();
    const token = this.chat.sessionToken();
    if (!user || !token) return;

    const reg = await this.ensureServiceWorker();
    if (!reg || !('pushManager' in reg)) {
      this.subscribed.set(this.permission() === 'granted');
      return;
    }

    try {
      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        this.subscribed.set(true);
        await firstValueFrom(
          this.http.post(`${environment.backendUrl}/api/push/subscribe`, {
            userId: user.id,
            sessionToken: token,
            subscription: existing.toJSON(),
          })
        );
      }
    } catch {
      // Non-fatal if push sync fails
    }
  }

  async toggleNotifications(): Promise<void> {
    if (!this.supported() || this.busy()) return;
    const user = this.chat.currentUser();
    const token = this.chat.sessionToken();
    if (!user || !token) return;

    this.busy.set(true);
    this.statusMessage.set(null);

    try {
      if (this.subscribed()) {
        await this.unsubscribe(user.id, token);
      } else {
        await this.subscribe(user.id, token);
      }
    } finally {
      this.busy.set(false);
    }
  }

  private async subscribe(userId: string, sessionToken: string): Promise<void> {
    const result = await Notification.requestPermission();
    this.permission.set(result);
    if (result !== 'granted') {
      this.statusMessage.set('Notification permission denied in browser settings.');
      return;
    }

    const reg = await this.ensureServiceWorker();
    if (!reg || !('pushManager' in reg)) {
      this.subscribed.set(true);
      this.statusMessage.set('Browser notifications enabled.');
      return;
    }

    try {
      const keyRes = await firstValueFrom(
        this.http.get<{ ok: boolean; publicKey?: string }>(
          `${environment.backendUrl}/api/push/vapid-public-key`
        )
      );
      if (!keyRes?.ok || !keyRes.publicKey) {
        this.subscribed.set(true);
        return;
      }

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(keyRes.publicKey),
        });
      }

      await firstValueFrom(
        this.http.post(`${environment.backendUrl}/api/push/subscribe`, {
          userId,
          sessionToken,
          subscription: sub.toJSON(),
        })
      );
      this.subscribed.set(true);
      this.statusMessage.set('WhatsApp-style push notifications enabled!');
    } catch {
      this.subscribed.set(true);
      this.statusMessage.set('Foreground browser notifications enabled.');
    }
  }

  private async unsubscribe(userId: string, sessionToken: string): Promise<void> {
    try {
      const reg = await this.ensureServiceWorker();
      const sub = reg && 'pushManager' in reg ? await reg.pushManager.getSubscription() : null;
      const endpoint = sub?.endpoint;
      if (sub) {
        await sub.unsubscribe();
      }
      await firstValueFrom(
        this.http.post(`${environment.backendUrl}/api/push/unsubscribe`, {
          userId,
          sessionToken,
          endpoint,
        })
      );
    } catch {
      // Ignore cleanup errors
    }
    this.subscribed.set(false);
    this.statusMessage.set('Push notifications turned off.');
  }

  private async showLocalNotification(
    title: string,
    body: string,
    tag: string,
    peerId: string | null,
    extra: LocalNotificationExtra = {}
  ): Promise<void> {
    try {
      const reg = await this.ensureServiceWorker();
      if (reg) {
        const swOptions: NotificationOptions & Record<string, unknown> = {
          body,
          icon: 'icons/icon-192.png',
          badge: 'icons/badge-96.png',
          tag,
          renotify: true,
          silent: false,
          requireInteraction: Boolean(extra.requireInteraction),
          data: {
            peerId,
            kind: extra.kind || 'message',
            callId: extra.callId || null,
            callType: extra.callType || null,
          },
        };
        if (extra.vibrate) swOptions['vibrate'] = extra.vibrate;
        if (extra.actions) swOptions['actions'] = extra.actions;
        await reg.showNotification(title, swOptions);
        return;
      }
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const note = new Notification(title, {
          body,
          icon: 'icons/icon-192.png',
          tag,
          requireInteraction: Boolean(extra.requireInteraction),
        });
        note.onclick = () => {
          window.focus();
          if (extra.kind === 'call' && extra.callId) {
            this.chat.callSignal$.next({
              event: 'local:notification-call-action',
              payload: { callId: extra.callId, action: 'open', peerId },
            });
          } else if (peerId) {
            void this.chat.selectPeer(peerId);
          }
          note.close();
        };
      }
    } catch {
      // Ignore notification errors in restricted environments
    }
  }
}
