import { Component, ElementRef, OnInit, ViewChild, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ChatService } from '../../services/chat.service';
import { UserProfile } from '../../models/chat.models';
import { getInitials } from '../../utils/formatters';

interface DirectoryEntry {
  username: string;
  displayName: string;
  about: string;
  avatarColor: string;
  online?: boolean;
  hasPassword?: boolean;
  hasBiometric?: boolean;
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
  @ViewChild('passwordInput') passwordInput?: ElementRef<HTMLInputElement>;

  username = signal('');
  displayName = signal('');
  about = signal('Hey there! I am using WhatsChat.');
  password = signal('');
  showPassword = signal(false);
  enrollBiometricAfterLogin = signal(false);
  submitting = signal(false);
  biometricStatus = signal<string | null>(null);

  readonly directoryUsers = signal<DirectoryEntry[]>([
    { username: 'alice', displayName: 'Alice Johnson', about: 'Available for real-time socket chat!', avatarColor: '#7c5dfa' },
    { username: 'bob', displayName: 'Bob Smith', about: 'At work 💻', avatarColor: '#0088cc' },
    { username: 'charlie', displayName: 'Charlie Patel', about: 'Hey there! I am using WhatsApp.', avatarColor: '#d97706' },
  ]);

  readonly matchedUser = computed<DirectoryEntry | null>(() => {
    const clean = this.username().trim().toLowerCase();
    if (!clean) return null;
    return this.directoryUsers().find((u) => u.username === clean) ?? null;
  });

  getInitials = getInitials;

  ngOnInit(): void {
    const prefill = this.chat.prefillUsername();
    if (prefill) {
      this.username.set(prefill);
    }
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
          hasPassword: u.hasPassword,
          hasBiometric: u.hasBiometric,
        }))
      );
      const matched = this.matchedUser();
      if (matched) {
        this.displayName.set(matched.displayName);
        this.about.set(matched.about);
      }
    }
  }

  selectDirectoryUser(entry: DirectoryEntry): void {
    this.username.set(entry.username);
    this.displayName.set(entry.displayName);
    this.about.set(entry.about);
    this.biometricStatus.set(null);
    this.chat.authError.set(null);
    setTimeout(() => this.passwordInput?.nativeElement?.focus(), 0);
  }

  async signIn(): Promise<void> {
    const user = this.username().trim();
    const pwd = this.password();
    if (!user || pwd.length < 4 || this.submitting()) return;

    this.submitting.set(true);
    this.biometricStatus.set(null);

    const res = await this.chat.login({
      username: user,
      displayName: this.displayName().trim() || user,
      about: this.about().trim(),
      password: pwd,
    });

    if (!res.ok && res.requireBiometric) {
      this.biometricStatus.set('Password verified. Complete biometric prompt to finish sign-in...');
      await this.chat.loginWithBiometric(user);
      this.biometricStatus.set(null);
      this.submitting.set(false);
      return;
    }

    if (res.ok && this.enrollBiometricAfterLogin() && this.chat.biometricSupported()) {
      await this.chat.registerBiometric('Primary Device Biometric');
    }
    this.submitting.set(false);
  }

  async signInBiometric(): Promise<void> {
    const user = this.username().trim();
    if (!user || this.submitting()) return;
    this.submitting.set(true);
    this.biometricStatus.set('Waiting for device biometric verification...');
    await this.chat.loginWithBiometric(user);
    this.biometricStatus.set(null);
    this.submitting.set(false);
  }
}
