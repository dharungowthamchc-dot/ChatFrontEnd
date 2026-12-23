import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { CallTranslationService } from './call-translation.service';
import { CallService } from './call.service';
import { ChatService } from './chat.service';
import { environment } from '../../environments/environment';

describe('CallTranslationService (voice-only single-language bidirectional translation)', () => {
  let translator: CallTranslationService;
  let call: CallService;
  let chat: ChatService;
  let httpMock: HttpTestingController;
  let emittedSignals: Array<{ event: string; payload: unknown }>;

  beforeEach(() => {
    localStorage.clear();
    emittedSignals = [];
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    chat = TestBed.inject(ChatService);
    call = TestBed.inject(CallService);
    translator = TestBed.inject(CallTranslationService);
    httpMock = TestBed.inject(HttpTestingController);

    chat.currentUser.set({
      id: 'bob',
      username: 'bob',
      displayName: 'Bob',
      phone: '',
      about: '',
      avatarColor: '#00a884',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    });
    chat.sessionToken.set('tok-bob');

    call.phase.set('active');
    call.callId.set('call-tr-1');
    call.callType.set('audio');
    call.peer.set({
      id: 'alice',
      username: 'alice',
      displayName: 'Alice',
      phone: '',
      about: '',
      avatarColor: '#0088cc',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    });

    (
      chat as unknown as { emitCallSignal: (event: string, payload: unknown) => boolean }
    ).emitCallSignal = (event, payload) => {
      emittedSignals.push({ event, payload });
      return true;
    };
  });

  afterEach(() => {
    call.phase.set('idle');
    httpMock.verify();
  });

  it('auto-pairs chosen spoken languages vice versa and translates spoken phrases without text boxes', async () => {
    translator.speakAloud.set(false);
    // Bob chooses Tamil as his spoken language
    await translator.setMyLanguage('ta-IN');
    expect(translator.enabled()).toBe(true);
    expect(emittedSignals.some((s) => s.event === 'call:translate-pref')).toBe(true);

    // Alice shares her chosen language (English) over E2EE signaling
    chat.callSignal$.next({
      event: 'call:translate-pref',
      payload: {
        callId: 'call-tr-1',
        prefId: 'pref-alice',
        enabled: true,
        spokenLang: 'en-US',
        mutualSync: true,
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(translator.peerLang()).toBe('en-US');
    expect(translator.hasLanguagePair()).toBe(true);

    // Bob speaks Tamil -> automatically translates to Alice's English
    const speakPromise = translator.processSpokenPhrase('வணக்கம்');
    const req = httpMock.expectOne(`${environment.backendUrl}/api/translate`);
    expect(req.request.method).toBe('POST');
    expect(req.request.headers.get('Authorization')).toBe('Bearer tok-bob');
    expect(req.request.body).toEqual({
      text: 'வணக்கம்',
      sourceLang: 'ta-IN',
      targetLang: 'en-US',
    });
    req.flush({
      ok: true,
      translatedText: 'Hello there',
      sourceLang: 'ta',
      targetLang: 'en',
    });

    const sent = await speakPromise;
    expect(sent).toBe(true);
    expect(translator.captions().length).toBe(1);
    expect(translator.captions()[0].translatedText).toBe('Hello there');
    expect(emittedSignals.some((s) => s.event === 'call:caption')).toBe(true);

    // Incoming spoken translation from Alice arrives cleanly
    chat.callSignal$.next({
      event: 'call:caption',
      payload: {
        callId: 'call-tr-1',
        captionId: 'cap-from-alice',
        speakerName: 'Alice',
        originalText: 'How are you?',
        translatedText: 'நீங்கள் எப்படி இருக்கிறீர்கள்?',
        sourceLang: 'en-US',
        targetLang: 'ta-IN',
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(translator.captions().length).toBe(2);
    expect(translator.captions()[1].direction).toBe('incoming');
    expect(translator.captions()[1].translatedText).toBe('நீங்கள் எப்படி இருக்கிறீர்கள்?');
  });
});
