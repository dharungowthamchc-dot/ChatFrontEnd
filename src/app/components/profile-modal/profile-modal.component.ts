import { Component, EventEmitter, Output, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ChatService } from '../../services/chat.service';
import { getInitials } from '../../utils/formatters';

@Component({
  selector: 'app-profile-modal',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './profile-modal.component.html',
  styleUrl: './profile-modal.component.scss',
})
export class ProfileModalComponent {
  readonly chat = inject(ChatService);
  @Output() closeModal = new EventEmitter<void>();

  displayName = signal(this.chat.currentUser()?.displayName || '');
  about = signal(this.chat.currentUser()?.about || '');
  saving = signal(false);

  currentPassword = signal('');
  newPassword = signal('');
  securityMsg = signal<string | null>(null);
  securityErr = signal<string | null>(null);
  securityBusy = signal(false);

  getInitials = getInitials;

  async save(): Promise<void> {
    if (!this.displayName().trim() || this.saving()) return;
    this.saving.set(true);
    const ok = await this.chat.updateProfile(this.displayName().trim(), this.about().trim());
    this.saving.set(false);
    if (ok) {
      this.closeModal.emit();
    }
  }

  async updatePassword(): Promise<void> {
    if (this.newPassword().length < 4 || this.securityBusy()) return;
    this.securityErr.set(null);
    this.securityMsg.set(null);
    this.securityBusy.set(true);
    const res = await this.chat.changePassword(this.currentPassword(), this.newPassword());
    this.securityBusy.set(false);
    if (res.ok) {
      this.currentPassword.set('');
      this.newPassword.set('');
      this.securityMsg.set('Password updated successfully.');
    } else {
      this.securityErr.set(res.error || 'Could not update password.');
    }
  }

  async enrollBiometric(): Promise<void> {
    if (this.securityBusy()) return;
    this.securityErr.set(null);
    this.securityMsg.set(null);
    this.securityBusy.set(true);
    const res = await this.chat.registerBiometric();
    this.securityBusy.set(false);
    if (res.ok) {
      this.securityMsg.set('Biometric passkey enrolled! You can now sign in with biometrics.');
    } else {
      this.securityErr.set(res.error || 'Biometric registration failed.');
    }
  }

  async toggleRequireBiometric(enabled: boolean): Promise<void> {
    if (this.securityBusy()) return;
    this.securityErr.set(null);
    this.securityMsg.set(null);
    this.securityBusy.set(true);
    const res = await this.chat.setRequireBiometric(enabled);
    this.securityBusy.set(false);
    if (res.ok) {
      this.securityMsg.set(
        enabled
          ? '2-Factor Password + Biometric verification enabled.'
          : '2-Factor Biometric requirement disabled.'
      );
    } else {
      this.securityErr.set(res.error || 'Could not update 2FA setting.');
    }
  }

  async removeBiometrics(): Promise<void> {
    if (this.securityBusy()) return;
    this.securityErr.set(null);
    this.securityMsg.set(null);
    this.securityBusy.set(true);
    const ok = await this.chat.clearBiometrics();
    this.securityBusy.set(false);
    if (ok) {
      this.securityMsg.set('Removed all registered biometric passkeys.');
    }
  }
}
