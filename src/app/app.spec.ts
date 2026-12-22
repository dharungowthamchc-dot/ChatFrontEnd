import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { App } from './app';
import { environment } from '../environments/environment';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('should render the WhatsChat login screen when signed out', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('h1')?.textContent).toContain('WhatsChat');
  });

  it('uses the Render API base path without trailing slash', () => {
    expect(environment.backendUrl).toBe('https://chat-kmie.onrender.com');
  });

  it('shows notification permission prompt and heads-up banner for incoming messages when signed in', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;

    app.chat.currentUser.set({
      id: 'bob',
      username: 'bob',
      displayName: 'Bob',
      phone: '',
      about: 'Hey',
      avatarColor: '#00a884',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    });
    app.push.supported.set(true);
    app.push.permission.set('default');
    app.push.promptDismissed.set(false);
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.wa-notif-prompt')?.textContent).toContain('Enable Alerts');

    const dismissBtn = compiled.querySelector('.wa-notif-dismiss') as HTMLButtonElement | null;
    dismissBtn?.click();
    fixture.detectChanges();
    expect(compiled.querySelector('.wa-notif-prompt')).toBeNull();

    app.chat.incomingMessageAlert$.next({
      id: 'msg-1',
      conversationId: 'alice:bob',
      senderId: 'alice',
      senderName: 'Alice',
      recipientId: 'bob',
      text: 'Pick up the call!',
      type: 'text',
      replyTo: null,
      attachment: null,
      reactions: [],
      status: 'delivered',
      isBotReply: false,
      deletedForEveryone: false,
      createdAt: new Date().toISOString(),
    });
    fixture.detectChanges();

    const banner = compiled.querySelector('.wa-heads-up');
    expect(banner?.textContent).toContain('Alice');
    expect(banner?.textContent).toContain('Pick up the call!');
  });
});
