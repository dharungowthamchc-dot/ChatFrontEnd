import { Component, OnDestroy, inject, signal } from '@angular/core';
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
export class App implements OnDestroy {
  readonly chat = inject(ChatService);
  readonly push = inject(PushService);
  readonly profileOpen = signal(false);
  readonly addUserOpen = signal(false);
  readonly addUserSeed = signal('');

  private maxViewportHeight = typeof window !== 'undefined' ? window.innerHeight : 0;

  private readonly syncMobileViewport = () => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const vv = window.visualViewport;
    const height = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    if (height > this.maxViewportHeight && top === 0) {
      this.maxViewportHeight = height;
    }

    const activeTag = document.activeElement?.tagName;
    const isInputFocused = activeTag === 'TEXTAREA' || activeTag === 'INPUT';
    const isMobileEnv =
      window.innerWidth <= 768 ||
      window.matchMedia?.('(pointer: coarse)').matches ||
      navigator.maxTouchPoints > 0;
    const baseline = Math.max(window.innerHeight, this.maxViewportHeight);
    const kbOpen = isMobileEnv && baseline - height > 120 && isInputFocused;

    const root = document.documentElement;
    root.style.setProperty('--app-viewport-height', `${Math.round(height)}px`);
    root.style.setProperty('--app-viewport-top', `${Math.round(top)}px`);
    root.classList.toggle('keyboard-open', kbOpen);
    if (kbOpen && window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  };

  private readonly handleOrientationReset = () => {
    if (typeof window === 'undefined') return;
    this.maxViewportHeight = window.innerHeight;
    setTimeout(this.syncMobileViewport, 80);
  };

  constructor() {
    if (typeof window !== 'undefined') {
      this.syncMobileViewport();
      window.visualViewport?.addEventListener('resize', this.syncMobileViewport);
      window.visualViewport?.addEventListener('scroll', this.syncMobileViewport);
      window.addEventListener('resize', this.syncMobileViewport);
      window.addEventListener('orientationchange', this.handleOrientationReset);
      document.addEventListener('focusin', this.syncMobileViewport);
      document.addEventListener('focusout', this.syncMobileViewport);
    }
  }

  ngOnDestroy(): void {
    if (typeof window === 'undefined') return;
    window.visualViewport?.removeEventListener('resize', this.syncMobileViewport);
    window.visualViewport?.removeEventListener('scroll', this.syncMobileViewport);
    window.removeEventListener('resize', this.syncMobileViewport);
    window.removeEventListener('orientationchange', this.handleOrientationReset);
    document.removeEventListener('focusin', this.syncMobileViewport);
    document.removeEventListener('focusout', this.syncMobileViewport);
    if (typeof document !== 'undefined') {
      document.documentElement.classList.remove('keyboard-open');
    }
  }

  openAddUserModal(initialUsername = ''): void {
    this.addUserSeed.set(initialUsername);
    this.addUserOpen.set(true);
  }
}
