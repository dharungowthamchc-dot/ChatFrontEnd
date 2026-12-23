import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { CallOverlayComponent } from './call-overlay.component';
import { CallService } from '../../services/call.service';

describe('CallOverlayComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CallOverlayComponent],
      providers: [provideHttpClient()],
    }).compileComponents();
  });

  it('stays hidden when call phase is idle', async () => {
    const fixture = TestBed.createComponent(CallOverlayComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fixture.nativeElement.querySelector('.call-stage')).toBeNull();
    expect(fixture.nativeElement.querySelector('.incoming-backdrop')).toBeNull();
  });

  it('renders incoming video call controls when ringing', async () => {
    const call = TestBed.inject(CallService);
    call.phase.set('incoming');
    call.callType.set('video');
    call.peer.set({
      id: 'bob',
      username: 'bob',
      displayName: 'Bob Smith',
      phone: '+1 555-0102',
      about: 'Available',
      avatarColor: '#0088cc',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    });

    const fixture = TestBed.createComponent(CallOverlayComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fixture.nativeElement.querySelector('.incoming-card')?.textContent).toContain('Bob Smith');
    expect(fixture.nativeElement.querySelector('.call-circle-btn.accept')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('.call-circle-btn.decline')).toBeTruthy();
  });

  it('keeps localVideo and remoteVideo muted while routing remote audio solely to <audio>', async () => {
    const call = TestBed.inject(CallService);
    call.phase.set('active');
    call.callType.set('video');
    call.peer.set({
      id: 'bob',
      username: 'bob',
      displayName: 'Bob Smith',
      phone: '+1 555-0102',
      about: 'Available',
      avatarColor: '#0088cc',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    });

    const fixture = TestBed.createComponent(CallOverlayComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 10));

    const localEl = fixture.componentInstance.localVideoRef?.nativeElement;
    const remoteVideoEl = fixture.componentInstance.remoteVideoRef?.nativeElement;
    const remoteAudioEl = fixture.componentInstance.remoteAudioRef?.nativeElement;

    expect(localEl?.muted).toBe(true);
    expect(localEl?.volume).toBe(0);
    expect(remoteVideoEl?.muted).toBe(true);
    expect(remoteAudioEl).toBeTruthy();
    expect(remoteAudioEl?.muted).toBe(false);
  });

  it('toggles between Normal and Speaker audio levels and swaps video slots', async () => {
    const call = TestBed.inject(CallService);
    call.phase.set('active');
    call.callType.set('video');
    call.peer.set({
      id: 'bob',
      username: 'bob',
      displayName: 'Bob Smith',
      phone: '+1 555-0102',
      about: 'Available',
      avatarColor: '#0088cc',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    });

    const fixture = TestBed.createComponent(CallOverlayComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 10));

    const audioEl = fixture.componentInstance.remoteAudioRef?.nativeElement;
    expect(call.audioOutputMode()).toBe('normal');
    expect(audioEl?.volume).toBeCloseTo(0.75, 2);

    await call.toggleSpeakerMode();
    fixture.detectChanges();
    expect(call.audioOutputMode()).toBe('speaker');
    expect(audioEl?.volume).toBe(1);

    const localSlotBefore = fixture.nativeElement.querySelector('.local-slot') as HTMLElement;
    expect(localSlotBefore.classList.contains('slot-pip')).toBe(true);

    call.toggleSwapScreens();
    fixture.detectChanges();
    expect(localSlotBefore.classList.contains('slot-main')).toBe(true);
  });

  it('omits local CA certificate download link on non-LAN HTTPS origins', async () => {
    const call = TestBed.inject(CallService);
    (call as unknown as { isLocalLanOrigin: boolean }).isLocalLanOrigin = false;
    (call as unknown as { isHttpOrigin: boolean }).isHttpOrigin = false;
    call.phase.set('active');
    call.callType.set('video');
    call.mediaNotice.set('Browser blocked camera/mic — allow permissions in browser settings.');

    const fixture = TestBed.createComponent(CallOverlayComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    const noticeEl = fixture.nativeElement.querySelector('.media-notice') as HTMLElement;
    expect(noticeEl).toBeTruthy();
    expect(noticeEl.textContent).not.toContain('Download Local CA Cert');
  });

  it('shows Live Call Translation button and drawer in normal audio and video calls', async () => {
    const call = TestBed.inject(CallService);
    call.phase.set('active');
    call.callType.set('audio');
    call.peer.set({
      id: 'bob',
      username: 'bob',
      displayName: 'Bob Smith',
      phone: '+1 555-0102',
      about: 'Available',
      avatarColor: '#0088cc',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    });

    const fixture = TestBed.createComponent(CallOverlayComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    const translateBtn = fixture.nativeElement.querySelector(
      'button[aria-label="Live Call Translation"]'
    ) as HTMLButtonElement;
    expect(translateBtn).toBeTruthy();

    translateBtn.click();
    fixture.detectChanges();
    const drawer = fixture.nativeElement.querySelector('.call-translate-drawer') as HTMLElement;
    expect(drawer).toBeTruthy();
    expect(drawer.textContent).toContain('Live Voice Translation');
    expect(drawer.querySelectorAll('select').length).toBe(1);
    expect(drawer.querySelector('input[type="text"]')).toBeNull();
  });

  it('shows Tap to Hear Voice prompt when browser blocks remote audio autoplay', async () => {
    const call = TestBed.inject(CallService);
    call.phase.set('active');
    call.callType.set('audio');
    call.audioPlaybackBlocked.set(true);

    const fixture = TestBed.createComponent(CallOverlayComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fixture.nativeElement.textContent).toContain('Tap to Hear Voice');
  });
});
