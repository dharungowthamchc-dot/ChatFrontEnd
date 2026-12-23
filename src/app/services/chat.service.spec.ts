import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ChatService, CONTACTS_PAGE_SIZE, MESSAGES_PAGE_SIZE } from './chat.service';
import type { Socket } from 'socket.io-client';
import { environment } from '../../environments/environment';
import type { ChatMessage, ContactSummary, UserProfile } from '../models/chat.models';

function makeUser(id: string): UserProfile {
  return {
    id,
    username: id,
    displayName: id.toUpperCase(),
    phone: '',
    about: 'Hi',
    avatarColor: '#00a884',
    isBot: false,
    online: true,
    lastSeen: '2026-12-22T00:00:00.000Z',
  };
}

function makeMessage(id: string, text: string, tsOffset = 0): ChatMessage {
  return {
    id,
    conversationId: 'alice:bob',
    senderId: 'bob',
    senderName: 'Bob',
    recipientId: 'alice',
    text,
    type: 'text',
    replyTo: null,
    attachment: null,
    reactions: [],
    status: 'read',
    isBotReply: false,
    deletedForEveryone: false,
    createdAt: new Date(1700000000000 + tsOffset * 1000).toISOString(),
  };
}

describe('ChatService scroll pagination for messages and contacts', () => {
  let chat: ChatService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    chat = TestBed.inject(ChatService);
    httpMock = TestBed.inject(HttpTestingController);
    chat.currentUser.set(makeUser('alice'));
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('loads latest messages first and prepends previous pages on loadOlderMessages()', async () => {
    const selectPromise = chat.selectPeer('bob');

    const firstReq = httpMock.expectOne(
      `${environment.backendUrl}/api/messages/alice/bob?limit=${MESSAGES_PAGE_SIZE}`
    );
    const latestBatch = [makeMessage('m2', 'Latest 2', 2), makeMessage('m3', 'Latest 3', 3)];
    firstReq.flush({ messages: latestBatch, hasMore: true, oldestId: 'm2' });
    await selectPromise;

    expect(chat.messages().map((m) => m.id)).toEqual(['m2', 'm3']);
    expect(chat.hasOlderMessages()).toBe(true);

    const olderPromise = chat.loadOlderMessages();
    const olderReq = httpMock.expectOne(
      `${environment.backendUrl}/api/messages/alice/bob?limit=${MESSAGES_PAGE_SIZE}&beforeId=m2`
    );
    olderReq.flush({
      messages: [makeMessage('m1', 'Oldest 1', 1)],
      hasMore: false,
      oldestId: 'm1',
    });

    const loadedCount = await olderPromise;
    expect(loadedCount).toBe(1);
    expect(chat.messages().map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(chat.hasOlderMessages()).toBe(false);
  });

  it('appends next contact page on loadMoreContacts() without duplicating loaded users', async () => {
    const c1: ContactSummary = { ...makeUser('bob'), lastMessage: null, unreadCount: 0 };
    const c2: ContactSummary = { ...makeUser('charlie'), lastMessage: null, unreadCount: 0 };
    chat.contacts.set([c1]);
    chat.contactsHasMore.set(true);
    chat.contactsTotal.set(2);

    const loadPromise = chat.loadMoreContacts();
    const req = httpMock.expectOne(
      `${environment.backendUrl}/api/users?currentUserId=alice&offset=1&limit=${CONTACTS_PAGE_SIZE}&search=&filter=all`
    );
    req.flush({ users: [c1, c2], hasMore: false, total: 2 });

    await loadPromise;
    expect(chat.contacts().map((c) => c.id)).toEqual(['bob', 'charlie']);
    expect(chat.contactsHasMore()).toBe(false);
  });
});

class FakeSocket {
  connected = false;
  readonly emitted: Array<{ event: string; payload: unknown; ack?: (res: unknown) => void }> = [];
  private readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(readonly options?: { transports?: string[] }) {}

  on(event: string, handler: (...args: unknown[]) => void): this {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set());
    }
    this.handlers.get(event)!.add(handler);
    return this;
  }

  once(event: string, handler: (...args: unknown[]) => void): this {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      handler(...args);
    };
    return this.on(event, wrapped);
  }

  off(event: string, handler: (...args: unknown[]) => void): this {
    this.handlers.get(event)?.delete(handler);
    return this;
  }

  removeAllListeners(): this {
    this.handlers.clear();
    return this;
  }

  connect(): this {
    this.connected = true;
    this.trigger('connect');
    return this;
  }

  disconnect(): this {
    this.connected = false;
    return this;
  }

  emit(event: string, payload?: unknown, ack?: (res: unknown) => void): this {
    this.emitted.push({ event, payload, ack });
    if (event === 'user:set-e2ee-keys' && ack) {
      ack({ ok: true });
    }
    return this;
  }

  trigger(event: string, ...args: unknown[]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      fn(...args);
    }
  }
}

describe('ChatService parallel multi-socket failover', () => {
  let chat: ChatService;
  let httpMock: HttpTestingController;
  let createdSockets: Array<{ fake: FakeSocket; opts?: { transports?: string[] } }>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    createdSockets = [];
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    chat = TestBed.inject(ChatService);
    httpMock = TestBed.inject(HttpTestingController);
    (
      chat as unknown as { e2ee: { ensureInitializedForUser: () => Promise<boolean> } }
    ).e2ee.ensureInitializedForUser = async () => true;
    (
      chat as unknown as {
        socketFactory: (url: string, opts?: { transports?: string[] }) => Socket;
      }
    ).socketFactory = (_url, opts) => {
      const fake = new FakeSocket(opts);
      createdSockets.push({ fake, opts });
      return fake as unknown as Socket;
    };
  });

  afterEach(() => {
    chat.logout();
    httpMock.verify();
  });

  it('keeps connected state, routes traffic over standby slot, and recreates failed slot in parallel', async () => {
    const alice = makeUser('alice');
    const bob: ContactSummary = { ...makeUser('bob'), lastMessage: null, unreadCount: 0 };

    const loginPromise = chat.login({ username: 'alice', password: 'secret' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createdSockets.length).toBe(1);
    expect(createdSockets[0].opts?.transports).toEqual(['websocket', 'polling']);

    const socket0 = createdSockets[0].fake;
    const auth0 = socket0.emitted.find((e) => e.event === 'auth:login');
    expect(auth0).toBeDefined();
    expect((auth0!.payload as { standby?: boolean }).standby).toBe(false);
    auth0!.ack?.({
      ok: true,
      user: alice,
      contacts: [bob],
      contactsHasMore: false,
      contactsTotal: 1,
      sessionToken: 'tok-parallel',
    });

    const loginRes = await loginPromise;
    expect(loginRes.ok).toBe(true);

    // Parallel backup socket created automatically after login
    expect(createdSockets.length).toBe(2);
    expect(createdSockets[1].opts?.transports).toEqual(['polling', 'websocket']);
    const socket1 = createdSockets[1].fake;
    socket1.connect();

    const auth1 = socket1.emitted.find((e) => e.event === 'auth:login');
    expect(auth1).toBeDefined();
    expect((auth1!.payload as { standby?: boolean; clientInstanceId?: string }).standby).toBe(true);
    expect((auth1!.payload as { clientInstanceId?: string }).clientInstanceId).toBe(
      chat.clientInstanceId
    );
    auth1!.ack?.({ ok: true, user: alice });

    expect(chat.connectionState()).toBe('connected');
    expect(chat.activeSocketCount()).toBe(2);

    // Drop primary socket -> standby preserves connected status and absorbs emits immediately
    socket0.connected = false;
    socket0.trigger('disconnect', 'transport close');
    expect(chat.connectionState()).toBe('connected');
    expect(chat.activeSocketCount()).toBe(1);

    const selectPromise = chat.selectPeer('bob');
    httpMock
      .expectOne(`${environment.backendUrl}/api/messages/alice/bob?limit=${MESSAGES_PAGE_SIZE}`)
      .flush({ messages: [], hasMore: false, oldestId: null });
    await selectPromise;

    const sendPromise = chat.sendMessage('Sent via standby socket');
    const sentOn1 = socket1.emitted.find((e) => e.event === 'message:send');
    expect(sentOn1).toBeDefined();
    expect(socket0.emitted.some((e) => e.event === 'message:send')).toBe(false);
    sentOn1!.ack?.({ ok: true });
    expect(await sendPromise).toBe(true);

    expect(chat.emitCallSignal('call:ice-candidate', { callId: 'c1', candidate: { candidate: 'c' } })).toBe(
      true
    );
    expect(socket1.emitted.some((e) => e.event === 'call:ice-candidate')).toBe(true);

    // Parallel failover timer replaces the dead slot 0 cleanly
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(createdSockets.length).toBe(3);
    const socket0Replacement = createdSockets[2].fake;
    socket0Replacement.connect();
    const authReplacement = socket0Replacement.emitted.find((e) => e.event === 'auth:login');
    expect(authReplacement).toBeDefined();
    authReplacement!.ack?.({ ok: true, user: alice });
    expect(chat.activeSocketCount()).toBe(2);
  });

  it('deduplicates message:new and call events received concurrently across both parallel sockets', async () => {
    const alice = makeUser('alice');
    const bob: ContactSummary = { ...makeUser('bob'), lastMessage: null, unreadCount: 0 };

    const loginPromise = chat.login({ username: 'alice', password: 'secret' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const socket0 = createdSockets[0].fake;
    socket0.emitted
      .find((e) => e.event === 'auth:login')!
      .ack?.({ ok: true, user: alice, contacts: [bob], sessionToken: 'tok-dedup' });
    await loginPromise;

    const socket1 = createdSockets[1].fake;
    socket1.connect();
    socket1.emitted.find((e) => e.event === 'auth:login')!.ack?.({ ok: true, user: alice });

    const selectPromise = chat.selectPeer('bob');
    httpMock
      .expectOne(`${environment.backendUrl}/api/messages/alice/bob?limit=${MESSAGES_PAGE_SIZE}`)
      .flush({ messages: [], hasMore: false, oldestId: null });
    await selectPromise;

    const incomingMsg = makeMessage('dup-msg-1', 'Delivered once', 5);
    socket0.trigger('message:new', incomingMsg);
    socket1.trigger('message:new', incomingMsg);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(chat.messages().filter((m) => m.id === 'dup-msg-1').length).toBe(1);

    const receivedCalls: string[] = [];
    const sub = chat.callSignal$.subscribe((sig) => receivedCalls.push(sig.event));
    const offerPayload = { callId: 'call-dup-1', sdp: { type: 'offer', sdp: 'v=0\r\no=- 1 2' } };
    socket0.trigger('call:offer', offerPayload);
    socket1.trigger('call:offer', offerPayload);
    sub.unsubscribe();
    expect(receivedCalls).toEqual(['call:offer']);
  });
});
