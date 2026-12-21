import { Component, EventEmitter, Input, OnInit, Output, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ChatService } from '../../services/chat.service';
import { UserProfile } from '../../models/chat.models';

@Component({
  selector: 'app-add-user-modal',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './add-user-modal.component.html',
  styleUrl: './add-user-modal.component.scss',
})
export class AddUserModalComponent implements OnInit {
  private readonly chat = inject(ChatService);

  @Input() initialUsername = '';
  @Output() closeModal = new EventEmitter<void>();

  username = signal('');
  displayName = signal('');
  password = signal('');
  phone = signal('');
  about = signal('Hey there! I am using WhatsChat.');
  submitting = signal(false);
  error = signal<string | null>(null);
  existingUser = signal<UserProfile | null>(null);

  ngOnInit(): void {
    if (this.initialUsername) {
      this.username.set(this.initialUsername);
      this.displayName.set(this.initialUsername);
    }
  }

  async submit(openInNewTab: boolean): Promise<void> {
    const rawUser = this.username().trim();
    const pwd = this.password();
    if (!rawUser || pwd.length < 4 || this.submitting()) return;

    this.error.set(null);
    this.existingUser.set(null);
    this.submitting.set(true);

    const res = await this.chat.createUser({
      username: rawUser,
      displayName: this.displayName().trim() || rawUser,
      password: pwd,
      phone: this.phone().trim() || undefined,
      about: this.about().trim() || undefined,
    });

    this.submitting.set(false);

    if (!res.ok || !res.user) {
      this.error.set(res.error || 'Could not add user.');
      this.existingUser.set(res.existingUser ?? null);
      return;
    }

    await this.chat.selectPeer(res.user.id);
    if (openInNewTab) {
      this.chat.openUserTab(res.user.username);
    }
    this.closeModal.emit();
  }

  async openExisting(openInNewTab: boolean): Promise<void> {
    const existing = this.existingUser();
    if (!existing) return;
    await this.chat.selectPeer(existing.id);
    if (openInNewTab) {
      this.chat.openUserTab(existing.username);
    }
    this.closeModal.emit();
  }
}
