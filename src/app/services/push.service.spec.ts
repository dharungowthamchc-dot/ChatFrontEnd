import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { PushService } from './push.service';
import { CallService } from './call.service';
import { ChatService } from './chat.service';

describe('PushService & CallService notification actions', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
  });

  it('queues a call notification Answer action and auto-accepts when call:incoming arrives', () => {
    const chat = TestBed.inject(ChatService);
    const call = TestBed.inject(CallService);
    TestBed.inject(PushService);

    let acceptCalls = 0;
    call.acceptIncomingCall = async () => {
      acceptCalls += 1;
    };

    chat.callSignal$.next({
      event: 'local:notification-call-action',
      payload: {
        callId: 'call-999',
        action: 'accept',
        peerId: 'alice',
      },
    });

    expect(chat.pendingCallAction()).toEqual({
      callId: 'call-999',
      action: 'accept',
      peerId: 'alice',
    });

    chat.callSignal$.next({
      event: 'call:incoming',
      payload: {
        callId: 'call-999',
        callType: 'video',
        fromUser: {
          id: 'alice',
          username: 'alice',
          displayName: 'Alice',
          phone: '',
          about: '',
          avatarColor: '#00a884',
          isBot: false,
          online: true,
          lastSeen: new Date().toISOString(),
        },
      },
    });

    expect(chat.pendingCallAction()).toBeNull();
    expect(call.phase()).toBe('incoming');
    expect(acceptCalls).toBe(1);
  });

  it('declines immediately when notification decline action arrives while ringing', () => {
    const chat = TestBed.inject(ChatService);
    const call = TestBed.inject(CallService);
    TestBed.inject(PushService);

    let declineCalls = 0;
    call.declineIncomingCall = () => {
      declineCalls += 1;
    };

    chat.callSignal$.next({
      event: 'call:incoming',
      payload: {
        callId: 'call-777',
        callType: 'audio',
        fromUser: {
          id: 'alice',
          username: 'alice',
          displayName: 'Alice',
          phone: '',
          about: '',
          avatarColor: '#00a884',
          isBot: false,
          online: true,
          lastSeen: new Date().toISOString(),
        },
      },
    });

    expect(call.phase()).toBe('incoming');

    chat.callSignal$.next({
      event: 'local:notification-call-action',
      payload: {
        callId: 'call-777',
        action: 'decline',
        peerId: 'alice',
      },
    });

    expect(declineCalls).toBe(1);
  });

  it('shows Home Screen install banner when installable after alerts prompt is handled', () => {
    const chat = TestBed.inject(ChatService);
    const push = TestBed.inject(PushService);

    chat.currentUser.set({
      id: 'bob',
      username: 'bob',
      displayName: 'Bob',
      phone: '',
      about: '',
      avatarColor: '#0088cc',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    });
    push.permission.set('granted');
    push.subscribed.set(true);
    push.isStandalone.set(false);
    push.canInstallApp.set(true);

    expect(push.showInstallPrompt()).toBe(true);
    push.dismissInstallPrompt();
    expect(push.showInstallPrompt()).toBe(false);
  });
});
