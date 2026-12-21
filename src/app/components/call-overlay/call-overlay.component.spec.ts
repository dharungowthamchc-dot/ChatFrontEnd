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
});
