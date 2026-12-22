import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { JarvisService } from './jarvis.service';
import { ChatService } from './chat.service';
import { CallService } from './call.service';
import type { ContactSummary } from '../models/chat.models';

function makeContact(id: string, displayName: string, isBot = false): ContactSummary {
  return {
    id,
    username: isBot ? 'jarvis' : id,
    displayName,
    phone: '',
    about: '',
    avatarColor: '#00a884',
    isBot,
    online: true,
    lastSeen: '2026-12-22T00:00:00.000Z',
    lastMessage: null,
    unreadCount: 0,
  };
}

describe('JarvisService voice commands & assistant routing', () => {
  let jarvis: JarvisService;
  let chat: ChatService;
  let call: CallService;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    jarvis = TestBed.inject(JarvisService);
    chat = TestBed.inject(ChatService);
    call = TestBed.inject(CallService);

    chat.currentUser.set(makeContact('alice', 'Alice'));
    chat.contacts.set([makeContact('whatsbot', 'J.A.R.V.I.S.', true), makeContact('bob', 'Bob Smith')]);
  });

  it('executes voice commands to open chats, toggle theme, and initiate calls', async () => {
    const startCallArgs: Array<{ id: string; type: string }> = [];
    call.startCall = async (peer, type) => {
      startCallArgs.push({ id: peer.id, type });
    };

    const initialDark = chat.darkTheme();
    await jarvis.handleVoiceTranscript(initialDark ? 'Jarvis switch to light mode' : 'Jarvis dark mode');
    expect(chat.darkTheme()).toBe(!initialDark);

    let selectedPeer: string | null = null;
    chat.selectPeer = async (id) => {
      selectedPeer = id;
      chat.activePeerId.set(id);
    };

    await jarvis.handleVoiceTranscript('hey jarvis open Bob');
    expect(selectedPeer).toBe('bob');

    await jarvis.handleVoiceTranscript('voice call bob');
    expect(startCallArgs).toEqual([{ id: 'bob', type: 'audio' }]);
  });

  it('routes open-ended spoken questions directly to J.A.R.V.I.S. chat', async () => {
    const sent: Array<{ text: string }> = [];
    chat.selectPeer = async (id) => {
      chat.activePeerId.set(id);
    };
    chat.sendMessage = async (text) => {
      sent.push({ text });
      return true;
    };

    await jarvis.handleVoiceTranscript('Hey Jarvis, explain quantum entanglement simply');
    expect(chat.activePeerId()).toBe('whatsbot');
    expect(jarvis.voiceReplyEnabled()).toBe(true);
    expect(sent).toEqual([{ text: 'explain quantum entanglement simply' }]);
  });
});
