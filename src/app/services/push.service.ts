import { Injectable, OnDestroy, effect, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Subscription, firstValueFrom } from 'rxjs';
import { ChatService } from './chat.service';
import { environment } from '../../environments/environment';
import { base64UrlToUint8Array } from '../utils/webauthn';

@Injectable({
  providedIn: 'root',
})
export class PushService implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly chat = inject(ChatService);
  private readonly subs = new Subscription();
  private registration: ServiceWorkerRegistration | null = null;

  readonly supported = signal<boolean>(
    typeof window !== 'undefined' && 'Notification' in window
  );
  readonly permission = signal<NotificationPermission>(
    typeof Notification !== 'undefined' ? Notification.permission : 'default'
  );
  readonly subscribed = signal<boolean>(false);
  readonly busy = signal<boolean>(false);
  readonly statusMessage = signal<string | null>(null);

  constructor() {
    this.initServiceWorkerListener();

    effect(() => {
      const user = this.chat.currentUser();
      const token = this.chat.sessionToken();
      if (user && token && this.permission() === 'granted') {
        void this.syncExistingSubscription();
      } else if (!user) {
        this.subscribed.set(false);
      }
    });

    this.subs.add(
      this.chat.incomingMessageAlert$.subscribe((msg) => {
        if (this.permission() !== 'granted') return;
        const body =
          msg.attachment && !msg.text
            ? msg.type === 'audio'
              ? '🎤 Voice message'
              : '📷 Photo'
            : msg.text;
        void this.showLocalNotification(
          msg.senderName || 'New message',
          body,
          `msg:${msg.conversationId}`,
          msg.senderId
        );
      })
    );

    this.subs.add(
      this.chat.callSignal$.subscribe(({ event, payload }) => {
        if (event !== 'call:incoming' || this.permission() !== 'granted') return;
        const isHidden = typeof document !== 'undefined' ? document.hidden : false;
        if (!isHidden) return;
        const data = payload as {
          callId?: string;
          callType?: string;
          fromUser?: { id?: string; displayName?: string };
        };
        const label = data.callType === 'audio' ? 'Voice Call' : 'Video Call';
        void this.showLocalNotification(
          `${data.fromUser?.displayName || 'Incoming'} (${label})`,
          'Tap to open WhatsChat and answer',
          `call:${data.callId || 'incoming'}`,
          data.fromUser?.id || null
        );
      })
    );
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
  }

  private initServiceWorkerListener(): void {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data as { type?: string; peerId?: string } | undefined;
      if (data?.type === 'notification:open-chat' && data.peerId) {
        void this.chat.selectPeer(data.peerId);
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
      this.statusMessage.set('Push notifications enabled!');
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
    peerId: string | null
  ): Promise<void> {
    try {
      const reg = await this.ensureServiceWorker();
      if (reg) {
        await reg.showNotification(title, {
          body,
          icon: 'favicon.ico',
          badge: 'favicon.ico',
          tag,
          data: { peerId },
        });
        return;
      }
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const note = new Notification(title, { body, icon: 'favicon.ico', tag });
        note.onclick = () => {
          window.focus();
          if (peerId) {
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
