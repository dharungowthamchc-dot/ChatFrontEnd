import { Component, EventEmitter, Output, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ChatService, buildConversationId } from '../../services/chat.service';
import { PushService } from '../../services/push.service';
import { ContactSummary } from '../../models/chat.models';
import { formatAudioDuration, formatShortTime, getInitials } from '../../utils/formatters';

@Component({
  selector: 'app-sidebar',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './sidebar.component.html',
  styleUrl: './sidebar.component.scss',
})
export class SidebarComponent {
  readonly chat = inject(ChatService);
  readonly push = inject(PushService);
  @Output() openProfile = new EventEmitter<void>();
  @Output() openAddUser = new EventEmitter<string>();

  getInitials = getInitials;
  formatShortTime = formatShortTime;

  isContactTyping(contact: ContactSummary): boolean {
    const me = this.chat.currentUser();
    if (!me) return false;
    const convId = buildConversationId(me.id, contact.id);
    return Boolean(this.chat.typingByConversation()[convId]);
  }

  getPreviewText(contact: ContactSummary): string {
    const last = contact.lastMessage;
    if (!last) return contact.about;
    if (last.deletedForEveryone) return 'This message was deleted';
    if (last.attachment && !last.text) {
      if (last.type === 'audio' || last.attachment.kind === 'audio') {
        const dur = last.attachment.durationSeconds
          ? ` (${formatAudioDuration(last.attachment.durationSeconds)})`
          : '';
        return `🎤 Voice message${dur}`;
      }
      return '📷 Photo';
    }
    const prefix = last.isBotReply ? 'J.A.R.V.I.S.: ' : '';
    return prefix + last.text;
  }

  selectContact(contactId: string): void {
    void this.chat.selectPeer(contactId);
  }

  onContactListScroll(event: Event): void {
    const el = event.target as HTMLElement | null;
    if (!el || this.chat.loadingMoreContacts() || !this.chat.contactsHasMore()) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 72) {
      void this.chat.loadMoreContacts();
    }
  }
}
