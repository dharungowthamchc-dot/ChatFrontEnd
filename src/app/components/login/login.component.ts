import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ChatService } from '../../services/chat.service';
import { UserProfile } from '../../models/chat.models';
import { getInitials } from '../../utils/formatters';

interface QuickPreset {
  username: string;
  displayName: string;
  about: string;
  avatarColor: string;
  online?: boolean;
}

@Component({
  selector: 'app-login',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './login.component.html',
  styleUrl: './login.component.scss',
})
export class LoginComponent implements OnInit {
  readonly chat = inject(ChatService);

  username = signal('');
  displayName = signal('');
  about = signal('Hey there! I am using WhatsChat.');
  submitting = signal(false);

  readonly directoryUsers = signal<QuickPreset[]>([
    { username: 'alice', displayName: 'Alice Johnson', about: 'Available for real-time socket chat!', avatarColor: '#7c5dfa' },
    { username: 'bob', displayName: 'Bob Smith', about: 'At work 💻', avatarColor: '#0088cc' },
    { username: 'charlie', displayName: 'Charlie Patel', about: 'Hey there! I am using WhatsApp.', avatarColor: '#d97706' },
  ]);

  getInitials = getInitials;

  ngOnInit(): void {
    void this.loadDirectory();
  }

  async loadDirectory(): Promise<void> {
    const users: UserProfile[] = await this.chat.fetchAvailableUsers();
    if (users.length > 0) {
      this.directoryUsers.set(
        users.map((u) => ({
          username: u.username,
          displayName: u.displayName,
          about: u.about,
          avatarColor: u.avatarColor,
          online: u.online,
        }))
      );
    }
  }

  async signIn(): Promise<void> {
    const user = this.username().trim();
    if (!user || this.submitting()) return;
    this.submitting.set(true);
    await this.chat.login({
      username: user,
      displayName: this.displayName().trim() || user,
      about: this.about().trim(),
    });
    this.submitting.set(false);
  }

  async quickJoin(preset: QuickPreset): Promise<void> {
    if (this.submitting()) return;
    this.submitting.set(true);
    await this.chat.login({
      username: preset.username,
      displayName: preset.displayName,
      about: preset.about,
    });
    this.submitting.set(false);
  }
}
