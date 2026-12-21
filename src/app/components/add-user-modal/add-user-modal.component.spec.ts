import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { AddUserModalComponent } from './add-user-modal.component';
import { ChatService } from '../../services/chat.service';

describe('AddUserModalComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AddUserModalComponent],
      providers: [provideHttpClient()],
    }).compileComponents();
  });

  it('pre-populates username and displayName from initialUsername input', async () => {
    const fixture = TestBed.createComponent(AddUserModalComponent);
    fixture.componentInstance.initialUsername = 'priya';
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fixture.componentInstance.username()).toBe('priya');
    expect(fixture.componentInstance.displayName()).toBe('priya');
  });

  it('calls createUser and selects the newly created peer on submit', async () => {
    const chat = TestBed.inject(ChatService);
    const createdUser = {
      id: 'neha',
      username: 'neha',
      displayName: 'Neha Verma',
      phone: '+1 555-0199',
      about: 'Hey there!',
      avatarColor: '#00a884',
      isBot: false,
      online: false,
      lastSeen: new Date().toISOString(),
    };
    const createSpy = vi.spyOn(chat, 'createUser').mockResolvedValue({ ok: true, user: createdUser });
    const selectSpy = vi.spyOn(chat, 'selectPeer').mockResolvedValue();

    const fixture = TestBed.createComponent(AddUserModalComponent);
    fixture.componentInstance.username.set('neha');
    fixture.componentInstance.displayName.set('Neha Verma');
    fixture.componentInstance.password.set('neha123');
    let closed = false;
    fixture.componentInstance.closeModal.subscribe(() => {
      closed = true;
    });

    await fixture.componentInstance.submit(false);

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'neha', displayName: 'Neha Verma', password: 'neha123' })
    );
    expect(selectSpy).toHaveBeenCalledWith('neha');
    expect(closed).toBe(true);
  });
});
