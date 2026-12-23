import { Component, EventEmitter, Output, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ChatService } from '../../services/chat.service';
import { CallService } from '../../services/call.service';
import { PushService } from '../../services/push.service';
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
  readonly call = inject(CallService);
  readonly push = inject(PushService);
  @Output() closeModal = new EventEmitter<void>();

  displayName = signal(this.chat.currentUser()?.displayName || '');
  about = signal(this.chat.currentUser()?.about || '');
  saving = signal(false);

  currentPassword = signal('');
  newPassword = signal('');
  recoveryInput = signal('');
  exportedRecovery = signal<string | null>(null);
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

  copyRecoveryKey(): void {
    const exported = this.chat.e2ee.exportRecoveryBundle();
    if (!exported) {
      this.securityErr.set('Unlock encryption keys first before exporting.');
      return;
    }
    this.exportedRecovery.set(exported);
    this.securityErr.set(null);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(exported).then(
        () => this.securityMsg.set('Recovery key bundle copied to clipboard. Store it safely offline.'),
        () => this.securityMsg.set('Recovery key bundle shown below — copy and store it offline.')
      );
    } else {
      this.securityMsg.set('Recovery key bundle shown below — copy and store it offline.');
    }
  }

  async importRecoveryKey(): Promise<void> {
    const raw = this.recoveryInput().trim();
    if (!raw || this.securityBusy()) return;
    this.securityBusy.set(true);
    this.securityErr.set(null);
    this.securityMsg.set(null);
    const ok = await this.chat.importE2eeRecoveryKey(raw);
    this.securityBusy.set(false);
    if (ok) {
      this.recoveryInput.set('');
      this.securityMsg.set('Recovery key imported and encrypted messages unlocked!');
    } else {
      this.securityErr.set('Invalid recovery key JSON for this user.');
    }
  }

  async rotateEncryptionKeys(): Promise<void> {
    if (this.securityBusy()) return;
    this.securityBusy.set(true);
    this.securityErr.set(null);
    this.securityMsg.set(null);
    const ok = await this.chat.rotateE2eeKeys();
    this.securityBusy.set(false);
    if (ok) {
      this.exportedRecovery.set(null);
      this.securityMsg.set('Generated and published a fresh ECDH P-256 + ECDSA P-256 key pair.');
    } else {
      this.securityErr.set('Could not rotate encryption keys.');
    }
  }

  sendDelayedTestAlert(): void {
    this.securityErr.set(null);
    if (this.push.permission() !== 'granted') {
      void this.push.enableNotifications();
      return;
    }
    this.push.scheduleTestHomeAlert(3000);
    this.securityMsg.set(
      'Test alert scheduled in 3 seconds — switch to your Home Screen or lock screen now!'
    );
  }
}
