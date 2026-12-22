import { Component, inject, signal } from '@angular/core';
import { ChatService } from './services/chat.service';
import { PushService } from './services/push.service';
import { LoginComponent } from './components/login/login.component';
import { SidebarComponent } from './components/sidebar/sidebar.component';
import { ChatWindowComponent } from './components/chat-window/chat-window.component';
import { ProfileModalComponent } from './components/profile-modal/profile-modal.component';
import { AddUserModalComponent } from './components/add-user-modal/add-user-modal.component';
import { CallOverlayComponent } from './components/call-overlay/call-overlay.component';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    LoginComponent,
    SidebarComponent,
    ChatWindowComponent,
    ProfileModalComponent,
    AddUserModalComponent,
    CallOverlayComponent,
  ],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  readonly chat = inject(ChatService);
  readonly push = inject(PushService);
  readonly profileOpen = signal(false);
  readonly addUserOpen = signal(false);
  readonly addUserSeed = signal('');

  openAddUserModal(initialUsername = ''): void {
    this.addUserSeed.set(initialUsername);
    this.addUserOpen.set(true);
  }
}
