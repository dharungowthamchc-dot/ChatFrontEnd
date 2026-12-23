import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Subject, firstValueFrom } from 'rxjs';
import { io, Socket } from 'socket.io-client';
import { environment } from '../../environments/environment';
import {
  base64UrlToUint8Array,
  bufferToBase64Url,
  isDomainWebAuthnSupported,
} from '../utils/webauthn';
import type { E2eeEncryptedBackup, E2eePublicKeyBundle } from '../utils/e2ee-crypto';
import { E2eeService } from './e2ee.service';
import { formatAttachmentLabel } from '../utils/formatters';
import {
  AuthResponse,
  ChatMessage,
  ContactSummary,
  CreateUserPayload,
  CreateUserResponse,
  LoginPayload,
  MessageAttachment,
  UserProfile,
} from '../models/chat.models';

const SESSION_KEY = 'whatschat_session_user_v1';
const LAST_SESSION_KEY = 'whatschat_last_session_v1';
const THEME_KEY = 'whatschat_theme_v1';
export const MESSAGES_PAGE_SIZE = 25;
export const CONTACTS_PAGE_SIZE = 15;

export function buildConversationId(userA: string, userB: string): string {
  return [userA, userB].sort().join(':');
}

@Injectable({
  providedIn: 'root',
})
export class ChatService {
  private static readonly SOCKET_POOL_SIZE = 2;
  private static readonly FAILOVER_RECREATE_DELAY_MS = 900;
  private static readonly DEDUP_MAX_SIZE = 600;
  private static readonly TRANSPORTS_BY_SLOT: ReadonlyArray<Array<'websocket' | 'polling'>> = [
    ['websocket', 'polling'],
    ['polling', 'websocket'],
  ];

  private readonly http = inject(HttpClient);
  readonly e2ee = inject(E2eeService);
  readonly clientInstanceId = this.generateClientInstanceId();
  private socketFactory: (url: string, opts?: Parameters<typeof io>[1]) => Socket = (url, opts) =>
    io(url, opts);
  private readonly socketSlots: Array<Socket | null> = [null, null];
  private readonly slotTimers: Array<ReturnType<typeof setTimeout> | null> = [null, null];
  private intentionallyDisconnected = false;
  private readonly seenMessageIds = new Set<string>();
  private readonly seenStatusBulkKeys = new Set<string>();
  private readonly seenMessageUpdateKeys = new Set<string>();
  private readonly seenCallSignalKeys = new Set<string>();
  private readonly recentTimedEventKeys = new Map<string, number>();
  private readonly lastClearedAtByConv = new Map<string, number>();

  private typingTimeout: ReturnType<typeof setTimeout> | null = null;
  private isTypingSent = false;
  private audioCtx: AudioContext | null = null;
  private loginPassphrase: string | null = null;
  private oldestMessageId: string | null = null;
  private searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastServerFilterKey = '|all';
  private readonly userDirectoryById = new Map<string, UserProfile>();

  readonly callSignal$ = new Subject<{ event: string; payload: unknown }>();
  readonly incomingMessageAlert$ = new Subject<ChatMessage>();
  readonly botReply$ = new Subject<ChatMessage>();

  readonly currentUser = signal<UserProfile | null>(null);
  readonly contacts = signal<ContactSummary[]>([]);
  readonly activePeerId = signal<string | null>(null);
  readonly messages = signal<ChatMessage[]>([]);
  readonly typingByConversation = signal<Record<string, string>>({});
  readonly connectionState = signal<'disconnected' | 'connecting' | 'connected'>('disconnected');
  readonly activeSocketCount = signal<number>(0);
  readonly replyingTo = signal<ChatMessage | null>(null);
  readonly searchQuery = signal<string>('');
  readonly contactFilter = signal<'all' | 'unread' | 'online'>('all');
  readonly authError = signal<string | null>(null);
  readonly loadingMessages = signal<boolean>(false);
  readonly hasOlderMessages = signal<boolean>(false);
  readonly loadingOlderMessages = signal<boolean>(false);
  readonly contactsHasMore = signal<boolean>(false);
  readonly loadingMoreContacts = signal<boolean>(false);
  readonly contactsTotal = signal<number>(0);
  readonly soundEnabled = signal<boolean>(true);
  readonly darkTheme = signal<boolean>(this.loadInitialTheme());
  readonly sessionToken = signal<string | null>(null);
  readonly prefillUsername = signal<string>('');
  readonly pendingChatWith = signal<string | null>(null);
  readonly pendingCallAction = signal<{
    callId: string;
    action: 'accept' | 'decline' | 'open';
    peerId?: string | null;
  } | null>(null);
  readonly biometricSupported = signal<boolean>(isDomainWebAuthnSupported());

  readonly activePeer = computed<ContactSummary | null>(() => {
    const peerId = this.activePeerId();
    if (!peerId) return null;
    return this.contacts().find((c) => c.id === peerId) ?? null;
  });

  readonly filteredContacts = computed<ContactSummary[]>(() => {
    const query = this.searchQuery().trim().toLowerCase();
    const filter = this.contactFilter();
    return this.contacts().filter((contact) => {
      if (filter === 'unread' && !(contact.unreadCount && contact.unreadCount > 0)) {
        return false;
      }
      if (filter === 'online' && !contact.online) {
        return false;
      }
      if (!query) return true;
      return (
        contact.displayName.toLowerCase().includes(query) ||
        contact.username.toLowerCase().includes(query) ||
        (contact.lastMessage?.text || '').toLowerCase().includes(query)
      );
    });
  });

  readonly activeTypingLabel = computed<string | null>(() => {
    const me = this.currentUser();
    const peerId = this.activePeerId();
    if (!me || !peerId) return null;
    const convId = buildConversationId(me.id, peerId);
    return this.typingByConversation()[convId] ?? null;
  });

  readonly totalUnreadCount = computed<number>(() =>
    this.contacts().reduce((sum, contact) => sum + (contact.unreadCount || 0), 0)
  );

  constructor() {
    this.applyThemeClass(this.darkTheme());
    this.setupVisibilityTracking();
    this.restoreSession();

    effect(() => {
      const user = this.currentUser();
      const query = this.searchQuery().trim();
      const filter = this.contactFilter();
      const key = `${query}|${filter}`;
      if (!user || key === this.lastServerFilterKey) return;
      this.lastServerFilterKey = key;
      if (!this.contactsHasMore() && this.contactsTotal() <= CONTACTS_PAGE_SIZE) {
        return;
      }
      if (this.searchDebounceTimer) {
        clearTimeout(this.searchDebounceTimer);
      }
      this.searchDebounceTimer = setTimeout(() => {
        void this.reloadContactsPageFromStart();
      }, 200);
    });
  }

  private setupVisibilityTracking(): void {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', () => {
      if (!this.currentUser()) return;
      const visible = !document.hidden;
      for (const socket of this.socketSlots) {
        if (socket?.connected) {
          socket.emit('user:visibility', { visible });
        }
      }
    });
  }

  toggleTheme(): void {
    const next = !this.darkTheme();
    this.darkTheme.set(next);
    this.applyThemeClass(next);
    try {
      localStorage.setItem(THEME_KEY, next ? 'dark' : 'light');
    } catch {
      // Ignore storage failures
    }
  }

  toggleSound(): void {
    this.soundEnabled.update((v) => !v);
  }

  private loadInitialTheme(): boolean {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'light') return false;
      if (saved === 'dark') return true;
    } catch {
      // Ignore storage access errors
    }
    return true;
  }

  private applyThemeClass(isDark: boolean): void {
    if (typeof document === 'undefined') return;
    document.documentElement.classList.toggle('theme-light', !isDark);
    document.documentElement.classList.toggle('theme-dark', isDark);
  }

  private restoreSession(): void {
    try {
      let fromNotification = false;
      if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        const urlUser = params.get('user')?.trim();
        const chatWith = params.get('chatWith')?.trim();
        const callId = params.get('callId')?.trim();
        const callAction = params.get('callAction')?.trim();
        if (urlUser || chatWith || callId) {
          window.history.replaceState({}, '', window.location.pathname);
          if (urlUser) this.prefillUsername.set(urlUser);
          if (chatWith) this.pendingChatWith.set(chatWith);
          if (callId) {
            const action =
              callAction === 'accept' || callAction === 'decline' ? callAction : 'open';
            this.pendingCallAction.set({ callId, action, peerId: chatWith || null });
          }
          if (urlUser) return;
          fromNotification = Boolean(chatWith || callId);
        }
      }

      const raw =
        sessionStorage.getItem(SESSION_KEY) ||
        (fromNotification ? localStorage.getItem(LAST_SESSION_KEY) : null);
      if (!raw) return;
      const saved = JSON.parse(raw) as { username?: string; sessionToken?: string };
      if (saved?.username && saved?.sessionToken) {
        this.sessionToken.set(saved.sessionToken);
        void this.login({ username: saved.username, sessionToken: saved.sessionToken });
      }
    } catch {
      // Ignore invalid session data
    }
  }

  private persistSession(payload: LoginPayload): void {
    try {
      const encoded = JSON.stringify(payload);
      sessionStorage.setItem(SESSION_KEY, encoded);
      localStorage.setItem(LAST_SESSION_KEY, encoded);
    } catch {
      // Ignore storage errors
    }
  }

  private clearSession(): void {
    try {
      sessionStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(LAST_SESSION_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  private generateClientInstanceId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `tab-${Math.random().toString(36).slice(2, 10)}-${Date.now()}`;
  }

  private ensureSocket(): Socket {
    return this.ensureSocketSlot(0);
  }

  private ensureParallelSockets(): void {
    for (let slotIndex = 0; slotIndex < ChatService.SOCKET_POOL_SIZE; slotIndex += 1) {
      this.ensureSocketSlot(slotIndex);
    }
  }

  private ensureSocketSlot(slotIndex: number): Socket {
    const existing = this.socketSlots[slotIndex];
    if (existing) return existing;
    return this.createSocketSlot(slotIndex);
  }

  private getActiveSocket(): Socket | null {
    return this.socketSlots.find((s) => Boolean(s?.connected)) ?? null;
  }

  private refreshConnectionStatus(): void {
    const connectedCount = this.socketSlots.filter((s) => Boolean(s?.connected)).length;
    this.activeSocketCount.set(connectedCount);
    if (connectedCount > 0) {
      this.connectionState.set('connected');
      return;
    }
    const hasSlot = this.socketSlots.some((s) => s !== null);
    this.connectionState.set(hasSlot && !this.intentionallyDisconnected ? 'connecting' : 'disconnected');
  }

  private clearSlotTimer(slotIndex: number): void {
    const timer = this.slotTimers[slotIndex];
    if (timer) {
      clearTimeout(timer);
      this.slotTimers[slotIndex] = null;
    }
  }

  private scheduleSlotFailover(slotIndex: number): void {
    this.clearSlotTimer(slotIndex);
    if (this.intentionallyDisconnected || !this.currentUser() || !this.sessionToken()) {
      return;
    }
    this.slotTimers[slotIndex] = setTimeout(() => {
      this.slotTimers[slotIndex] = null;
      if (this.intentionallyDisconnected || !this.currentUser() || !this.sessionToken()) {
        return;
      }
      const existing = this.socketSlots[slotIndex];
      if (existing?.connected) return;
      if (existing) {
        existing.removeAllListeners();
        existing.disconnect();
        this.socketSlots[slotIndex] = null;
      }
      this.createSocketSlot(slotIndex);
    }, ChatService.FAILOVER_RECREATE_DELAY_MS);
  }

  private teardownAllSockets(): void {
    for (let i = 0; i < ChatService.SOCKET_POOL_SIZE; i += 1) {
      this.clearSlotTimer(i);
      const socket = this.socketSlots[i];
      if (socket) {
        socket.removeAllListeners();
        socket.disconnect();
        this.socketSlots[i] = null;
      }
    }
    this.seenMessageIds.clear();
    this.seenStatusBulkKeys.clear();
    this.seenMessageUpdateKeys.clear();
    this.seenCallSignalKeys.clear();
    this.recentTimedEventKeys.clear();
    this.lastClearedAtByConv.clear();
    this.activeSocketCount.set(0);
    this.connectionState.set('disconnected');
  }

  private recordDedupKey(set: Set<string>, key: string): boolean {
    if (set.has(key)) return false;
    set.add(key);
    if (set.size > ChatService.DEDUP_MAX_SIZE) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    return true;
  }

  private isDuplicateTimedKey(key: string, ttlMs: number): boolean {
    const now = Date.now();
    const prev = this.recentTimedEventKeys.get(key);
    if (prev !== undefined && now - prev < ttlMs) {
      return true;
    }
    this.recentTimedEventKeys.set(key, now);
    if (this.recentTimedEventKeys.size > ChatService.DEDUP_MAX_SIZE) {
      for (const [k, ts] of this.recentTimedEventKeys) {
        if (now - ts >= ttlMs || this.recentTimedEventKeys.size > ChatService.DEDUP_MAX_SIZE) {
          this.recentTimedEventKeys.delete(k);
        } else {
          break;
        }
      }
    }
    return false;
  }

  private buildCallSignalDedupKey(
    eventName: string,
    payload: unknown
  ): { key: string; ttlMs?: number } | null {
    const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    const callId = String(p['callId'] || '');
    if (!callId) return null;

    if (eventName === 'call:media-state') {
      const key = `${eventName}|${callId}|${String(p['fromUserId'] || '')}|a:${p['audioEnabled']}|v:${p['videoEnabled']}|e:${p['frameE2eeEnabled'] ?? ''}`;
      return { key, ttlMs: 2000 };
    }
    if (eventName === 'call:offer' || eventName === 'call:answer') {
      const desc = p['sdp'] as { type?: string; sdp?: string } | undefined;
      return {
        key: `${eventName}|${callId}|${desc?.type || ''}|${(desc?.sdp || '').slice(0, 64)}|${(desc?.sdp || '').length}`,
      };
    }
    if (eventName === 'call:ice-candidate') {
      const cand = p['candidate'] as
        | { candidate?: string; sdpMid?: string; sdpMLineIndex?: number }
        | undefined;
      return {
        key: `${eventName}|${callId}|${cand?.sdpMid ?? ''}|${cand?.sdpMLineIndex ?? ''}|${cand?.candidate ?? ''}`,
      };
    }
    if (eventName === 'call:caption' || eventName === 'call:translate-pref') {
      const encIv = (p['encryptedSignal'] as { iv?: string } | undefined)?.iv || '';
      const uid = String(p['captionId'] || p['prefId'] || encIv || '');
      if (uid) return { key: `${eventName}|${callId}|${uid}` };
      return null;
    }
    return { key: `${eventName}|${callId}|${String(p['reason'] || '')}` };
  }

  private reauthenticateSlot(
    socket: Socket,
    username: string,
    sessionToken: string,
    standby: boolean
  ): void {
    const visible = typeof document !== 'undefined' ? !document.hidden : true;
    socket.emit(
      'auth:login',
      {
        username,
        sessionToken,
        visible,
        clientInstanceId: this.clientInstanceId,
        standby,
      },
      async (res: AuthResponse) => {
        if (!res?.ok || !res.user) return;
        this.currentUser.set(res.user);
        if (!standby && res.contacts) {
          for (const c of res.contacts) {
            this.userDirectoryById.set(c.id, c);
          }
          this.contacts.set(this.sortContacts(res.contacts));
          this.contactsHasMore.set(Boolean(res.contactsHasMore));
          this.contactsTotal.set(Number(res.contactsTotal ?? res.contacts.length));
          await this.redecryptContacts();
          const active = this.activePeerId();
          if (active) {
            void this.loadConversation(active);
          }
        }
      }
    );
  }

  private createSocketSlot(slotIndex: number): Socket {
    const transports = ChatService.TRANSPORTS_BY_SLOT[slotIndex] ?? ['websocket', 'polling'];
    const socket = this.socketFactory(environment.backendUrl, {
      transports,
      autoConnect: true,
      reconnection: true,
      forceNew: true,
    });
    this.socketSlots[slotIndex] = socket;
    this.refreshConnectionStatus();

    socket.on('connect', () => {
      if (this.socketSlots[slotIndex] !== socket) return;
      this.clearSlotTimer(slotIndex);
      this.refreshConnectionStatus();
      const existing = this.currentUser();
      const token = this.sessionToken();
      if (existing && token) {
        const hasOtherConnected = this.socketSlots.some(
          (s, idx) => idx !== slotIndex && Boolean(s?.connected)
        );
        this.reauthenticateSlot(socket, existing.username, token, hasOtherConnected);
      }
    });

    socket.on('disconnect', () => {
      if (this.socketSlots[slotIndex] !== socket) return;
      this.refreshConnectionStatus();
      this.scheduleSlotFailover(slotIndex);
    });

    socket.on('connect_error', () => {
      if (this.socketSlots[slotIndex] !== socket) return;
      this.refreshConnectionStatus();
      this.scheduleSlotFailover(slotIndex);
    });

    socket.on('users:updated', (allUsers: UserProfile[]) => {
      this.mergeIncomingUsers(allUsers);
    });

    socket.on('message:new', (message: ChatMessage) => {
      if (message?.id && !this.recordDedupKey(this.seenMessageIds, message.id)) {
        return;
      }
      void this.handleIncomingMessage(message);
    });

    socket.on(
      'messages:status-bulk',
      (payload: { conversationId: string; messageIds: string[]; status: 'delivered' | 'read'; readBy?: string }) => {
        const key = `${payload.conversationId}|${payload.status}|${payload.readBy || ''}|${payload.messageIds.join(',')}`;
        if (!this.recordDedupKey(this.seenStatusBulkKeys, key)) return;
        this.handleStatusBulk(payload);
      }
    );

    socket.on('message:updated', (updated: ChatMessage) => {
      if (updated?.id) {
        const rxKey = (updated.reactions || [])
          .map((r) => `${r.userId}:${r.emoji}`)
          .join(',');
        const updateKey = `${updated.id}|${updated.deletedForEveryone ? 1 : 0}|${rxKey}|${updated.text || ''}|${updated.encrypted?.ciphertext?.slice(0, 16) || ''}`;
        if (!this.recordDedupKey(this.seenMessageUpdateKeys, updateKey)) return;
      }
      void this.handleMessageUpdated(updated);
    });

    socket.on('chat:cleared', (payload: { conversationId: string }) => {
      const now = Date.now();
      const prev = this.lastClearedAtByConv.get(payload.conversationId) || 0;
      if (now - prev < 1000) return;
      this.lastClearedAtByConv.set(payload.conversationId, now);
      this.handleChatCleared(payload.conversationId);
    });

    socket.on(
      'typing:update',
      (payload: { userId: string; peerId?: string; conversationId?: string; isTyping: boolean }) => {
        this.handleTypingUpdate(payload);
      }
    );

    const callEvents = [
      'call:incoming',
      'call:accepted',
      'call:offer',
      'call:answer',
      'call:ice-candidate',
      'call:media-state',
      'call:translate-pref',
      'call:caption',
      'call:ended',
      'call:sync-close',
    ];
    for (const eventName of callEvents) {
      socket.on(eventName, (payload: unknown) => {
        const dedup = this.buildCallSignalDedupKey(eventName, payload);
        if (dedup) {
          if (dedup.ttlMs !== undefined) {
            if (this.isDuplicateTimedKey(dedup.key, dedup.ttlMs)) return;
          } else if (!this.recordDedupKey(this.seenCallSignalKeys, dedup.key)) {
            return;
          }
        }
        this.callSignal$.next({ event: eventName, payload });
      });
    }

    return socket;
  }

  emitCallSignal<TRes = unknown>(
    event: string,
    payload: unknown,
    ack?: (res: TRes) => void
  ): boolean {
    const socket = this.getActiveSocket();
    if (!socket) return false;
    if (ack) {
      socket.emit(event, payload, ack);
    } else {
      socket.emit(event, payload);
    }
    return true;
  }

  async login(payload: LoginPayload): Promise<AuthResponse> {
    this.authError.set(null);
    this.intentionallyDisconnected = false;
    const socket = this.getActiveSocket() ?? this.ensureSocket();

    if (!socket.connected) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Could not connect to chat server at ' + environment.backendUrl));
        }, 20000);
        const onConnect = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onError = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Cannot reach Node.js Socket server at ' + environment.backendUrl));
        };
        const cleanup = () => {
          clearTimeout(timer);
          socket.off('connect', onConnect);
          socket.off('connect_error', onError);
        };
        socket.on('connect', onConnect);
        socket.on('connect_error', onError);
        socket.connect();
        if (socket.connected) {
          onConnect();
        }
      }).catch((err: Error) => {
        this.authError.set(err.message);
      });

      if (this.authError()) return { ok: false, error: this.authError() || 'Connection failed' };
    }

    const res = await this.authenticateSocket(payload);
    if (!res.ok || !res.user) {
      if (res.requireBiometric && !payload.biometricToken) {
        return res;
      }
      this.authError.set(res.error || 'Failed to sign in');
      return res;
    }

    if (res.sessionToken) {
      this.sessionToken.set(res.sessionToken);
      this.persistSession({
        username: res.user.username,
        sessionToken: res.sessionToken,
      });
    }

    const nextPeer = this.pendingChatWith();
    if (nextPeer) {
      this.pendingChatWith.set(null);
      void this.selectPeer(nextPeer);
    }
    return res;
  }

  private authenticateSocket(payload: LoginPayload): Promise<AuthResponse> {
    if (payload.password) {
      this.loginPassphrase = payload.password;
    }
    return new Promise((resolve) => {
      const socket = this.getActiveSocket() ?? this.ensureSocket();
      const visible = typeof document !== 'undefined' ? !document.hidden : true;
      socket.emit(
        'auth:login',
        { ...payload, visible, clientInstanceId: this.clientInstanceId, standby: false },
        async (res: AuthResponse) => {
          if (res?.ok && res.user) {
            this.currentUser.set(res.user);
            if (res.sessionToken) {
              this.sessionToken.set(res.sessionToken);
            }
            if (res.contacts) {
              for (const c of res.contacts) {
                this.userDirectoryById.set(c.id, c);
              }
              this.contacts.set(this.sortContacts(res.contacts));
              this.contactsHasMore.set(Boolean(res.contactsHasMore));
              this.contactsTotal.set(Number(res.contactsTotal ?? res.contacts.length));
            }
            await this.initializeE2eeAfterAuth(
              res.user,
              payload.password || this.loginPassphrase || undefined,
              res.e2eeKeyBackup ?? null
            );
            await this.redecryptContacts();
            const active = this.activePeerId();
            if (active) {
              void this.loadConversation(active);
            }
            this.ensureParallelSockets();
          }
          resolve(res || { ok: false, error: 'No response from server' });
        }
      );
    });
  }

  logout(): void {
    this.callSignal$.next({ event: 'local:logout', payload: null });
    this.stopTyping();
    this.clearSession();
    this.sessionToken.set(null);
    this.loginPassphrase = null;
    this.e2ee.resetSession();
    this.intentionallyDisconnected = true;
    this.teardownAllSockets();
    this.currentUser.set(null);
    this.contacts.set([]);
    this.contactsHasMore.set(false);
    this.loadingMoreContacts.set(false);
    this.contactsTotal.set(0);
    this.userDirectoryById.clear();
    this.activePeerId.set(null);
    this.messages.set([]);
    this.oldestMessageId = null;
    this.hasOlderMessages.set(false);
    this.loadingOlderMessages.set(false);
    this.lastServerFilterKey = '|all';
    this.typingByConversation.set({});
    this.replyingTo.set(null);
    this.authError.set(null);
  }

  async selectPeer(peerId: string | null): Promise<void> {
    this.stopTyping();
    this.replyingTo.set(null);
    this.activePeerId.set(peerId);

    if (!peerId) {
      this.messages.set([]);
      this.oldestMessageId = null;
      this.hasOlderMessages.set(false);
      return;
    }

    await this.loadConversation(peerId);
    this.markConversationAsRead(peerId);
  }

  private authHeaders(): Record<string, string> {
    const token = this.sessionToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  private async loadConversation(peerId: string): Promise<void> {
    const me = this.currentUser();
    if (!me) return;

    this.loadingMessages.set(true);
    this.oldestMessageId = null;
    this.hasOlderMessages.set(false);
    try {
      const data = await firstValueFrom(
        this.http.get<{
          messages: ChatMessage[];
          hasMore?: boolean;
          oldestId?: string | null;
        }>(
          `${environment.backendUrl}/api/messages/${encodeURIComponent(me.id)}/${encodeURIComponent(peerId)}?limit=${MESSAGES_PAGE_SIZE}`,
          { headers: this.authHeaders() }
        )
      );
      const rawMessages = data.messages || [];
      const decrypted: ChatMessage[] = [];
      for (const m of rawMessages) {
        decrypted.push(await this.decryptMessageIfNeeded(m));
      }
      if (this.activePeerId() === peerId) {
        this.messages.set(decrypted);
        this.oldestMessageId = data.oldestId ?? decrypted[0]?.id ?? null;
        this.hasOlderMessages.set(Boolean(data.hasMore));
      }
    } catch {
      if (this.activePeerId() === peerId) {
        this.messages.set([]);
        this.hasOlderMessages.set(false);
      }
    } finally {
      this.loadingMessages.set(false);
    }
  }

  async loadOlderMessages(): Promise<number> {
    const me = this.currentUser();
    const peerId = this.activePeerId();
    const beforeId = this.oldestMessageId;
    if (!me || !peerId || !beforeId || this.loadingOlderMessages() || !this.hasOlderMessages()) {
      return 0;
    }

    this.loadingOlderMessages.set(true);
    try {
      const data = await firstValueFrom(
        this.http.get<{
          messages: ChatMessage[];
          hasMore?: boolean;
          oldestId?: string | null;
        }>(
          `${environment.backendUrl}/api/messages/${encodeURIComponent(me.id)}/${encodeURIComponent(peerId)}?limit=${MESSAGES_PAGE_SIZE}&beforeId=${encodeURIComponent(beforeId)}`,
          { headers: this.authHeaders() }
        )
      );
      const rawBatch = data.messages || [];
      const decrypted: ChatMessage[] = [];
      for (const m of rawBatch) {
        decrypted.push(await this.decryptMessageIfNeeded(m));
      }
      if (this.activePeerId() === peerId && decrypted.length > 0) {
        this.messages.update((existing) => {
          const seen = new Set(existing.map((m) => m.id));
          const olderUnique = decrypted.filter((m) => !seen.has(m.id));
          return [...olderUnique, ...existing];
        });
        this.oldestMessageId = data.oldestId ?? decrypted[0]?.id ?? beforeId;
        this.hasOlderMessages.set(Boolean(data.hasMore));
      } else if (this.activePeerId() === peerId) {
        this.hasOlderMessages.set(false);
      }
      return decrypted.length;
    } catch {
      return 0;
    } finally {
      this.loadingOlderMessages.set(false);
    }
  }

  async loadMoreContacts(): Promise<number> {
    const me = this.currentUser();
    if (!me || this.loadingMoreContacts() || !this.contactsHasMore()) {
      return 0;
    }
    this.loadingMoreContacts.set(true);
    try {
      const offset = this.contacts().length;
      const search = encodeURIComponent(this.searchQuery().trim());
      const filter = encodeURIComponent(this.contactFilter());
      const data = await firstValueFrom(
        this.http.get<{
          users: ContactSummary[];
          hasMore?: boolean;
          total?: number;
        }>(
          `${environment.backendUrl}/api/users?currentUserId=${encodeURIComponent(me.id)}&offset=${offset}&limit=${CONTACTS_PAGE_SIZE}&search=${search}&filter=${filter}`,
          { headers: this.authHeaders() }
        )
      );
      const batch: ContactSummary[] = [];
      for (const c of data.users || []) {
        this.userDirectoryById.set(c.id, c);
        if (!c.lastMessage?.encrypted) {
          batch.push(c);
        } else {
          batch.push({ ...c, lastMessage: await this.decryptMessageIfNeeded(c.lastMessage) });
        }
      }
      if (this.currentUser()?.id === me.id) {
        this.contacts.update((existing) => {
          const seen = new Set(existing.map((c) => c.id));
          const fresh = batch.filter((c) => !seen.has(c.id));
          return [...existing, ...fresh];
        });
        this.contactsHasMore.set(Boolean(data.hasMore));
        if (typeof data.total === 'number') {
          this.contactsTotal.set(data.total);
        }
      }
      return batch.length;
    } catch {
      return 0;
    } finally {
      this.loadingMoreContacts.set(false);
    }
  }

  private async reloadContactsPageFromStart(): Promise<void> {
    const me = this.currentUser();
    if (!me) return;
    this.loadingMoreContacts.set(true);
    try {
      const search = encodeURIComponent(this.searchQuery().trim());
      const filter = encodeURIComponent(this.contactFilter());
      const data = await firstValueFrom(
        this.http.get<{
          users: ContactSummary[];
          hasMore?: boolean;
          total?: number;
        }>(
          `${environment.backendUrl}/api/users?currentUserId=${encodeURIComponent(me.id)}&offset=0&limit=${CONTACTS_PAGE_SIZE}&search=${search}&filter=${filter}`,
          { headers: this.authHeaders() }
        )
      );
      const batch: ContactSummary[] = [];
      for (const c of data.users || []) {
        this.userDirectoryById.set(c.id, c);
        if (!c.lastMessage?.encrypted) {
          batch.push(c);
        } else {
          batch.push({ ...c, lastMessage: await this.decryptMessageIfNeeded(c.lastMessage) });
        }
      }
      if (this.currentUser()?.id === me.id) {
        this.contacts.set(batch);
        this.contactsHasMore.set(Boolean(data.hasMore));
        if (typeof data.total === 'number') {
          this.contactsTotal.set(data.total);
        }
      }
    } catch {
      // Keep current list on transient fetch error
    } finally {
      this.loadingMoreContacts.set(false);
    }
  }

  async sendMessage(text: string, attachment: MessageAttachment | null = null): Promise<boolean> {
    const me = this.currentUser();
    const peerId = this.activePeerId();
    const initialSocket = this.getActiveSocket();
    if (!me || !peerId || !initialSocket) return false;

    const trimmed = text.trim();
    if (!trimmed && !attachment) return false;

    this.stopTyping();
    const replyTarget = this.replyingTo();
    this.replyingTo.set(null);

    const builtReply = replyTarget
      ? {
          id: replyTarget.id,
          senderId: replyTarget.senderId,
          senderName: replyTarget.senderId === me.id ? me.displayName : replyTarget.senderName,
          text:
            replyTarget.attachment && !replyTarget.text
              ? formatAttachmentLabel(replyTarget.attachment, replyTarget.type)
              : replyTarget.text,
        }
      : null;

    const peer = this.activePeer();
    const isExplicitJarvisPrompt = /^@(?:jarvis|bot)\b/i.test(trimmed);
    if (!isExplicitJarvisPrompt && this.e2ee.canEncryptForPeer(peer) && peer?.e2eePublicKey) {
      const msgType = attachment ? (attachment.kind || 'file') : 'text';
      const encryptedPayload = await this.e2ee.encryptChatPayload({
        senderId: me.id,
        recipientId: peerId,
        recipientPublicKey: peer.e2eePublicKey,
        conversationId: buildConversationId(me.id, peerId),
        text: trimmed,
        type: msgType,
        attachment,
        replyTo: builtReply,
      });

      const activeSocket = this.getActiveSocket() ?? initialSocket;
      if (!activeSocket.connected) return false;
      return new Promise((resolve) => {
        activeSocket.emit(
          'message:send',
          {
            recipientId: peerId,
            type: msgType,
            encryptedPayload,
          },
          (res: { ok: boolean }) => {
            resolve(Boolean(res?.ok));
          }
        );
      });
    }

    const activeSocket = this.getActiveSocket() ?? initialSocket;
    if (!activeSocket.connected) return false;
    return new Promise((resolve) => {
      activeSocket.emit(
        'message:send',
        {
          recipientId: peerId,
          text: trimmed,
          attachment,
          replyTo: builtReply,
        },
        (res: { ok: boolean }) => {
          resolve(Boolean(res?.ok));
        }
      );
    });
  }

  notifyTyping(): void {
    const peerId = this.activePeerId();
    const socket = this.getActiveSocket();
    if (!peerId || !socket) return;

    if (!this.isTypingSent) {
      this.isTypingSent = true;
      socket.emit('typing:start', { recipientId: peerId });
    }

    if (this.typingTimeout) {
      clearTimeout(this.typingTimeout);
    }
    this.typingTimeout = setTimeout(() => {
      this.stopTyping();
    }, 1500);
  }

  stopTyping(): void {
    if (this.typingTimeout) {
      clearTimeout(this.typingTimeout);
      this.typingTimeout = null;
    }
    const socket = this.getActiveSocket();
    if (this.isTypingSent && socket && this.activePeerId()) {
      socket.emit('typing:stop', { recipientId: this.activePeerId() });
    }
    this.isTypingSent = false;
  }

  markConversationAsRead(peerId: string): void {
    const me = this.currentUser();
    const socket = this.getActiveSocket();
    if (!me || !socket) return;

    socket.emit('messages:read', { peerId });
    this.contacts.update((list) =>
      list.map((c) => (c.id === peerId ? { ...c, unreadCount: 0 } : c))
    );
  }

  reactToMessage(messageId: string, emoji: string): void {
    const socket = this.getActiveSocket();
    if (!socket) return;
    socket.emit('message:react', { messageId, emoji });
  }

  deleteMessageForEveryone(messageId: string): void {
    const socket = this.getActiveSocket();
    if (!socket) return;
    socket.emit('message:delete', { messageId });
  }

  clearActiveChat(): void {
    const peerId = this.activePeerId();
    const socket = this.getActiveSocket();
    if (!peerId || !socket) return;
    socket.emit('chat:clear', { peerId });
  }

  async fetchAvailableUsers(): Promise<UserProfile[]> {
    try {
      const data = await firstValueFrom(
        this.http.get<{ users: UserProfile[] }>(`${environment.backendUrl}/api/users`)
      );
      return (data.users || []).filter((u) => !u.isBot);
    } catch {
      return [];
    }
  }

  async createUser(payload: CreateUserPayload): Promise<CreateUserResponse> {
    const socket = this.getActiveSocket();
    if (socket && this.currentUser()) {
      return new Promise((resolve) => {
        socket.emit('user:create', payload, (res: CreateUserResponse) => {
          if (res?.ok && res.user) {
            this.ensureContactInList(res.user);
          }
          resolve(res || { ok: false, error: 'Failed to create user' });
        });
      });
    }

    try {
      const res = await firstValueFrom(
        this.http.post<CreateUserResponse>(`${environment.backendUrl}/api/users`, payload)
      );
      if (res?.ok && res.user && this.currentUser()) {
        this.ensureContactInList(res.user);
      }
      return res;
    } catch (err: unknown) {
      const httpErr = err as { error?: CreateUserResponse };
      return httpErr?.error || { ok: false, error: 'Could not reach backend server.' };
    }
  }

  openUserTab(username: string): void {
    if (typeof window === 'undefined') return;
    const me = this.currentUser();
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('user', username);
    if (me?.username && me.username !== username) {
      url.searchParams.set('chatWith', me.username);
    }
    window.open(url.toString(), '_blank', 'noopener');
  }

  private ensureContactInList(user: UserProfile): void {
    const me = this.currentUser();
    if (!me || user.id === me.id) return;
    this.contacts.update((list) => {
      if (list.some((c) => c.id === user.id)) return list;
      return this.sortContacts([...list, { ...user, lastMessage: null, unreadCount: 0 }]);
    });
  }

  updateProfile(displayName: string, about: string): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = this.getActiveSocket();
      if (!socket) {
        resolve(false);
        return;
      }
      socket.emit('user:update-profile', { displayName, about }, (res: AuthResponse) => {
        if (res?.ok && res.user) {
          this.currentUser.set(res.user);
          resolve(true);
        } else {
          resolve(false);
        }
      });
    });
  }

  changePassword(currentPassword: string, newPassword: string): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      const socket = this.getActiveSocket();
      if (!socket) {
        resolve({ ok: false, error: 'Not connected to server.' });
        return;
      }
      socket.emit(
        'user:change-password',
        { currentPassword, newPassword },
        async (res: AuthResponse) => {
          if (res?.ok && res.user) {
            this.currentUser.set(res.user);
            this.loginPassphrase = newPassword;
            await this.e2ee
              .rewrapBackupWithPassword(newPassword, (pub, backup) =>
                this.publishE2eeKeys(pub, backup)
              )
              .catch(() => false);
          }
          resolve({ ok: Boolean(res?.ok), error: res?.error });
        }
      );
    });
  }

  async unlockE2eeWithPassword(passphrase: string): Promise<boolean> {
    const me = this.currentUser();
    if (!me || !passphrase) return false;
    const ok = await this.e2ee.unlockWithPassphrase(passphrase, me.e2eePublicKey || null);
    if (ok) {
      this.loginPassphrase = passphrase;
      await this.redecryptLoadedState();
    }
    return ok;
  }

  async importE2eeRecoveryKey(jsonText: string): Promise<boolean> {
    const ok = await this.e2ee.importRecoveryBundle(jsonText);
    if (ok) {
      const pub = this.e2ee.getActivePublicKey();
      if (pub) {
        await this.publishE2eeKeys(pub, null);
      }
      await this.redecryptLoadedState();
    }
    return ok;
  }

  async rotateE2eeKeys(): Promise<boolean> {
    const pub = await this.e2ee.rotateKeys(this.loginPassphrase, (nextPub, backup) =>
      this.publishE2eeKeys(nextPub, backup)
    );
    return Boolean(pub);
  }

  private async initializeE2eeAfterAuth(
    user: UserProfile,
    password: string | undefined,
    serverBackup: E2eeEncryptedBackup | null
  ): Promise<void> {
    try {
      await this.e2ee.ensureInitializedForUser({
        user,
        password,
        backup: serverBackup,
        publishKeys: (pub, backup) => this.publishE2eeKeys(pub, backup),
      });
    } catch {
      // Non-fatal fallback in insecure/unsupported environments
    }
  }

  private async publishE2eeKeys(
    publicKey: E2eePublicKeyBundle,
    encryptedBackup: E2eeEncryptedBackup | null
  ): Promise<void> {
    const socket = this.getActiveSocket();
    if (socket) {
      await new Promise<void>((resolve) => {
        socket.emit(
          'user:set-e2ee-keys',
          { publicKey, encryptedBackup },
          (res: AuthResponse) => {
            if (res?.ok && res.user) {
              this.currentUser.set(res.user);
            }
            resolve();
          }
        );
      });
      return;
    }

    const me = this.currentUser();
    const token = this.sessionToken();
    if (!me || !token) return;
    try {
      const res = await firstValueFrom(
        this.http.post<AuthResponse>(`${environment.backendUrl}/api/e2ee/keys`, {
          userId: me.id,
          sessionToken: token,
          publicKey,
          encryptedBackup,
        })
      );
      if (res?.ok && res.user) {
        this.currentUser.set(res.user);
      }
    } catch {
      // Ignore HTTP key publish error if socket reconnects next
    }
  }

  private async decryptMessageIfNeeded(msg: ChatMessage): Promise<ChatMessage> {
    const me = this.currentUser();
    if (!me || !msg.encrypted || msg.deletedForEveryone) return msg;
    const senderPub =
      msg.senderId === me.id
        ? this.e2ee.getActivePublicKey() || me.e2eePublicKey || null
        : this.contacts().find((c) => c.id === msg.senderId)?.e2eePublicKey ||
          this.userDirectoryById.get(msg.senderId)?.e2eePublicKey ||
          null;
    return this.e2ee.decryptChatMessage(msg, me.id, senderPub);
  }

  private async redecryptContacts(): Promise<void> {
    const list = this.contacts();
    if (list.length === 0) return;
    const updated = await Promise.all(
      list.map(async (contact) => {
        if (!contact.lastMessage?.encrypted) return contact;
        const decryptedLast = await this.decryptMessageIfNeeded(contact.lastMessage);
        return { ...contact, lastMessage: decryptedLast };
      })
    );
    this.contacts.set(this.sortContacts(updated));
  }

  private async redecryptLoadedState(): Promise<void> {
    await this.redecryptContacts();
    const active = this.activePeerId();
    if (active) {
      await this.loadConversation(active);
    }
  }

  setRequireBiometric(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      const socket = this.getActiveSocket();
      if (!socket) {
        resolve({ ok: false, error: 'Not connected to server.' });
        return;
      }
      socket.emit('user:set-biometric-required', { enabled }, (res: AuthResponse) => {
        if (res?.ok && res.user) {
          this.currentUser.set(res.user);
        }
        resolve({ ok: Boolean(res?.ok), error: res?.error });
      });
    });
  }

  clearBiometrics(): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = this.getActiveSocket();
      if (!socket) {
        resolve(false);
        return;
      }
      socket.emit('user:clear-biometrics', {}, (res: AuthResponse) => {
        if (res?.ok && res.user) {
          this.currentUser.set(res.user);
          resolve(true);
        } else {
          resolve(false);
        }
      });
    });
  }

  async registerBiometric(label = 'Device Biometric'): Promise<{ ok: boolean; error?: string }> {
    const me = this.currentUser();
    const token = this.sessionToken();
    if (!me || !token) {
      return { ok: false, error: 'Sign in first before registering biometrics.' };
    }
    if (!isDomainWebAuthnSupported()) {
      return {
        ok: false,
        error: 'Biometric passkeys require HTTPS (or localhost) with a domain name rather than a raw IP.',
      };
    }

    try {
      const rpId = window.location.hostname;
      const optRes = await firstValueFrom(
        this.http.post<{
          ok: boolean;
          error?: string;
          options?: {
            challenge: string;
            rp: { name: string; id: string };
            user: { id: string; name: string; displayName: string };
            pubKeyCredParams: PublicKeyCredentialParameters[];
            authenticatorSelection: AuthenticatorSelectionCriteria;
            excludeCredentials: { id: string; type: 'public-key' }[];
            timeout: number;
          };
        }>(`${environment.backendUrl}/api/auth/webauthn/register-options`, {
          userId: me.id,
          sessionToken: token,
          rpId,
        })
      );
      if (!optRes?.ok || !optRes.options) {
        return { ok: false, error: optRes?.error || 'Could not start biometric setup.' };
      }

      const opts = optRes.options;
      const created = (await navigator.credentials.create({
        publicKey: {
          challenge: base64UrlToUint8Array(opts.challenge),
          rp: opts.rp,
          user: {
            id: base64UrlToUint8Array(opts.user.id),
            name: opts.user.name,
            displayName: opts.user.displayName,
          },
          pubKeyCredParams: opts.pubKeyCredParams,
          authenticatorSelection: opts.authenticatorSelection,
          excludeCredentials: (opts.excludeCredentials || []).map((c) => ({
            id: base64UrlToUint8Array(c.id),
            type: 'public-key',
          })),
          timeout: opts.timeout,
        },
      })) as PublicKeyCredential | null;

      if (!created) {
        return { ok: false, error: 'Biometric prompt was cancelled.' };
      }

      const attestation = created.response as AuthenticatorAttestationResponse;
      const spkiBuffer =
        typeof attestation.getPublicKey === 'function' ? attestation.getPublicKey() : null;
      const alg =
        typeof attestation.getPublicKeyAlgorithm === 'function'
          ? attestation.getPublicKeyAlgorithm()
          : -7;

      const verifyRes = await firstValueFrom(
        this.http.post<{ ok: boolean; user?: UserProfile; error?: string }>(
          `${environment.backendUrl}/api/auth/webauthn/register-verify`,
          {
            userId: me.id,
            sessionToken: token,
            challenge: opts.challenge,
            credential: {
              id: created.id,
              label,
              response: {
                clientDataJSON: bufferToBase64Url(attestation.clientDataJSON),
                attestationObject: bufferToBase64Url(attestation.attestationObject),
                publicKeySpki: spkiBuffer ? bufferToBase64Url(spkiBuffer) : null,
                publicKeyAlgorithm: alg,
              },
            },
          }
        )
      );
      if (verifyRes?.ok && verifyRes.user) {
        this.currentUser.set(verifyRes.user);
        return { ok: true };
      }
      return { ok: false, error: verifyRes?.error || 'Biometric registration failed.' };
    } catch (err: unknown) {
      const httpErr = err as { error?: { error?: string }; message?: string };
      return {
        ok: false,
        error: httpErr?.error?.error || httpErr?.message || 'Biometric registration was cancelled or failed.',
      };
    }
  }

  async loginWithBiometric(username: string): Promise<boolean> {
    this.authError.set(null);
    const trimmed = username.trim();
    if (!trimmed) {
      this.authError.set('Enter your username to verify biometrics.');
      return false;
    }
    if (!isDomainWebAuthnSupported()) {
      this.authError.set(
        'Biometric passkeys require HTTPS (or localhost) with a domain name rather than a raw IP.'
      );
      return false;
    }

    try {
      const rpId = window.location.hostname;
      const optRes = await firstValueFrom(
        this.http.post<{
          ok: boolean;
          error?: string;
          options?: {
            challenge: string;
            rpId: string;
            allowCredentials: { id: string; type: 'public-key' }[];
            userVerification: UserVerificationRequirement;
            timeout: number;
          };
        }>(`${environment.backendUrl}/api/auth/webauthn/login-options`, {
          username: trimmed,
          rpId,
        })
      );
      if (!optRes?.ok || !optRes.options) {
        this.authError.set(optRes?.error || 'Biometric login unavailable.');
        return false;
      }

      const opts = optRes.options;
      const assertion = (await navigator.credentials.get({
        publicKey: {
          challenge: base64UrlToUint8Array(opts.challenge),
          rpId: opts.rpId,
          allowCredentials: opts.allowCredentials.map((c) => ({
            id: base64UrlToUint8Array(c.id),
            type: 'public-key',
          })),
          userVerification: opts.userVerification,
          timeout: opts.timeout,
        },
      })) as PublicKeyCredential | null;

      if (!assertion) {
        this.authError.set('Biometric verification was cancelled.');
        return false;
      }

      const assertRes = assertion.response as AuthenticatorAssertionResponse;
      const verifyRes = await firstValueFrom(
        this.http.post<{ ok: boolean; biometricToken?: string; error?: string }>(
          `${environment.backendUrl}/api/auth/webauthn/login-verify`,
          {
            username: trimmed,
            challenge: opts.challenge,
            credential: {
              id: assertion.id,
              response: {
                clientDataJSON: bufferToBase64Url(assertRes.clientDataJSON),
                authenticatorData: bufferToBase64Url(assertRes.authenticatorData),
                signature: bufferToBase64Url(assertRes.signature),
              },
            },
          }
        )
      );

      if (!verifyRes?.ok || !verifyRes.biometricToken) {
        this.authError.set(verifyRes?.error || 'Biometric verification failed.');
        return false;
      }

      const loginRes = await this.login({
        username: trimmed,
        biometricToken: verifyRes.biometricToken,
      });
      return loginRes.ok;
    } catch (err: unknown) {
      const httpErr = err as { error?: { error?: string }; message?: string };
      this.authError.set(
        httpErr?.error?.error || httpErr?.message || 'Biometric verification failed or was cancelled.'
      );
      return false;
    }
  }

  private mergeIncomingUsers(allUsers: UserProfile[]): void {
    const me = this.currentUser();
    if (!me) return;

    for (const u of allUsers) {
      this.userDirectoryById.set(u.id, u);
    }

    const updatedMe = allUsers.find((u) => u.id === me.id);
    if (updatedMe) {
      this.currentUser.set(updatedMe);
    }

    const remotePeerCount = allUsers.filter((u) => u.id !== me.id).length;
    if (!this.searchQuery().trim() && this.contactFilter() === 'all') {
      this.contactsTotal.set(remotePeerCount);
    }

    const existingMap = new Map(this.contacts().map((c) => [c.id, c]));
    if (this.contactsHasMore() || this.searchQuery().trim() || this.contactFilter() !== 'all') {
      const updatedExisting: ContactSummary[] = this.contacts().map((existing) => {
        const fresh = this.userDirectoryById.get(existing.id);
        return fresh
          ? {
              ...fresh,
              lastMessage: existing.lastMessage ?? null,
              unreadCount: existing.unreadCount ?? 0,
            }
          : existing;
      });
      this.contacts.set(updatedExisting);
      void this.redecryptContacts();
      return;
    }

    const merged: ContactSummary[] = allUsers
      .filter((u) => u.id !== me.id)
      .map((u) => {
        const prev = existingMap.get(u.id);
        return {
          ...u,
          lastMessage: prev?.lastMessage ?? null,
          unreadCount: prev?.unreadCount ?? 0,
        };
      });

    this.contacts.set(this.sortContacts(merged));
    this.contactsHasMore.set(false);
    void this.redecryptContacts();
  }

  private async handleIncomingMessage(rawMessage: ChatMessage): Promise<void> {
    const me = this.currentUser();
    if (!me) return;

    const message = await this.decryptMessageIfNeeded(rawMessage);
    if (this.currentUser()?.id !== me.id) return;

    const activePeer = this.activePeerId();
    const activeConvId = activePeer ? buildConversationId(me.id, activePeer) : null;
    const isForActiveChat = activeConvId === message.conversationId;

    if (isForActiveChat) {
      this.messages.update((list) =>
        list.some((m) => m.id === message.id) ? list : [...list, message]
      );
      if (message.senderId !== me.id && activePeer) {
        this.markConversationAsRead(activePeer);
      }
    } else if (message.senderId !== me.id) {
      this.playIncomingTone();
    }

    const isHidden = typeof document !== 'undefined' ? document.hidden : false;
    if (message.senderId !== me.id && (!isForActiveChat || isHidden)) {
      this.incomingMessageAlert$.next(message);
    }
    if (message.isBotReply) {
      this.botReply$.next(message);
    }

    // Determine which contact row owns this conversation
    const participants = message.conversationId.split(':');
    const peerId = participants.find((id) => id !== me.id);
    if (!peerId) return;

    this.contacts.update((list) => {
      const exists = list.some((contact) => contact.id === peerId);
      let nextList = list;
      if (!exists) {
        const dirPeer = this.userDirectoryById.get(peerId);
        if (dirPeer) {
          nextList = [...list, { ...dirPeer, lastMessage: null, unreadCount: 0 }];
        }
      }
      const updated = nextList.map((contact) => {
        if (contact.id !== peerId) return contact;
        const shouldIncrementUnread = !isForActiveChat && message.senderId !== me.id;
        return {
          ...contact,
          lastMessage: message,
          unreadCount: shouldIncrementUnread ? (contact.unreadCount || 0) + 1 : isForActiveChat ? 0 : contact.unreadCount || 0,
        };
      });
      return this.sortContacts(updated);
    });
  }

  private handleStatusBulk(payload: {
    conversationId: string;
    messageIds: string[];
    status: 'delivered' | 'read';
    readBy?: string;
  }): void {
    const me = this.currentUser();
    if (!me) return;

    const idSet = new Set(payload.messageIds);
    const activePeer = this.activePeerId();
    const activeConvId = activePeer ? buildConversationId(me.id, activePeer) : null;

    if (activeConvId === payload.conversationId) {
      this.messages.update((list) =>
        list.map((msg) => (idSet.has(msg.id) ? { ...msg, status: payload.status } : msg))
      );
    }

    const peerId = payload.conversationId.split(':').find((id) => id !== me.id);
    if (!peerId) return;

    this.contacts.update((list) =>
      list.map((c) => {
        if (c.id !== peerId) return c;
        const nextLast =
          c.lastMessage && idSet.has(c.lastMessage.id)
            ? { ...c.lastMessage, status: payload.status }
            : c.lastMessage;
        const nextUnread = payload.readBy === me.id ? 0 : c.unreadCount;
        return { ...c, lastMessage: nextLast, unreadCount: nextUnread };
      })
    );
  }

  private async handleMessageUpdated(rawUpdated: ChatMessage): Promise<void> {
    const me = this.currentUser();
    if (!me) return;

    const updated = await this.decryptMessageIfNeeded(rawUpdated);
    if (this.currentUser()?.id !== me.id) return;

    const activePeer = this.activePeerId();
    const activeConvId = activePeer ? buildConversationId(me.id, activePeer) : null;
    if (activeConvId === updated.conversationId) {
      this.messages.update((list) => list.map((m) => (m.id === updated.id ? updated : m)));
    }

    this.contacts.update((list) =>
      list.map((c) => (c.lastMessage?.id === updated.id ? { ...c, lastMessage: updated } : c))
    );
  }

  private handleChatCleared(conversationId: string): void {
    const me = this.currentUser();
    if (!me) return;

    const activePeer = this.activePeerId();
    const activeConvId = activePeer ? buildConversationId(me.id, activePeer) : null;
    if (activeConvId === conversationId) {
      this.messages.set([]);
    }

    const peerId = conversationId.split(':').find((id) => id !== me.id);
    if (!peerId) return;

    this.contacts.update((list) =>
      list.map((c) => (c.id === peerId ? { ...c, lastMessage: null, unreadCount: 0 } : c))
    );
  }

  private handleTypingUpdate(payload: {
    userId: string;
    peerId?: string;
    conversationId?: string;
    isTyping: boolean;
  }): void {
    const me = this.currentUser();
    if (!me) return;

    const convId =
      payload.conversationId ||
      (payload.peerId ? buildConversationId(payload.userId, payload.peerId) : buildConversationId(me.id, payload.userId));

    const label = payload.userId === 'whatsbot' ? 'J.A.R.V.I.S. is thinking...' : 'typing...';

    this.typingByConversation.update((map) => {
      const next = { ...map };
      if (payload.isTyping) {
        next[convId] = label;
      } else {
        delete next[convId];
      }
      return next;
    });
  }

  private sortContacts(list: ContactSummary[]): ContactSummary[] {
    return [...list].sort((a, b) => {
      const aTime = a.lastMessage ? Date.parse(a.lastMessage.createdAt) : a.isBot ? Number.MAX_SAFE_INTEGER : 0;
      const bTime = b.lastMessage ? Date.parse(b.lastMessage.createdAt) : b.isBot ? Number.MAX_SAFE_INTEGER : 0;
      if (bTime !== aTime) return bTime - aTime;
      if (a.isBot !== b.isBot) return a.isBot ? -1 : 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
  }

  private playIncomingTone(): void {
    if (!this.soundEnabled() || typeof window === 'undefined') return;
    try {
      const AudioContextCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextCtor) return;
      if (!this.audioCtx) {
        this.audioCtx = new AudioContextCtor();
      }
      if (this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume();
      }
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, this.audioCtx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, this.audioCtx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.05, this.audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, this.audioCtx.currentTime + 0.16);
      osc.connect(gain);
      gain.connect(this.audioCtx.destination);
      osc.start();
      osc.stop(this.audioCtx.currentTime + 0.17);
    } catch {
      // Audio playback blocked prior to user gesture; safe to ignore
    }
  }
}
