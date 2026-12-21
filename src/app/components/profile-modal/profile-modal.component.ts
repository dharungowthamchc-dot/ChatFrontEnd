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
}
