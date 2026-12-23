import { Component, ElementRef, ViewChild, effect, inject, signal } from '@angular/core';
import { CallService } from '../../services/call.service';
import {
  CallTranslationService,
  getLanguageLabel,
  getShortLang,
} from '../../services/call-translation.service';
import { getInitials } from '../../utils/formatters';

@Component({
  selector: 'app-call-overlay',
  standalone: true,
  imports: [],
  templateUrl: './call-overlay.component.html',
  styleUrl: './call-overlay.component.scss',
})
export class CallOverlayComponent {
  readonly call = inject(CallService);
  readonly translator = inject(CallTranslationService);
  readonly showDiagnostics = signal(false);
  getInitials = getInitials;
  getLanguageLabel = getLanguageLabel;
  getShortLang = getShortLang;

  onMyLangChange(event: Event): void {
    const val = (event.target as HTMLSelectElement)?.value;
    if (val) void this.translator.setMyLanguage(val);
  }

  onTargetLangChange(event: Event): void {
    const val = (event.target as HTMLSelectElement)?.value;
    if (val) void this.translator.setTargetLanguage(val);
  }

  submitManualPhrase(input: HTMLInputElement): void {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    void this.translator.sendManualPhrase(text);
  }

  @ViewChild('localVideo') localVideoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('remoteVideo') remoteVideoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('remoteAudio') remoteAudioRef?: ElementRef<HTMLAudioElement>;

  constructor() {
    effect(() => {
      const localVideo = this.call.localPreviewStream();
      const remoteVideo = this.call.remoteVideoStream();
      const remoteAudio = this.call.remoteAudioStream();
      const phase = this.call.phase();
      if (phase === 'idle') return;
      setTimeout(() => {
        const localEl = this.localVideoRef?.nativeElement;
        if (localEl) {
          // Enforce hard mute so sender's mic never plays back to sender's own speakers
          localEl.muted = true;
          localEl.volume = 0;
          if (localEl.srcObject !== localVideo) {
            localEl.srcObject = localVideo;
          }
        }
        const remoteVideoEl = this.remoteVideoRef?.nativeElement;
        if (remoteVideoEl) {
          remoteVideoEl.muted = true;
          if (remoteVideoEl.srcObject !== remoteVideo) {
            remoteVideoEl.srcObject = remoteVideo;
          }
        }
        const remoteAudioEl = this.remoteAudioRef?.nativeElement;
        if (remoteAudioEl) {
          remoteAudioEl.muted = false;
          this.call.attachRemoteAudioElement(remoteAudioEl);
          if (remoteAudioEl.srcObject !== remoteAudio) {
            remoteAudioEl.srcObject = remoteAudio;
            const playResult = remoteAudioEl.play?.();
            if (playResult && typeof playResult.catch === 'function') {
              void playResult.catch(() => undefined);
            }
          }
        }
      }, 0);
    });
  }
}
