import { HttpClient } from '@angular/common/http';
import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { Subscription, firstValueFrom } from 'rxjs';
import { ChatService } from './chat.service';
import { CallService } from './call.service';
import { environment } from '../../environments/environment';
import { ContactSummary } from '../models/chat.models';

export interface JarvisStatusInfo {
  ok?: boolean;
  name?: string;
  handle?: string;
  llmConfigured: boolean;
  provider: string;
  model: string;
}

interface BrowserSpeechRecognitionEvent {
  resultIndex?: number;
  results: ArrayLike<{
    isFinal?: boolean;
    0?: { transcript?: string };
  }>;
}

interface BrowserSpeechRecognition {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  continuous: boolean;
  onstart: (() => void) | null;
  onresult: ((ev: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

@Injectable({
  providedIn: 'root',
})
export class JarvisService implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly chat = inject(ChatService);
  private readonly call = inject(CallService);
  private readonly sub = new Subscription();
  private recognition: BrowserSpeechRecognition | null = null;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;

  readonly voiceRecognitionSupported = signal<boolean>(Boolean(this.getSpeechRecognitionCtor()));
  readonly speechSynthesisSupported = signal<boolean>(
    typeof window !== 'undefined' && 'speechSynthesis' in window
  );
  readonly listening = signal<boolean>(false);
  readonly speaking = signal<boolean>(false);
  readonly voiceReplyEnabled = signal<boolean>(false);
  readonly liveTranscript = signal<string>('');
  readonly voiceError = signal<string | null>(null);
  readonly statusNote = signal<string | null>(null);
  readonly capabilities = signal<JarvisStatusInfo>({
    llmConfigured: false,
    provider: 'local-core',
    model: 'jarvis-built-in',
  });

  constructor() {
    this.sub.add(
      this.chat.botReply$.subscribe((msg) => {
        if (!this.voiceReplyEnabled() || !msg.text) return;
        this.speak(msg.text);
      })
    );
    void this.refreshCapabilities();
  }

  ngOnDestroy(): void {
    this.sub.unsubscribe();
    this.stopListening();
    this.stopSpeaking();
    if (this.statusTimer) {
      clearTimeout(this.statusTimer);
    }
  }

  async refreshCapabilities(): Promise<void> {
    try {
      const info = await firstValueFrom(
        this.http.get<JarvisStatusInfo>(`${environment.backendUrl}/api/jarvis/status`)
      );
      if (info && typeof info.llmConfigured === 'boolean') {
        this.capabilities.set(info);
      }
    } catch {
      // Keep default local-core capabilities if backend unreachable
    }
  }

  toggleVoiceReplies(): void {
    const next = !this.voiceReplyEnabled();
    this.voiceReplyEnabled.set(next);
    if (!next) {
      this.stopSpeaking();
    } else {
      this.speak('J.A.R.V.I.S. voice output activated.');
    }
  }

  startOrStopListening(): void {
    if (this.listening()) {
      this.stopListening();
      return;
    }

    this.voiceError.set(null);
    const Ctor = this.getSpeechRecognitionCtor();
    if (!Ctor) {
      this.voiceError.set(
        'Voice recognition requires Chrome/Edge over HTTPS or localhost. Type your prompt below.'
      );
      return;
    }

    try {
      this.stopSpeaking();
      const rec = new Ctor();
      rec.lang = 'en-US';
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;

      let finalTranscript = '';

      rec.onstart = () => {
        this.listening.set(true);
        this.liveTranscript.set('');
      };

      rec.onresult = (ev) => {
        let interim = '';
        for (let i = ev.resultIndex || 0; i < ev.results.length; i += 1) {
          const chunk = ev.results[i]?.[0]?.transcript || '';
          if (ev.results[i]?.isFinal) {
            finalTranscript += `${chunk} `;
          } else {
            interim += chunk;
          }
        }
        this.liveTranscript.set((finalTranscript + interim).trim());
      };

      rec.onerror = (ev) => {
        this.listening.set(false);
        const code = ev?.error || 'unknown';
        if (code !== 'aborted' && code !== 'no-speech') {
          this.voiceError.set(`Microphone speech error: ${code}. Check mic permission.`);
        }
      };

      rec.onend = () => {
        this.listening.set(false);
        const spoken = (finalTranscript || this.liveTranscript()).trim();
        this.liveTranscript.set('');
        this.recognition = null;
        if (spoken) {
          void this.handleVoiceTranscript(spoken);
        }
      };

      this.recognition = rec;
      rec.start();
    } catch {
      this.listening.set(false);
      this.voiceError.set('Could not start voice recognition.');
    }
  }

  stopListening(): void {
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // Ignore stop error
      }
      this.recognition = null;
    }
    this.listening.set(false);
  }

  async handleVoiceTranscript(transcript: string): Promise<void> {
    const clean = transcript.trim();
    if (!clean) return;

    const stripped = clean.replace(/^(?:hey\s+)?jarvis[,:\s]*/i, '').trim() || clean;
    const lower = stripped.toLowerCase();

    // App action: switch theme
    if (/\b(?:dark\s+(?:mode|theme))\b/i.test(lower)) {
      if (!this.chat.darkTheme()) this.chat.toggleTheme();
      this.notify('Switched to dark theme.');
      if (this.voiceReplyEnabled()) this.speak('Dark mode enabled.');
      return;
    }
    if (/\b(?:light\s+(?:mode|theme))\b/i.test(lower)) {
      if (this.chat.darkTheme()) this.chat.toggleTheme();
      this.notify('Switched to light theme.');
      if (this.voiceReplyEnabled()) this.speak('Light mode enabled.');
      return;
    }

    // App action: start video/voice call
    const callMatch = stripped.match(/^(?:(?:start|make)\s+(?:a\s+)?)?(video|voice|audio)?\s*call\s+(.+)/i);
    if (callMatch) {
      const wantAudio = callMatch[1]?.toLowerCase() === 'voice' || callMatch[1]?.toLowerCase() === 'audio';
      const targetQuery = callMatch[2].trim();
      const target = this.findContactByQuery(targetQuery);
      if (target && !target.isBot) {
        await this.chat.selectPeer(target.id);
        this.notify(`Calling ${target.displayName}...`);
        if (this.voiceReplyEnabled()) this.speak(`Calling ${target.displayName}.`);
        await this.call.startCall(target, wantAudio ? 'audio' : 'video');
        return;
      }
    }

    // App action: open peer chat
    const openMatch = stripped.match(/^(?:open|chat with|message)\s+(.+)/i);
    if (openMatch) {
      const target = this.findContactByQuery(openMatch[1].trim());
      if (target) {
        await this.chat.selectPeer(target.id);
        this.notify(`Opened chat with ${target.displayName}.`);
        if (this.voiceReplyEnabled()) this.speak(`Opening chat with ${target.displayName}.`);
        return;
      }
    }

    // Default: enable spoken reply for this turn and forward prompt to J.A.R.V.I.S.
    this.voiceReplyEnabled.set(true);
    if (this.chat.activePeerId() !== 'whatsbot') {
      await this.chat.selectPeer('whatsbot');
    }
    await this.chat.sendMessage(stripped, null);
  }

  speak(rawText: string): void {
    if (!this.speechSynthesisSupported() || typeof window === 'undefined') return;
    const speakable = this.cleanTextForSpeech(rawText);
    if (!speakable) return;

    try {
      const synth = window.speechSynthesis;
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(speakable);
      const voices = synth.getVoices ? synth.getVoices() : [];
      const preferred =
        voices.find((v) => /en[-_]GB/i.test(v.lang) && /male|daniel|ryan|george/i.test(v.name)) ||
        voices.find((v) => /^en/i.test(v.lang));
      if (preferred) {
        utterance.voice = preferred;
      }
      utterance.rate = 1.02;
      utterance.pitch = 0.96;
      utterance.onstart = () => this.speaking.set(true);
      utterance.onend = () => this.speaking.set(false);
      utterance.onerror = () => this.speaking.set(false);
      synth.speak(utterance);
    } catch {
      this.speaking.set(false);
    }
  }

  stopSpeaking(): void {
    if (!this.speechSynthesisSupported() || typeof window === 'undefined') return;
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore synthesis cancel errors
    }
    this.speaking.set(false);
  }

  private cleanTextForSpeech(raw: string): string {
    return raw
      .replace(/[\u{1F300}-\u{1FAFF}]/gu, '')
      .replace(/[•`*_#]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
  }

  private findContactByQuery(query: string): ContactSummary | null {
    const clean = query.toLowerCase().trim();
    if (!clean) return null;
    const list = this.chat.contacts();
    return (
      list.find((c) => c.displayName.toLowerCase() === clean || c.username.toLowerCase() === clean) ||
      list.find(
        (c) =>
          c.displayName.toLowerCase().includes(clean) ||
          c.username.toLowerCase().includes(clean)
      ) ||
      null
    );
  }

  private notify(msg: string): void {
    this.statusNote.set(msg);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => {
      this.statusNote.set(null);
      this.statusTimer = null;
    }, 3500);
  }

  private getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
    if (typeof window === 'undefined') return null;
    const win = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    return win.SpeechRecognition || win.webkitSpeechRecognition || null;
  }
}
