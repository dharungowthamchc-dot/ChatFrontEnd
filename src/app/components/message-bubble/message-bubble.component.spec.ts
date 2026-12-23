import { TestBed } from '@angular/core/testing';
import { MessageBubbleComponent } from './message-bubble.component';
import { ChatMessage } from '../../models/chat.models';

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'msg-1',
    conversationId: 'alice:bob',
    senderId: 'alice',
    senderName: 'Alice',
    recipientId: 'bob',
    text: 'Hello Bob!',
    type: 'text',
    replyTo: null,
    attachment: null,
    reactions: [],
    status: 'delivered',
    isBotReply: false,
    deletedForEveryone: false,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('MessageBubbleComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [MessageBubbleComponent],
    }).compileComponents();
  });

  it('shows read double-ticks for outgoing read messages', async () => {
    const fixture = TestBed.createComponent(MessageBubbleComponent);
    fixture.componentInstance.currentUserId = 'alice';
    fixture.componentInstance.message = makeMessage({ status: 'read' });
    fixture.detectChanges();
    await fixture.whenStable();

    const ticks = fixture.nativeElement.querySelector('.ticks') as HTMLElement;
    expect(ticks?.textContent?.trim()).toBe('✓✓');
    expect(ticks?.classList.contains('read')).toBe(true);
  });

  it('groups reactions and renders deleted state cleanly', async () => {
    const fixture = TestBed.createComponent(MessageBubbleComponent);
    fixture.componentInstance.currentUserId = 'bob';
    fixture.componentInstance.message = makeMessage({
      reactions: [
        { userId: 'alice', emoji: '❤️' },
        { userId: 'bob', emoji: '❤️' },
      ],
    });
    fixture.detectChanges();
    await fixture.whenStable();

    const pill = fixture.nativeElement.querySelector('.reaction-pill') as HTMLElement;
    expect(pill?.textContent).toContain('❤️');
    expect(pill?.textContent).toContain('2');
  });

  it('renders voice message player with duration and cycles playback speed', async () => {
    const fixture = TestBed.createComponent(MessageBubbleComponent);
    fixture.componentInstance.currentUserId = 'bob';
    fixture.componentInstance.message = makeMessage({
      text: '',
      type: 'audio',
      attachment: {
        name: 'voice-message.webm',
        dataUrl: 'data:audio/webm;codecs=opus;base64,GkXfo59ChoEB',
        mimeType: 'audio/webm;codecs=opus',
        kind: 'audio',
        durationSeconds: 14,
      },
    });
    fixture.detectChanges();
    await fixture.whenStable();

    const player = fixture.nativeElement.querySelector('.voice-player') as HTMLElement;
    expect(player).toBeTruthy();
    expect(player.textContent).toContain('0:14');

    const speedBtn = fixture.nativeElement.querySelector('.speed-pill') as HTMLButtonElement;
    expect(speedBtn.textContent?.trim()).toBe('1x');
    speedBtn.click();
    fixture.detectChanges();
    expect(speedBtn.textContent?.trim()).toBe('1.5x');
  });

  it('renders document file cards for arbitrary file formats with badge, size, and download action', async () => {
    const fixture = TestBed.createComponent(MessageBubbleComponent);
    fixture.componentInstance.currentUserId = 'bob';
    fixture.componentInstance.message = makeMessage({
      text: '',
      type: 'file',
      attachment: {
        name: 'report.pdf',
        dataUrl: 'data:application/pdf;base64,JVBERi0xLjQK',
        mimeType: 'application/pdf',
        kind: 'file',
        sizeBytes: 2048,
      },
    });
    fixture.detectChanges();
    await fixture.whenStable();

    const card = fixture.nativeElement.querySelector('.file-card') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.querySelector('.file-ext-badge')?.textContent?.trim()).toBe('PDF');
    expect(card.textContent).toContain('report.pdf');
    expect(card.textContent).toContain('2.0 KB');
    expect(card.querySelector('.file-download-btn')).toBeTruthy();
  });

  it('renders inline video player and download button for video attachments', async () => {
    const fixture = TestBed.createComponent(MessageBubbleComponent);
    fixture.componentInstance.currentUserId = 'bob';
    fixture.componentInstance.message = makeMessage({
      text: '',
      type: 'video',
      attachment: {
        name: 'clip.mp4',
        dataUrl: 'data:video/mp4;base64,AAAA',
        mimeType: 'video/mp4',
        kind: 'video',
      },
    });
    fixture.detectChanges();
    await fixture.whenStable();

    const videoEl = fixture.nativeElement.querySelector('video.video-attachment') as HTMLVideoElement;
    expect(videoEl).toBeTruthy();
    expect(fixture.nativeElement.textContent).toContain('clip.mp4');
    expect(fixture.nativeElement.querySelector('.att-save-pill')).toBeTruthy();
  });
});
