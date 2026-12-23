import {
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnDestroy,
  Output,
  ViewChild,
  signal,
} from '@angular/core';
import { ChatMessage, MessageAttachment } from '../../models/chat.models';
import {
  classifyAttachmentMime,
  formatAudioDuration,
  formatFileSize,
  formatShortTime,
  getFileExtensionLabel,
} from '../../utils/formatters';

interface GroupedReaction {
  emoji: string;
  count: number;
  mine: boolean;
}

@Component({
  selector: 'app-message-bubble',
  standalone: true,
  imports: [],
  templateUrl: './message-bubble.component.html',
  styleUrl: './message-bubble.component.scss',
})
export class MessageBubbleComponent implements OnDestroy {
  @Input({ required: true }) message!: ChatMessage;
  @Input({ required: true }) currentUserId!: string;
  @Output() reply = new EventEmitter<ChatMessage>();
  @Output() react = new EventEmitter<{ messageId: string; emoji: string }>();
  @Output() deleteMsg = new EventEmitter<string>();
  @Output() previewImage = new EventEmitter<string>();
  @Output() speakMsg = new EventEmitter<string>();

  @ViewChild('audioPlayer') audioPlayerRef?: ElementRef<HTMLAudioElement>;

  readonly showReactions = signal(false);
  readonly audioPlaying = signal(false);
  readonly audioCurrentSec = signal(0);
  readonly audioLoadedDuration = signal(0);
  readonly playbackRate = signal<1 | 1.5 | 2>(1);
  readonly quickEmojis = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

  formatShortTime = formatShortTime;
  formatAudioDuration = formatAudioDuration;

  ngOnDestroy(): void {
    const el = this.audioPlayerRef?.nativeElement;
    if (el && !el.paused) {
      el.pause();
    }
  }

  get isMine(): boolean {
    return this.message.senderId === this.currentUserId && !this.message.isBotReply;
  }

  get isAudioAttachment(): boolean {
    const att = this.message.attachment;
    if (!att) return false;
    return (
      this.message.type === 'audio' ||
      att.kind === 'audio' ||
      classifyAttachmentMime(att.mimeType) === 'audio'
    );
  }

  get isImageAttachment(): boolean {
    const att = this.message.attachment;
    if (!att) return false;
    return (
      !this.isAudioAttachment &&
      (att.kind === 'image' || classifyAttachmentMime(att.mimeType) === 'image')
    );
  }

  get isVideoAttachment(): boolean {
    const att = this.message.attachment;
    if (!att) return false;
    return (
      !this.isAudioAttachment &&
      !this.isImageAttachment &&
      (att.kind === 'video' || classifyAttachmentMime(att.mimeType) === 'video')
    );
  }

  get fileExtensionLabel(): string {
    const att = this.message.attachment;
    return getFileExtensionLabel(att?.name, att?.mimeType);
  }

  get formattedFileSize(): string {
    const att = this.message.attachment;
    if (!att) return '';
    if (att.sizeBytes) return formatFileSize(att.sizeBytes);
    const idx = att.dataUrl?.indexOf(';base64,') ?? -1;
    if (idx !== -1) {
      const b64 = att.dataUrl.slice(idx + 8);
      return formatFileSize(Math.floor((b64.replace(/=+$/, '').length * 3) / 4));
    }
    return '';
  }

  downloadAttachment(att: MessageAttachment): void {
    const fileName = att.name || 'download';
    try {
      const idx = att.dataUrl.indexOf(';base64,');
      if (att.dataUrl.startsWith('data:') && idx !== -1) {
        const mime = att.dataUrl.slice(5, idx) || att.mimeType || 'application/octet-stream';
        const binStr = atob(att.dataUrl.slice(idx + 8));
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i += 1) {
          bytes[i] = binStr.charCodeAt(i);
        }
        const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
        this.triggerDownloadLink(blobUrl, fileName);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
        return;
      }
    } catch {
      // Fallback to direct anchor href
    }
    this.triggerDownloadLink(att.dataUrl, fileName);
  }

  private triggerDownloadLink(href: string, fileName: string): void {
    if (typeof document === 'undefined') return;
    const link = document.createElement('a');
    link.href = href;
    link.download = fileName;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  get effectiveDurationSec(): number {
    const loaded = this.audioLoadedDuration();
    if (Number.isFinite(loaded) && loaded > 0) return loaded;
    return this.message.attachment?.durationSeconds || 0;
  }

  get groupedReactions(): GroupedReaction[] {
    const map = new Map<string, GroupedReaction>();
    for (const r of this.message.reactions || []) {
      const existing = map.get(r.emoji);
      if (existing) {
        existing.count += 1;
        if (r.userId === this.currentUserId) existing.mine = true;
      } else {
        map.set(r.emoji, {
          emoji: r.emoji,
          count: 1,
          mine: r.userId === this.currentUserId,
        });
      }
    }
    return Array.from(map.values());
  }

  toggleReactionMenu(): void {
    this.showReactions.update((v) => !v);
  }

  pickReaction(emoji: string): void {
    this.showReactions.set(false);
    this.react.emit({ messageId: this.message.id, emoji });
  }

  toggleAudioPlayback(): void {
    const audio = this.audioPlayerRef?.nativeElement;
    if (!audio) return;
    if (audio.paused) {
      audio.playbackRate = this.playbackRate();
      void audio.play().catch(() => {
        this.audioPlaying.set(false);
      });
    } else {
      audio.pause();
    }
  }

  cyclePlaybackRate(): void {
    const current = this.playbackRate();
    const next: 1 | 1.5 | 2 = current === 1 ? 1.5 : current === 1.5 ? 2 : 1;
    this.playbackRate.set(next);
    if (this.audioPlayerRef?.nativeElement) {
      this.audioPlayerRef.nativeElement.playbackRate = next;
    }
  }

  onAudioMetadata(): void {
    const audio = this.audioPlayerRef?.nativeElement;
    if (!audio) return;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      this.audioLoadedDuration.set(audio.duration);
    }
  }

  onAudioTimeUpdate(): void {
    const audio = this.audioPlayerRef?.nativeElement;
    if (!audio) return;
    this.audioCurrentSec.set(audio.currentTime || 0);
  }

  onAudioEnded(): void {
    this.audioPlaying.set(false);
    this.audioCurrentSec.set(0);
  }

  seekAudio(event: Event): void {
    const audio = this.audioPlayerRef?.nativeElement;
    if (!audio) return;
    const target = event.target as HTMLInputElement;
    const val = Number(target.value);
    if (Number.isFinite(val)) {
      audio.currentTime = val;
      this.audioCurrentSec.set(val);
    }
  }
}
