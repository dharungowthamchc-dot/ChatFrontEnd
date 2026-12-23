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
  targetLang: string;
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
  if (!code || code === 'auto') return 'Auto (Partner)';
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
  private ttsResumeTimer: ReturnType<typeof setTimeout> | null = null;
  private ttsFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private isTtsSpeaking = false;
  private recognitionFatalError = false;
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
  readonly selectedTargetLang = signal<string>('auto');
  readonly speakAloud = signal<boolean>(true);
  readonly mutualSync = signal<boolean>(true);
  readonly listeningActive = signal<boolean>(false);
  readonly translating = signal<boolean>(false);
  readonly interimText = signal<string>('');
  readonly statusHint = signal<string | null>(null);
  readonly peerPref = signal<CallTranslatePrefPayload | null>(null);
  readonly captions = signal<CallCaptionItem[]>([]);

  readonly effectiveTargetLang = computed<string | null>(() => {
    const manual = this.selectedTargetLang();
    if (manual && manual !== 'auto') return manual;
    const peer = this.peerPref();
    if (peer?.spokenLang) return peer.spokenLang;
    return null;
  });

  readonly recentCaptions = computed<CallCaptionItem[]>(() => this.captions().slice(-3));

  constructor() {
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

      if (active && !this.wasCallActive && isEnabled) {
        void this.broadcastPref();
      }
      this.wasCallActive = active;

      if (active && isEnabled && micOn && !this.isTtsSpeaking && !this.recognitionFatalError) {
        this.ensureRecognitionRunning(lang);
      } else {
        this.stopRecognitionOnly();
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
    this.recognitionFatalError = false;
    this.statusHint.set(null);
    this.enabled.set(next);

    if (next && !this.speechSupported()) {
      this.statusHint.set(
        'Voice-to-text is unavailable in this browser — you can still receive live translations and type lines below.'
      );
    } else if (next && !this.effectiveTargetLang()) {
      this.statusHint.set('Select "Receiver gets" language or wait for your partner to pick theirs.');
    }

    await this.broadcastPref();
  }

  async setMyLanguage(code: string): Promise<void> {
    if (!code) return;
    this.userOverrodeInCall = true;
    this.recognitionFatalError = false;
    this.myLang.set(code);
    this.saveLang(code);
    this.stopRecognitionOnly();
    await this.broadcastPref();
  }

  async setTargetLanguage(code: string): Promise<void> {
    this.userOverrodeInCall = true;
    this.statusHint.set(null);
    this.selectedTargetLang.set(code || 'auto');
    await this.broadcastPref();
  }

  async swapLanguages(): Promise<void> {
    const target = this.effectiveTargetLang();
    if (!target || target === this.myLang()) return;
    const prevMy = this.myLang();
    this.userOverrodeInCall = true;
    this.recognitionFatalError = false;
    this.myLang.set(target);
    this.selectedTargetLang.set(prevMy);
    this.saveLang(target);
    this.stopRecognitionOnly();
    await this.broadcastPref();
  }

  toggleSpeakAloud(): void {
    const next = !this.speakAloud();
    this.speakAloud.set(next);
    if (!next) {
      this.cancelSpeechSynthesis();
    }
  }

  async toggleMutualSync(): Promise<void> {
    this.userOverrodeInCall = true;
    this.mutualSync.update((v) => !v);
    await this.broadcastPref();
  }

  async sendManualPhrase(text: string): Promise<boolean> {
    const clean = String(text || '').trim();
    if (!clean) return false;
    return this.translateAndSendPhrase(clean);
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
        targetLang: this.selectedTargetLang(),
        mutualSync: this.mutualSync(),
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

      if (pref.enabled && pref.mutualSync && !this.userOverrodeInCall) {
        let shouldBroadcastReply = false;
        if (!this.enabled()) {
          if (pref.targetLang && pref.targetLang !== 'auto' && pref.targetLang !== pref.spokenLang) {
            this.myLang.set(pref.targetLang);
            this.saveLang(pref.targetLang);
            this.selectedTargetLang.set(pref.spokenLang);
            this.enabled.set(true);
            this.statusHint.set(
              `Auto-enabled vice versa: ${getLanguageLabel(pref.targetLang)} → ${getLanguageLabel(pref.spokenLang)}`
            );
            shouldBroadcastReply = true;
          } else if (getShortLang(this.myLang()) !== getShortLang(pref.spokenLang)) {
            this.selectedTargetLang.set(pref.spokenLang);
            this.enabled.set(true);
            this.statusHint.set(
              `Auto-enabled vice versa: ${getLanguageLabel(this.myLang())} → ${getLanguageLabel(pref.spokenLang)}`
            );
            shouldBroadcastReply = true;
          } else {
            this.statusHint.set(
              `${this.call.peer()?.displayName || 'Peer'} enabled translation (${getLanguageLabel(pref.spokenLang)}). Pick your spoken language to reply translated.`
            );
          }
        }
        if (shouldBroadcastReply) {
          await this.broadcastPref();
        }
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
    const clean = rawText.trim();
    const callId = this.call.callId();
    if (!clean || !callId || this.call.phase() === 'idle') return false;

    const targetLang = this.effectiveTargetLang() || this.myLang();
    const sourceShort = getShortLang(this.myLang());
    const targetShort = getShortLang(targetLang);

    let translatedText = clean;
    if (sourceShort !== targetShort && targetShort !== 'auto') {
      const token = this.chat.sessionToken();
      if (!token) {
        this.statusHint.set('Sign-in session required to translate speech.');
        return false;
      }
      this.translating.set(true);
      try {
        const res = await firstValueFrom(
          this.http.post<{
            ok: boolean;
            translatedText?: string;
            error?: string;
          }>(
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
        this.statusHint.set('Translation request failed — sending original caption.');
      } finally {
        this.translating.set(false);
      }
    }

    const captionId = this.makeId('cap');
    const createdAt = new Date().toISOString();
    const me = this.chat.currentUser();
    const item: CallCaptionItem = {
      id: captionId,
      direction: 'outgoing',
      speakerName: me?.displayName || 'You',
      originalText: clean,
      translatedText,
      sourceLang: this.myLang(),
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
        originalText: clean,
        translatedText,
        sourceLang: this.myLang(),
        targetLang,
        createdAt,
      },
      { captionId }
    );
    return true;
  }

  private appendCaption(item: CallCaptionItem): void {
    this.captions.update((list) => {
      if (list.some((c) => c.id === item.id)) return list;
      return [...list.slice(-19), item];
    });
  }

  private getSpeechRecCtor(): SpeechRecCtor | null {
    if (typeof window === 'undefined') return null;
    const win = window as unknown as {
      SpeechRecognition?: SpeechRecCtor;
      webkitSpeechRecognition?: SpeechRecCtor;
    };
    return win.SpeechRecognition || win.webkitSpeechRecognition || null;
  }

  private ensureRecognitionRunning(lang: string): void {
    const Ctor = this.getSpeechRecCtor();
    if (!Ctor) return;
    if (this.recognition && this.recognition.lang === lang && this.listeningActive()) return;

    this.stopRecognitionOnly();
    const rec = new Ctor();
    rec.lang = lang;
    rec.continuous = true;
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
        this.recognitionFatalError = true;
        this.listeningActive.set(false);
        this.statusHint.set(
          'Live speech capture blocked by browser mic lock; use the quick-type box below.'
        );
      }
    };

    rec.onend = () => {
      this.listeningActive.set(false);
      if (this.recognition !== rec) return;
      this.recognition = null;
      if (
        this.enabled() &&
        this.call.phase() === 'active' &&
        this.call.micEnabled() &&
        !this.isTtsSpeaking &&
        !this.recognitionFatalError
      ) {
        if (this.recognitionRestartTimer) clearTimeout(this.recognitionRestartTimer);
        this.recognitionRestartTimer = setTimeout(() => {
          this.recognitionRestartTimer = null;
          if (
            this.enabled() &&
            this.call.phase() === 'active' &&
            this.call.micEnabled() &&
            !this.isTtsSpeaking
          ) {
            this.ensureRecognitionRunning(this.myLang());
          }
        }, 250);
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

  private stopRecognitionOnly(): void {
    if (this.recognitionRestartTimer) {
      clearTimeout(this.recognitionRestartTimer);
      this.recognitionRestartTimer = null;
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
  }

  private speakTranslatedText(text: string, langCode: string): void {
    if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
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

    // Pause local speech recognition and duck remote audio so TTS never loops back into mic
    this.isTtsSpeaking = true;
    this.stopRecognitionOnly();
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
        if (
          this.enabled() &&
          this.call.phase() === 'active' &&
          this.call.micEnabled() &&
          !this.recognitionFatalError
        ) {
          this.ensureRecognitionRunning(this.myLang());
        }
      }, 350);
    };

    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = langCode || this.myLang();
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
    this.stopRecognitionOnly();
    this.cancelSpeechSynthesis();
    this.enabled.set(false);
    this.panelOpen.set(false);
    this.translating.set(false);
    this.interimText.set('');
    this.statusHint.set(null);
    this.peerPref.set(null);
    this.captions.set([]);
    this.userOverrodeInCall = false;
    this.recognitionFatalError = false;
    this.lastPhraseKey = '';
    this.lastPhraseAt = 0;
  }

  private loadSavedLang(): string {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(CALL_MY_LANG_KEY) : null;
      if (saved && CALL_LANGUAGES.some((l) => l.code === saved)) {
        return saved;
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
