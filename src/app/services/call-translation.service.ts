import { HttpClient } from '@angular/common/http';
import { Injectable, OnDestroy, computed, effect, inject, signal } from '@angular/core';
import { Subscription, firstValueFrom } from 'rxjs';
import { environment } from '../../environments/environment';
import { CallService } from './call.service';
import { ChatService } from './chat.service';

const CALL_MY_LANG_KEY = 'whatschat_call_my_lang_v1';

export interface CallLanguageOption {
  code: string;
  short: string;
  label: string;
}

export const CALL_LANGUAGES: readonly CallLanguageOption[] = [
  { code: 'en-US', short: 'en', label: 'English' },
  { code: 'ta-IN', short: 'ta', label: 'Tamil (தமிழ்)' },
  { code: 'hi-IN', short: 'hi', label: 'Hindi (हिन्दी)' },
  { code: 'te-IN', short: 'te', label: 'Telugu (తెలుగు)' },
  { code: 'ml-IN', short: 'ml', label: 'Malayalam (മലയാളം)' },
  { code: 'kn-IN', short: 'kn', label: 'Kannada (ಕನ್ನಡ)' },
  { code: 'mr-IN', short: 'mr', label: 'Marathi (मराठी)' },
  { code: 'bn-IN', short: 'bn', label: 'Bengali (বাংলা)' },
  { code: 'es-ES', short: 'es', label: 'Spanish (Español)' },
  { code: 'fr-FR', short: 'fr', label: 'French (Français)' },
  { code: 'de-DE', short: 'de', label: 'German (Deutsch)' },
  { code: 'ar-SA', short: 'ar', label: 'Arabic (العربية)' },
  { code: 'pt-BR', short: 'pt', label: 'Portuguese (Português)' },
  { code: 'ja-JP', short: 'ja', label: 'Japanese (日本語)' },
  { code: 'ko-KR', short: 'ko', label: 'Korean (한국어)' },
  { code: 'zh-CN', short: 'zh-CN', label: 'Chinese (中文)' },
  { code: 'ru-RU', short: 'ru', label: 'Russian (Русский)' },
  { code: 'it-IT', short: 'it', label: 'Italian (Italiano)' },
];

export interface CallTranslatePrefPayload {
  prefId?: string;
  enabled: boolean;
  spokenLang: string;
  mutualSync: boolean;
}

export interface CallCaptionItem {
  id: string;
  direction: 'outgoing' | 'incoming';
  speakerName: string;
  originalText: string;
  translatedText: string;
  sourceLang: string;
  targetLang: string;
  createdAt: string;
}

interface SpeechRecResultEvent {
  resultIndex?: number;
  results: ArrayLike<{
    isFinal?: boolean;
    0?: { transcript?: string };
  }>;
}

interface SpeechRecInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: SpeechRecResultEvent) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecCtor = new () => SpeechRecInstance;

export function getShortLang(code: string): string {
  const lower = String(code || '').trim().toLowerCase();
  if (!lower || lower === 'auto') return 'auto';
  if (lower.startsWith('zh')) return 'zh-CN';
  return lower.split(/[-_]/)[0] || 'en';
}

export function getLanguageLabel(code: string): string {
  if (!code) return 'Partner Language';
  const short = getShortLang(code);
  const found =
    CALL_LANGUAGES.find((l) => l.code === code) || CALL_LANGUAGES.find((l) => l.short === short);
  return found ? found.label : code;
}

@Injectable({
  providedIn: 'root',
})
export class CallTranslationService implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly call = inject(CallService);
  private readonly chat = inject(ChatService);
  private readonly sub = new Subscription();

  private recognition: SpeechRecInstance | null = null;
  private recognitionRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private audioChunkLoopTimer: ReturnType<typeof setTimeout> | null = null;
  private activeRecorder: MediaRecorder | null = null;
  private ttsResumeTimer: ReturnType<typeof setTimeout> | null = null;
  private ttsFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedVoices: SpeechSynthesisVoice[] = [];
  private isTtsSpeaking = false;
  private speechFallbackToAudio = false;
  private cloudAudioUnavailable = false;
  private userOverrodeInCall = false;
  private lastPhraseKey = '';
  private lastPhraseAt = 0;
  private wasCallActive = false;

  readonly languages = CALL_LANGUAGES;
  readonly speechSupported = signal<boolean>(Boolean(this.getSpeechRecCtor()));
  readonly ttsSupported = signal<boolean>(
    typeof window !== 'undefined' && 'speechSynthesis' in window
  );

  readonly panelOpen = signal<boolean>(false);
  readonly enabled = signal<boolean>(false);
  readonly myLang = signal<string>(this.loadSavedLang());
  readonly speakAloud = signal<boolean>(true);
  readonly listeningActive = signal<boolean>(false);
  readonly translating = signal<boolean>(false);
  readonly interimText = signal<string>('');
  readonly statusHint = signal<string | null>(null);
  readonly peerPref = signal<CallTranslatePrefPayload | null>(null);
  readonly captions = signal<CallCaptionItem[]>([]);

  /** Automatically paired target language from the remote peer's chosen language. */
  readonly peerLang = computed<string | null>(() => this.peerPref()?.spokenLang ?? null);

  readonly hasLanguagePair = computed<boolean>(() => {
    const peer = this.peerLang();
    if (!peer) return false;
    return getShortLang(peer) !== getShortLang(this.myLang());
  });

  readonly recentCaptions = computed<CallCaptionItem[]>(() => this.captions().slice(-3));

  constructor() {
    this.initVoiceList();
    this.sub.add(
      this.chat.callSignal$.subscribe(({ event, payload }) => {
        if (event === 'call:translate-pref' || event === 'call:caption') {
          void this.handleTranslationSignal(event, payload);
        }
      })
    );

    effect(() => {
      const phase = this.call.phase();
      const active = phase === 'active';
      const isEnabled = this.enabled();
      const micOn = this.call.micEnabled();
      const lang = this.myLang();

      if (phase === 'idle') {
        this.wasCallActive = false;
        this.resetForCallEnd();
        return;
      }

      if (active && !this.wasCallActive) {
        this.wasCallActive = true;
        // Share my chosen language immediately on call connect so peer pairing is automatic
        void this.broadcastPref();
      }

      if (active && isEnabled && micOn && !this.isTtsSpeaking) {
        this.startVoiceCapture(lang);
      } else {
        this.stopVoiceCapture();
      }
    });
  }

  ngOnDestroy(): void {
    this.sub.unsubscribe();
    this.resetForCallEnd();
  }

  togglePanel(): void {
    this.panelOpen.update((v) => !v);
  }

  async toggleEnabled(): Promise<void> {
    await this.setEnabled(!this.enabled());
  }

  async setEnabled(next: boolean): Promise<void> {
    this.userOverrodeInCall = true;
    this.speechFallbackToAudio = !this.speechSupported();
    this.cloudAudioUnavailable = false;
    this.statusHint.set(null);
    this.enabled.set(next);

    if (next) {
      this.updateSameLanguageHint();
    }
    await this.broadcastPref();
  }

  async setMyLanguage(code: string): Promise<void> {
    if (!code) return;
    this.userOverrodeInCall = true;
    this.speechFallbackToAudio = !this.speechSupported();
    this.myLang.set(code);
    this.saveLang(code);
    this.stopVoiceCapture();
    if (!this.enabled()) {
      this.enabled.set(true);
    }
    this.updateSameLanguageHint();
    await this.broadcastPref();
  }

  toggleSpeakAloud(): void {
    const next = !this.speakAloud();
    this.speakAloud.set(next);
    if (!next) {
      this.cancelSpeechSynthesis();
    }
  }

  /** Processes a finalized spoken utterance into translated voice/caption for the receiver. */
  async processSpokenPhrase(rawText: string): Promise<boolean> {
    return this.translateAndSendPhrase(rawText);
  }

  private updateSameLanguageHint(): void {
    const peer = this.peerLang();
    if (!peer) {
      this.statusHint.set('Waiting for peer language sync — peer can choose their language from 🌐.');
      return;
    }
    if (getShortLang(peer) === getShortLang(this.myLang())) {
      this.statusHint.set(
        `${this.call.peer()?.displayName || 'Peer'} is also using ${getLanguageLabel(peer)}. When they choose a different language, speech translates both ways automatically.`
      );
      return;
    }
    this.statusHint.set(null);
  }

  private async broadcastPref(): Promise<void> {
    const callId = this.call.callId();
    if (!callId || this.call.phase() === 'idle') return;
    const prefId = this.makeId('pref');
    await this.call.sendCustomCallSignal(
      'call:translate-pref',
      callId,
      {
        prefId,
        enabled: this.enabled(),
        spokenLang: this.myLang(),
        mutualSync: true,
      },
      { prefId }
    );
  }

  private async handleTranslationSignal(event: string, payload: unknown): Promise<void> {
    const data = (payload || {}) as Record<string, unknown>;
    const activeCallId = this.call.callId();
    if (!activeCallId || activeCallId !== String(data['callId'] || '')) return;

    if (event === 'call:translate-pref') {
      const pref = await this.call.unwrapCustomCallSignal<CallTranslatePrefPayload>(
        data,
        activeCallId
      );
      if (!pref) return;
      this.peerPref.set(pref);
      if (this.enabled()) {
        this.updateSameLanguageHint();
      }

      // Auto-enable vice versa when peer turns Translate ON and languages differ
      if (
        pref.enabled &&
        pref.mutualSync &&
        !this.userOverrodeInCall &&
        !this.enabled() &&
        getShortLang(pref.spokenLang) !== getShortLang(this.myLang())
      ) {
        this.enabled.set(true);
        this.statusHint.set(null);
        await this.broadcastPref();
      }
      return;
    }

    if (event === 'call:caption') {
      const raw = await this.call.unwrapCustomCallSignal<Partial<CallCaptionItem>>(
        data,
        activeCallId
      );
      if (!raw || !raw.translatedText) return;
      const item: CallCaptionItem = {
        id: String(raw.id || data['captionId'] || this.makeId('cap')),
        direction: 'incoming',
        speakerName: String(raw.speakerName || this.call.peer()?.displayName || 'Peer'),
        originalText: String(raw.originalText || ''),
        translatedText: String(raw.translatedText || ''),
        sourceLang: String(raw.sourceLang || ''),
        targetLang: String(raw.targetLang || this.myLang()),
        createdAt: String(raw.createdAt || new Date().toISOString()),
      };
      this.appendCaption(item);
      if (this.speakAloud()) {
        this.speakTranslatedText(item.translatedText, item.targetLang);
      }
    }
  }

  private async translateAndSendPhrase(rawText: string): Promise<boolean> {
    const clean = String(rawText || '').trim();
    const callId = this.call.callId();
    if (!clean || !callId || this.call.phase() === 'idle' || !this.enabled()) return false;

    const targetLang = this.peerLang() || this.myLang();
    const sourceShort = getShortLang(this.myLang());
    const targetShort = getShortLang(targetLang);

    let translatedText = clean;
    if (sourceShort !== targetShort) {
      const token = this.chat.sessionToken();
      if (!token) {
        this.statusHint.set('Sign-in session required to translate speech.');
        return false;
      }
      this.translating.set(true);
      try {
        const res = await firstValueFrom(
          this.http.post<{ ok: boolean; translatedText?: string; error?: string }>(
            `${environment.backendUrl}/api/translate`,
            {
              text: clean,
              sourceLang: this.myLang(),
              targetLang,
            },
            {
              headers: { Authorization: `Bearer ${token}` },
            }
          )
        );
        if (res?.ok && res.translatedText) {
          translatedText = res.translatedText;
          this.statusHint.set(null);
        } else {
          this.statusHint.set(res?.error || 'Could not translate phrase.');
        }
      } catch {
        this.statusHint.set('Translation service temporarily unreachable.');
      } finally {
        this.translating.set(false);
      }
    }

    await this.publishCaptionAndEmit(clean, translatedText, this.myLang(), targetLang);
    return true;
  }

  private async publishCaptionAndEmit(
    originalText: string,
    translatedText: string,
    sourceLang: string,
    targetLang: string
  ): Promise<void> {
    const callId = this.call.callId();
    if (!callId) return;
    const captionId = this.makeId('cap');
    const createdAt = new Date().toISOString();
    const me = this.chat.currentUser();
    const item: CallCaptionItem = {
      id: captionId,
      direction: 'outgoing',
      speakerName: me?.displayName || 'You',
      originalText,
      translatedText,
      sourceLang,
      targetLang,
      createdAt,
    };
    this.appendCaption(item);

    await this.call.sendCustomCallSignal(
      'call:caption',
      callId,
      {
        id: captionId,
        speakerName: me?.displayName || 'Peer',
        originalText,
        translatedText,
        sourceLang,
        targetLang,
        createdAt,
      },
      { captionId }
    );
  }

  private appendCaption(item: CallCaptionItem): void {
    this.captions.update((list) => {
      if (list.some((c) => c.id === item.id)) return list;
      return [...list.slice(-19), item];
    });
  }

  private isMobileDevice(): boolean {
    if (typeof navigator === 'undefined') return false;
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  }

  private getSpeechRecCtor(): SpeechRecCtor | null {
    if (typeof window === 'undefined') return null;
    const win = window as unknown as {
      SpeechRecognition?: SpeechRecCtor;
      webkitSpeechRecognition?: SpeechRecCtor;
    };
    return win.SpeechRecognition || win.webkitSpeechRecognition || null;
  }

  private startVoiceCapture(lang: string): void {
    if (!this.speechFallbackToAudio && this.getSpeechRecCtor()) {
      this.ensureRecognitionRunning(lang);
      return;
    }
    this.ensureAudioChunkFallbackRunning();
  }

  private ensureRecognitionRunning(lang: string): void {
    const Ctor = this.getSpeechRecCtor();
    if (!Ctor) {
      this.speechFallbackToAudio = true;
      this.ensureAudioChunkFallbackRunning();
      return;
    }
    if (this.recognition && this.recognition.lang === lang && this.listeningActive()) return;

    this.stopVoiceCapture();
    const rec = new Ctor();
    rec.lang = lang;
    // Android Chromium stalls in continuous=true; use utterance restart on mobile
    rec.continuous = !this.isMobileDevice();
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = (ev) => {
      if (this.isTtsSpeaking) return;
      const startIdx = typeof ev.resultIndex === 'number' ? ev.resultIndex : 0;
      let interim = '';
      for (let i = startIdx; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        const transcript = String(res?.[0]?.transcript || '').trim();
        if (!transcript) continue;
        if (res.isFinal) {
          this.interimText.set('');
          const now = Date.now();
          const phraseKey = `${lang}|${transcript.toLowerCase()}`;
          if (phraseKey !== this.lastPhraseKey || now - this.lastPhraseAt > 1800) {
            this.lastPhraseKey = phraseKey;
            this.lastPhraseAt = now;
            void this.translateAndSendPhrase(transcript);
          }
        } else {
          interim = transcript;
        }
      }
      if (interim) {
        this.interimText.set(interim);
      }
    };

    rec.onerror = (ev) => {
      const code = String(ev?.error || '');
      if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
        this.speechFallbackToAudio = true;
        this.stopVoiceCapture();
        this.ensureAudioChunkFallbackRunning();
      }
    };

    rec.onend = () => {
      this.listeningActive.set(false);
      if (this.recognition !== rec) return;
      this.recognition = null;
      if (
        !this.speechFallbackToAudio &&
        this.enabled() &&
        this.call.phase() === 'active' &&
        this.call.micEnabled() &&
        !this.isTtsSpeaking
      ) {
        if (this.recognitionRestartTimer) clearTimeout(this.recognitionRestartTimer);
        this.recognitionRestartTimer = setTimeout(() => {
          this.recognitionRestartTimer = null;
          if (
            !this.speechFallbackToAudio &&
            this.enabled() &&
            this.call.phase() === 'active' &&
            this.call.micEnabled() &&
            !this.isTtsSpeaking
          ) {
            this.ensureRecognitionRunning(this.myLang());
          }
        }, 220);
      }
    };

    this.recognition = rec;
    try {
      rec.start();
      this.listeningActive.set(true);
    } catch {
      this.recognition = null;
      this.listeningActive.set(false);
    }
  }

  /**
   * Taps the active WebRTC local audio track cleanly via MediaRecorder when OS/browser blocks
   * Web Speech API alongside getUserMedia (such as Firefox, iOS, or restricted Android builds).
   */
  private ensureAudioChunkFallbackRunning(): void {
    if (this.cloudAudioUnavailable) return;
    if (this.activeRecorder || this.audioChunkLoopTimer) return;
    const local = this.call.localStream();
    if (
      !local ||
      local.getAudioTracks().length === 0 ||
      typeof MediaRecorder === 'undefined' ||
      !this.call.micEnabled() ||
      !this.enabled() ||
      this.call.phase() !== 'active'
    ) {
      if (!this.speechSupported()) {
        this.statusHint.set(
          'Live speech capture needs Chrome/Edge browser speech or microphone stream active.'
        );
      }
      return;
    }

    const audioOnlyStream = new MediaStream(local.getAudioTracks());
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4')
          ? 'audio/mp4'
          : '';

    let recorder: MediaRecorder;
    try {
      recorder = mime
        ? new MediaRecorder(audioOnlyStream, { mimeType: mime })
        : new MediaRecorder(audioOnlyStream);
    } catch {
      return;
    }

    const chunks: Blob[] = [];
    this.activeRecorder = recorder;
    this.listeningActive.set(true);

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunks.push(ev.data);
      }
    };

    recorder.onstop = () => {
      if (this.activeRecorder === recorder) {
        this.activeRecorder = null;
      }
      this.listeningActive.set(false);
      const canContinue =
        this.enabled() &&
        this.call.phase() === 'active' &&
        this.call.micEnabled() &&
        !this.isTtsSpeaking &&
        !this.cloudAudioUnavailable;

      if (chunks.length > 0 && canContinue) {
        const blob = new Blob(chunks, { type: recorder.mimeType || mime || 'audio/webm' });
        if (blob.size > 2200) {
          void this.sendAudioChunkForTranslation(blob);
        }
      }

      if (canContinue) {
        this.audioChunkLoopTimer = setTimeout(() => {
          this.audioChunkLoopTimer = null;
          this.ensureAudioChunkFallbackRunning();
        }, 120);
      }
    };

    try {
      recorder.start();
      this.audioChunkLoopTimer = setTimeout(() => {
        this.audioChunkLoopTimer = null;
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
      }, 3200);
    } catch {
      this.activeRecorder = null;
      this.listeningActive.set(false);
    }
  }

  private async sendAudioChunkForTranslation(blob: Blob): Promise<void> {
    const token = this.chat.sessionToken();
    const callId = this.call.callId();
    if (!token || !callId || this.cloudAudioUnavailable) return;

    const targetLang = this.peerLang() || this.myLang();
    if (getShortLang(targetLang) === getShortLang(this.myLang())) return;

    const audioBase64 = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const raw = String(reader.result || '');
        const idx = raw.indexOf(';base64,');
        resolve(idx !== -1 ? raw.slice(idx + 8) : '');
      };
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });
    if (!audioBase64) return;

    this.translating.set(true);
    try {
      const res = await firstValueFrom(
        this.http.post<{
          ok: boolean;
          unavailable?: boolean;
          originalText?: string;
          translatedText?: string;
        }>(
          `${environment.backendUrl}/api/translate-audio`,
          {
            audioBase64,
            mimeType: blob.type || 'audio/webm',
            sourceLang: this.myLang(),
            targetLang,
          },
          {
            headers: { Authorization: `Bearer ${token}` },
          }
        )
      );
      if (res?.unavailable) {
        this.cloudAudioUnavailable = true;
        this.statusHint.set(
          'Your browser mic is locked by WebRTC and backend audio STT (GEMINI_API_KEY) is not configured yet.'
        );
        return;
      }
      if (res?.ok && res.translatedText) {
        await this.publishCaptionAndEmit(
          res.originalText || '',
          res.translatedText,
          this.myLang(),
          targetLang
        );
      }
    } catch {
      // Non-fatal transient error
    } finally {
      this.translating.set(false);
    }
  }

  private stopVoiceCapture(): void {
    if (this.recognitionRestartTimer) {
      clearTimeout(this.recognitionRestartTimer);
      this.recognitionRestartTimer = null;
    }
    if (this.audioChunkLoopTimer) {
      clearTimeout(this.audioChunkLoopTimer);
      this.audioChunkLoopTimer = null;
    }
    this.interimText.set('');
    this.listeningActive.set(false);

    const rec = this.recognition;
    this.recognition = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        // Ignore cleanup errors
      }
    }

    const recorder = this.activeRecorder;
    this.activeRecorder = null;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Ignore recorder stop failures
      }
    }
  }

  private initVoiceList(): void {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const refresh = () => {
      try {
        this.cachedVoices = window.speechSynthesis.getVoices() || [];
      } catch {
        this.cachedVoices = [];
      }
    };
    refresh();
    if ('onvoiceschanged' in window.speechSynthesis) {
      window.speechSynthesis.onvoiceschanged = refresh;
    }
  }

  private pickVoiceForLang(langCode: string): SpeechSynthesisVoice | null {
    const voices = this.cachedVoices.length
      ? this.cachedVoices
      : typeof window !== 'undefined' && 'speechSynthesis' in window
        ? window.speechSynthesis.getVoices()
        : [];
    if (!voices || voices.length === 0) return null;
    const targetLower = String(langCode || '').toLowerCase();
    const targetShort = getShortLang(langCode).toLowerCase();
    return (
      voices.find((v) => v.lang.toLowerCase() === targetLower) ||
      voices.find((v) => v.lang.toLowerCase().startsWith(`${targetShort}-`)) ||
      voices.find((v) => v.lang.toLowerCase().startsWith(targetShort)) ||
      null
    );
  }

  private speakTranslatedText(text: string, langCode: string): void {
    if (
      typeof window === 'undefined' ||
      !('speechSynthesis' in window) ||
      typeof SpeechSynthesisUtterance === 'undefined'
    ) {
      return;
    }
    if (this.ttsResumeTimer) {
      clearTimeout(this.ttsResumeTimer);
      this.ttsResumeTimer = null;
    }
    if (this.ttsFallbackTimer) {
      clearTimeout(this.ttsFallbackTimer);
      this.ttsFallbackTimer = null;
    }

    // Pause local speech capture and duck remote audio so TTS never loops into mic
    this.isTtsSpeaking = true;
    this.stopVoiceCapture();
    this.call.setTranslationDucking(true);

    const finishTts = () => {
      if (this.ttsFallbackTimer) {
        clearTimeout(this.ttsFallbackTimer);
        this.ttsFallbackTimer = null;
      }
      this.call.setTranslationDucking(false);
      if (this.ttsResumeTimer) clearTimeout(this.ttsResumeTimer);
      this.ttsResumeTimer = setTimeout(() => {
        this.ttsResumeTimer = null;
        this.isTtsSpeaking = false;
        if (this.enabled() && this.call.phase() === 'active' && this.call.micEnabled()) {
          this.startVoiceCapture(this.myLang());
        }
      }, 350);
    };

    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      const voice = this.pickVoiceForLang(langCode || this.myLang());
      if (voice) {
        utter.voice = voice;
      }
      utter.lang = voice?.lang || langCode || this.myLang();
      utter.rate = 1.02;
      utter.onend = finishTts;
      utter.onerror = finishTts;
      window.speechSynthesis.speak(utter);
      this.ttsFallbackTimer = setTimeout(finishTts, 7000);
    } catch {
      finishTts();
    }
  }

  private cancelSpeechSynthesis(): void {
    if (this.ttsResumeTimer) {
      clearTimeout(this.ttsResumeTimer);
      this.ttsResumeTimer = null;
    }
    if (this.ttsFallbackTimer) {
      clearTimeout(this.ttsFallbackTimer);
      this.ttsFallbackTimer = null;
    }
    this.isTtsSpeaking = false;
    this.call.setTranslationDucking(false);
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // Ignore synthesis cancel errors
    }
  }

  private resetForCallEnd(): void {
    this.stopVoiceCapture();
    this.cancelSpeechSynthesis();
    this.enabled.set(false);
    this.panelOpen.set(false);
    this.translating.set(false);
    this.interimText.set('');
    this.statusHint.set(null);
    this.peerPref.set(null);
    this.captions.set([]);
    this.userOverrodeInCall = false;
    this.speechFallbackToAudio = false;
    this.cloudAudioUnavailable = false;
    this.lastPhraseKey = '';
    this.lastPhraseAt = 0;
  }

  private loadSavedLang(): string {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(CALL_MY_LANG_KEY) : null;
      if (saved && CALL_LANGUAGES.some((l) => l.code === saved)) {
        return saved;
      }
      if (typeof navigator !== 'undefined' && navigator.language) {
        const navShort = getShortLang(navigator.language);
        const match = CALL_LANGUAGES.find((l) => l.short === navShort);
        if (match) return match.code;
      }
    } catch {
      // Ignore storage failures
    }
    return 'en-US';
  }

  private saveLang(code: string): void {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(CALL_MY_LANG_KEY, code);
      }
    } catch {
      // Ignore storage failures
    }
  }

  private makeId(prefix: string): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}
