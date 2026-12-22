import {
  Component,
  ElementRef,
  EventEmitter,
  OnDestroy,
  Output,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ChatService } from '../../services/chat.service';
import { CallService } from '../../services/call.service';
import { E2eeService } from '../../services/e2ee.service';
import { ChatMessage, MessageAttachment, UserProfile } from '../../models/chat.models';
import { formatFingerprintBlocks } from '../../utils/e2ee-crypto';
import { MessageBubbleComponent } from '../message-bubble/message-bubble.component';
import {
  formatAudioDuration,
  formatDateDivider,
  formatLastSeen,
  getInitials,
  isSameDay,
} from '../../utils/formatters';

@Component({
  selector: 'app-chat-window',
  standalone: true,
  imports: [FormsModule, MessageBubbleComponent],
  templateUrl: './chat-window.component.html',
  styleUrl: './chat-window.component.scss',
})
export class ChatWindowComponent implements OnDestroy {
  readonly chat = inject(ChatService);
  readonly call = inject(CallService);
  readonly e2ee = inject(E2eeService);
  @Output() openAddUser = new EventEmitter<void>();

  @ViewChild('messagesViewport') messagesViewport?: ElementRef<HTMLDivElement>;
  @ViewChild('composerInput') composerInput?: ElementRef<HTMLTextAreaElement>;

  private mediaRecorder: MediaRecorder | null = null;
  private recordStream: MediaStream | null = null;
  private recordTimer: ReturnType<typeof setInterval> | null = null;
  private recordChunks: Blob[] = [];
  private shouldSendOnStop = false;

  readonly draft = signal('');
  readonly pendingAttachment = signal<MessageAttachment | null>(null);
  readonly attachmentError = signal<string | null>(null);
  readonly showEmojiPicker = signal(false);
  readonly showInChatSearch = signal(false);
  readonly showHeaderMenu = signal(false);
  readonly inChatQuery = signal('');
  readonly lightboxImage = signal<string | null>(null);
  readonly isRecording = signal(false);
  readonly recordingSeconds = signal(0);
  readonly sendingVoice = signal(false);
  readonly showSecurityModal = signal(false);
  readonly activeSafetyNumber = signal<string | null>(null);
  readonly backupUnlockPassword = signal('');
  readonly backupUnlockError = signal<string | null>(null);
  readonly unlockBusy = signal(false);

  formatFingerprintBlocks = formatFingerprintBlocks;

  readonly emojis = ['😀', '😂', '😍', '🥳', '👍', '🙏', '🔥', '🎉', '❤️', '💯', '🤔', '😎', '🚀', '✅', '💡', '👋'];
  readonly botPrompts = ['help', 'who is online', 'calc 42 * 18', 'joke', 'time'];

  getInitials = getInitials;
  formatLastSeen = formatLastSeen;
  formatDateDivider = formatDateDivider;
  formatAudioDuration = formatAudioDuration;

  readonly displayedMessages = computed<ChatMessage[]>(() => {
    const q = this.inChatQuery().trim().toLowerCase();
    const list = this.chat.messages();
    if (!q) return list;
    return list.filter((m) => m.text.toLowerCase().includes(q));
  });

  constructor() {
    effect(() => {
      // Trigger scroll whenever messages or typing indicator changes
      this.chat.messages();
      this.chat.activeTypingLabel();
      this.chat.activePeerId();
      this.showHeaderMenu.set(false);
      setTimeout(() => this.scrollToBottom(), 20);
    });
  }

  ngOnDestroy(): void {
    this.cancelRecording();
  }

  shouldShowDateDivider(index: number, list: ChatMessage[]): boolean {
    if (index === 0) return true;
    return !isSameDay(list[index - 1].createdAt, list[index].createdAt);
  }

  onDraftInput(value: string): void {
    this.draft.set(value);
    if (value.trim()) {
      this.chat.notifyTyping();
    } else {
      this.chat.stopTyping();
    }
  }

  onComposerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.send();
    }
  }

  async send(): Promise<void> {
    const text = this.draft();
    const attachment = this.pendingAttachment();
    if (!text.trim() && !attachment) return;

    this.draft.set('');
    this.pendingAttachment.set(null);
    this.attachmentError.set(null);
    this.showEmojiPicker.set(false);

    await this.chat.sendMessage(text, attachment);
    this.composerInput?.nativeElement?.focus();
  }

  async sendQuickPrompt(prompt: string): Promise<void> {
    await this.chat.sendMessage(prompt, null);
    this.composerInput?.nativeElement?.focus();
  }

  insertBotMention(): void {
    const current = this.draft();
    const next = current.startsWith('@bot ') ? current : `@bot ${current}`;
    this.draft.set(next);
    this.composerInput?.nativeElement?.focus();
  }

  appendEmoji(emoji: string): void {
    this.draft.update((v) => v + emoji);
    this.composerInput?.nativeElement?.focus();
  }

  async startRecording(): Promise<void> {
    if (this.isRecording() || this.sendingVoice()) return;
    this.attachmentError.set(null);

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      this.attachmentError.set(
        'Voice recording requires HTTPS or localhost with microphone permission.'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeCandidates = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg;codecs=opus',
        'audio/mp4',
      ];
      const chosenMime = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
      const recorder = chosenMime
        ? new MediaRecorder(stream, { mimeType: chosenMime })
        : new MediaRecorder(stream);

      this.recordStream = stream;
      this.mediaRecorder = recorder;
      this.recordChunks = [];
      this.shouldSendOnStop = false;
      this.recordingSeconds.set(0);
      this.isRecording.set(true);

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          this.recordChunks.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const duration = Math.max(1, this.recordingSeconds());
        const chunks = this.recordChunks;
        const sendIt = this.shouldSendOnStop;
        const mime = recorder.mimeType || chosenMime || 'audio/webm';

        this.cleanupRecorderResources();

        if (!sendIt || chunks.length === 0) return;

        const blob = new Blob(chunks, { type: mime });
        if (blob.size > 2.1 * 1024 * 1024) {
          this.attachmentError.set('Voice message exceeded 2.1 MB limit.');
          return;
        }

        this.sendingVoice.set(true);
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = String(reader.result || '');
          const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm';
          void this.chat
            .sendMessage('', {
              name: `voice-message.${ext}`,
              dataUrl,
              mimeType: mime,
              kind: 'audio',
              durationSeconds: duration,
            })
            .finally(() => {
              this.sendingVoice.set(false);
            });
        };
        reader.onerror = () => {
          this.sendingVoice.set(false);
          this.attachmentError.set('Failed to read recorded audio.');
        };
        reader.readAsDataURL(blob);
      };

      recorder.start(250);
      this.recordTimer = setInterval(() => {
        this.recordingSeconds.update((s) => {
          const next = s + 1;
          if (next >= 120) {
            this.stopAndSendRecording();
          }
          return next;
        });
      }, 1000);
    } catch (err: unknown) {
      this.cleanupRecorderResources();
      const errName = (err as { name?: string })?.name || '';
      if (errName === 'NotAllowedError' || errName === 'SecurityError') {
        this.attachmentError.set(
          'Microphone permission blocked (allow mic and trust Local CA cert so HTTPS shows Secure).'
        );
      } else {
        this.attachmentError.set(
          'No microphone detected — you can still attach an MP3/WAV/OGG/WebM file with the clip icon.'
        );
      }
    }
  }

  stopAndSendRecording(): void {
    if (!this.isRecording() || !this.mediaRecorder) return;
    this.shouldSendOnStop = true;
    this.isRecording.set(false);
    if (this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    }
  }

  cancelRecording(): void {
    this.shouldSendOnStop = false;
    this.isRecording.set(false);
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    } else {
      this.cleanupRecorderResources();
    }
  }

  private cleanupRecorderResources(): void {
    if (this.recordTimer) {
      clearInterval(this.recordTimer);
      this.recordTimer = null;
    }
    if (this.recordStream) {
      for (const track of this.recordStream.getTracks()) {
        track.stop();
      }
      this.recordStream = null;
    }
    this.mediaRecorder = null;
    this.recordChunks = [];
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    this.attachmentError.set(null);
    const allowedImages = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
    const allowedAudio = ['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/x-m4a'];
    const isImage = allowedImages.includes(file.type);
    const isAudio = allowedAudio.includes(file.type);

    if (!isImage && !isAudio) {
      this.attachmentError.set('Select a PNG/JPEG/GIF/WebP image or MP3/WAV/OGG/WebM/M4A audio file.');
      return;
    }
    if (file.size > 2.1 * 1024 * 1024) {
      this.attachmentError.set('Attachment must be under 2.1 MB.');
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      this.pendingAttachment.set({
        name: file.name,
        dataUrl: String(reader.result || ''),
        mimeType: file.type,
        kind: isAudio ? 'audio' : 'image',
      });
    };
    reader.readAsDataURL(file);
  }

  startReply(message: ChatMessage): void {
    this.chat.replyingTo.set(message);
    this.composerInput?.nativeElement?.focus();
  }

  clearChat(): void {
    this.chat.clearActiveChat();
  }

  toggleSearch(): void {
    this.showHeaderMenu.set(false);
    this.showInChatSearch.update((v) => !v);
    if (!this.showInChatSearch()) {
      this.inChatQuery.set('');
    }
  }

  toggleHeaderMenu(): void {
    this.showHeaderMenu.update((v) => !v);
  }

  async openSafetyModal(peer: UserProfile): Promise<void> {
    this.showHeaderMenu.set(false);
    this.activeSafetyNumber.set(null);
    this.showSecurityModal.set(true);
    const num = await this.e2ee.computePeerSafetyNumber(peer);
    this.activeSafetyNumber.set(num);
  }

  async unlockEncryptedChats(): Promise<void> {
    const pwd = this.backupUnlockPassword();
    if (!pwd || this.unlockBusy()) return;
    this.unlockBusy.set(true);
    this.backupUnlockError.set(null);
    const ok = await this.chat.unlockE2eeWithPassword(pwd);
    this.unlockBusy.set(false);
    if (ok) {
      this.backupUnlockPassword.set('');
    } else {
      this.backupUnlockError.set('Incorrect password or passphrase for your E2EE key backup.');
    }
  }

  private scrollToBottom(): void {
    const el = this.messagesViewport?.nativeElement;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }
}
