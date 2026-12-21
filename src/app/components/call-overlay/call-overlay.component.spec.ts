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
});
