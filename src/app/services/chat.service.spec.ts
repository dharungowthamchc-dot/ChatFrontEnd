import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ChatService, CONTACTS_PAGE_SIZE, MESSAGES_PAGE_SIZE } from './chat.service';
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
