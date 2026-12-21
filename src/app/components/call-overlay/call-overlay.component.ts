import { Component, ElementRef, ViewChild, effect, inject } from '@angular/core';
import { CallService } from '../../services/call.service';
import { getInitials } from '../../utils/formatters';

@Component({
  selector: 'app-call-overlay',
  standalone: true,
  imports: [],
  templateUrl: './call-overlay.component.html',
  styleUrl: './call-overlay.component.scss',
})
export class CallOverlayComponent {
  readonly call = inject(CallService);
  getInitials = getInitials;

  @ViewChild('localVideo') localVideoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('remoteVideo') remoteVideoRef?: ElementRef<HTMLVideoElement>;

  constructor() {
    effect(() => {
      const local = this.call.localStream();
      const remote = this.call.remoteStream();
      const phase = this.call.phase();
      if (phase === 'idle') return;
      setTimeout(() => {
        if (this.localVideoRef?.nativeElement && this.localVideoRef.nativeElement.srcObject !== local) {
          this.localVideoRef.nativeElement.srcObject = local;
        }
        if (this.remoteVideoRef?.nativeElement && this.remoteVideoRef.nativeElement.srcObject !== remote) {
          this.remoteVideoRef.nativeElement.srcObject = remote;
        }
      }, 0);
    });
  }
}
