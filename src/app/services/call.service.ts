import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Subscription, firstValueFrom } from 'rxjs';
import { ChatService } from './chat.service';
import { E2eeService } from './e2ee.service';
import {
  E2eeEnvelope,
  E2eePublicKeyBundle,
  deriveCallSessionKeys,
  generateCallEphemeralKeyPair,
} from '../utils/e2ee-crypto';
import {
  MediaFrameCipherBox,
  attachReceiverFrameDecryption,
  attachReceiverScriptTransform,
  attachSenderFrameEncryption,
  attachSenderScriptTransform,
  clearMediaWorkerCall,
  configureMediaWorkerCall,
  supportsEncodedFrameE2ee,
  supportsLegacyEncodedStreamsE2ee,
  supportsScriptTransformE2ee,
} from '../utils/e2ee-media';
import { UserProfile } from '../models/chat.models';
import { environment } from '../../environments/environment';

const PROTECT_CALL_IP_KEY = 'whatschat_protect_call_ip_v1';

export type CallPhase = 'idle' | 'outgoing' | 'incoming' | 'connecting' | 'active';
export type CallType = 'video' | 'audio';

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

@Injectable({
  providedIn: 'root',
})
export class CallService implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly chat = inject(ChatService);
  private readonly e2ee = inject(E2eeService);
  private readonly sub: Subscription;

  private pc: RTCPeerConnection | null = null;
  private activeIceServers: RTCIceServer[] = RTC_CONFIG.iceServers || [];
  private localCallEpk: { pubJwk: JsonWebKey; privJwk: JsonWebKey } | null = null;
  private frameCipherBox: MediaFrameCipherBox = { mode: 'bypass', frameKey: null };
  private wrappedReceivers = new WeakSet<RTCRtpReceiver>();
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private durationInterval: ReturnType<typeof setInterval> | null = null;
  private ringtoneInterval: ReturnType<typeof setInterval> | null = null;
  private ringTimeout: ReturnType<typeof setTimeout> | null = null;
  private errorTimeout: ReturnType<typeof setTimeout> | null = null;
  private audioCtx: AudioContext | null = null;
  private screenStream: MediaStream | null = null;
  private remoteAudioElement: HTMLAudioElement | null = null;
  private currentVideoDeviceId: string | null = null;
  private sendDirTag: 1 | 2 = 1;
  private translationDucking = false;
  private customSinkApplied = false;
  private callPrepPromise: Promise<void> | null = null;
  private callTransformMode: 'none' | 'script' | 'legacy' = 'none';
  private senderTransformsOk = false;
  private readonly handleUserGesture = () => {
    this.unlockAudioContext();
    if (this.remoteAudioElement && this.remoteAudioStream()) {
      void this.tryPlayRemoteAudio(this.remoteAudioElement);
    }
  };

  readonly phase = signal<CallPhase>('idle');
  readonly callId = signal<string | null>(null);
  readonly callType = signal<CallType>('video');
  readonly peer = signal<UserProfile | null>(null);
  readonly localStream = signal<MediaStream | null>(null);
  readonly remoteStream = signal<MediaStream | null>(null);
  readonly micEnabled = signal<boolean>(true);
  readonly cameraEnabled = signal<boolean>(true);
  readonly screenSharing = signal<boolean>(false);
  readonly audioOutputMode = signal<'normal' | 'speaker'>('normal');
  readonly audioPlaybackBlocked = signal<boolean>(false);
  readonly facingMode = signal<'user' | 'environment'>('user');
  readonly switchingCamera = signal<boolean>(false);
  readonly swappedScreens = signal<boolean>(false);
  readonly remoteVideoEnabled = signal<boolean>(true);
  readonly remoteAudioEnabled = signal<boolean>(true);
  readonly mediaNotice = signal<string | null>(null);
  readonly callError = signal<string | null>(null);
  readonly elapsedSeconds = signal<number>(0);
  readonly callSecurityCode = signal<string | null>(null);
  readonly isCallEncrypted = signal<boolean>(false);
  readonly isFrameE2eeActive = signal<boolean>(false);
  readonly hasTurnRelay = signal<boolean>(false);
  readonly protectCallIp = signal<boolean>(this.loadProtectCallIp());
  readonly callDiagnostics = signal<string[]>([]);

  readonly isSecureContext = typeof window !== 'undefined' ? window.isSecureContext : true;
  readonly isHttpOrigin =
    typeof window !== 'undefined' ? window.location.protocol === 'http:' : false;
  readonly isLocalLanOrigin =
    typeof window !== 'undefined'
      ? /^(localhost|127\.0\.0\.1|::1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/i.test(
          window.location.hostname
        ) || window.location.hostname.endsWith('.local')
      : false;
  readonly canScreenShare =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  readonly httpsSwitchUrl = environment.backendUrl.startsWith('https://')
    ? environment.backendUrl
    : typeof window !== 'undefined'
      ? `https://${window.location.hostname}:3443${window.location.pathname}${window.location.search}`
      : 'https://localhost:3443';
  readonly caDownloadUrl = `${environment.backendUrl}/api/ssl-ca`;

  readonly screenPreviewStream = signal<MediaStream | null>(null);

  /** Video-only stream for local PiP so local microphone audio is never routed to local speakers. */
  readonly localPreviewStream = computed<MediaStream | null>(() => {
    if (typeof MediaStream === 'undefined') return null;
    const source = this.screenPreviewStream() || this.localStream();
    if (!source) return null;
    const videoTracks = source.getVideoTracks();
    return videoTracks.length > 0 ? new MediaStream(videoTracks) : null;
  });

  /** Remote video-only stream for the <video> stage element (kept muted). */
  readonly remoteVideoStream = computed<MediaStream | null>(() => {
    if (typeof MediaStream === 'undefined') return null;
    const remote = this.remoteStream();
    if (!remote) return null;
    const videoTracks = remote.getVideoTracks();
    return videoTracks.length > 0 ? new MediaStream(videoTracks) : null;
  });

  /** Remote audio-only stream played exclusively on the <audio> element (receiver only). */
  readonly remoteAudioStream = computed<MediaStream | null>(() => {
    if (typeof MediaStream === 'undefined') return null;
    const remote = this.remoteStream();
    if (!remote) return null;
    const audioTracks = remote.getAudioTracks();
    return audioTracks.length > 0 ? new MediaStream(audioTracks) : null;
  });

  readonly formattedDuration = computed<string>(() => {
    const total = this.elapsedSeconds();
    const mins = String(Math.floor(total / 60)).padStart(2, '0');
    const secs = String(total % 60).padStart(2, '0');
    return `${mins}:${secs}`;
  });

  constructor() {
    this.sub = this.chat.callSignal$.subscribe(({ event, payload }) => {
      void this.handleSignal(event, payload);
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerdown', this.handleUserGesture, { passive: true });
      window.addEventListener('keydown', this.handleUserGesture, { passive: true });
    }
  }

  ngOnDestroy(): void {
    this.sub.unsubscribe();
    if (typeof window !== 'undefined') {
      window.removeEventListener('pointerdown', this.handleUserGesture);
      window.removeEventListener('keydown', this.handleUserGesture);
    }
    this.cleanupCallState();
  }

  async startCall(targetPeer: UserProfile, type: CallType): Promise<void> {
    if (this.phase() !== 'idle') {
      this.showError('Already in a call.');
      return;
    }
    if (targetPeer.isBot) {
      this.showError('Use J.A.R.V.I.S. voice commands or text chat directly.');
      return;
    }

    this.callError.set(null);
    this.mediaNotice.set(null);
    this.callDiagnostics.set([]);
    this.callType.set(type);
    this.peer.set(targetPeer);
    this.remoteVideoEnabled.set(type === 'video');
    this.remoteAudioEnabled.set(true);
    this.phase.set('outgoing');

    this.callPrepPromise = this.prepareCallCryptoAndIce();

    const media = await this.acquireLocalMedia(type === 'video');
    if (this.phase() !== 'outgoing') {
      this.stopStream(media);
      return;
    }
    this.localStream.set(media);

    const sent = this.chat.emitCallSignal<{ ok: boolean; callId?: string; error?: string }>(
      'call:invite',
      { targetUserId: targetPeer.id, callType: type },
      (res) => {
        if (!res?.ok || !res.callId) {
          this.showError(res?.error || 'Unable to start call.');
          this.cleanupCallState();
          return;
        }
        this.callId.set(res.callId);
        void this.refreshCallE2eeState(res.callId);
        this.startRingtone('outgoing');
        this.ringTimeout = setTimeout(() => {
          if (this.phase() === 'outgoing') {
            this.endCall('missed');
          }
        }, 45000);
      }
    );

    if (!sent) {
      this.showError('Not connected to server.');
      this.cleanupCallState();
    }
  }

  async acceptIncomingCall(): Promise<void> {
    const activeId = this.callId();
    if (!activeId || this.phase() !== 'incoming') return;

    this.stopRingtone();
    this.phase.set('connecting');

    await this.prepareCallCryptoAndIce();

    const wantVideo = this.callType() === 'video';
    const media = await this.acquireLocalMedia(wantVideo);
    if (this.phase() !== 'connecting') {
      this.stopStream(media);
      return;
    }
    this.localStream.set(media);

    this.chat.emitCallSignal<{ ok: boolean; error?: string }>(
      'call:accept',
      { callId: activeId },
      (res) => {
        if (!res?.ok) {
          this.showError(res?.error || 'Call ended.');
          this.cleanupCallState();
          return;
        }
        this.syncMediaState();
      }
    );
  }

  declineIncomingCall(): void {
    this.endCall('declined');
  }

  endCall(reason = 'ended'): void {
    const activeId = this.callId();
    if (activeId) {
      this.chat.emitCallSignal('call:end', { callId: activeId, reason });
    }
    this.cleanupCallState();
  }

  toggleMic(): void {
    const stream = this.localStream();
    const next = !this.micEnabled();
    if (stream) {
      for (const track of stream.getAudioTracks()) {
        track.enabled = next;
      }
    }
    this.micEnabled.set(next);
    this.syncMediaState();
  }

  toggleCamera(): void {
    const stream = this.localStream();
    if (!stream || stream.getVideoTracks().length === 0) return;
    const next = !this.cameraEnabled();
    for (const track of stream.getVideoTracks()) {
      track.enabled = next;
    }
    this.cameraEnabled.set(next);
    this.syncMediaState();
  }

  toggleSwapScreens(): void {
    this.swappedScreens.update((v) => !v);
  }

  attachRemoteAudioElement(el: HTMLAudioElement | null): void {
    this.remoteAudioElement = el;
    if (el) {
      el.muted = false;
      void this.applyAudioOutputMode(this.audioOutputMode());
    }
  }

  async tryPlayRemoteAudio(el: HTMLAudioElement | null = this.remoteAudioElement): Promise<void> {
    if (!el || !el.srcObject) return;
    el.muted = false;
    el.volume = this.translationDucking ? 0.16 : this.audioOutputMode() === 'speaker' ? 1.0 : 0.75;
    try {
      const playRes = el.play?.();
      if (playRes && typeof playRes.then === 'function') {
        await playRes;
      }
      this.audioPlaybackBlocked.set(false);
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name || '';
      if (name === 'NotAllowedError') {
        this.audioPlaybackBlocked.set(true);
      }
    }
  }

  async resumeRemoteAudioPlayback(): Promise<void> {
    this.unlockAudioContext();
    await this.tryPlayRemoteAudio(this.remoteAudioElement);
  }

  async toggleSpeakerMode(): Promise<void> {
    const next: 'normal' | 'speaker' = this.audioOutputMode() === 'speaker' ? 'normal' : 'speaker';
    this.audioOutputMode.set(next);
    await this.applyAudioOutputMode(next);
  }

  setTranslationDucking(ducking: boolean): void {
    this.translationDucking = ducking;
    const el = this.remoteAudioElement;
    if (!el) return;
    el.volume = ducking ? 0.16 : this.audioOutputMode() === 'speaker' ? 1.0 : 0.75;
  }

  private async applyAudioOutputMode(mode: 'normal' | 'speaker'): Promise<void> {
    const el = this.remoteAudioElement;
    if (!el) return;

    // Normal mode uses clear default output; Speaker mode boosts to maximum loudspeaker gain
    el.volume = this.translationDucking ? 0.16 : mode === 'speaker' ? 1.0 : 0.75;

    const sinkCapable = el as unknown as { setSinkId?: (deviceId: string) => Promise<void> };
    if (typeof sinkCapable.setSinkId !== 'function') {
      return;
    }

    try {
      // Keep default OS playback device in Normal mode (avoid routing to silent virtual/communications devices)
      if (mode === 'normal') {
        if (this.customSinkApplied) {
          await sinkCapable.setSinkId('');
          this.customSinkApplied = false;
        }
        return;
      }

      if (!navigator.mediaDevices?.enumerateDevices) return;
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter((d) => d.kind === 'audiooutput');
      if (outputs.length <= 1) return;

      const target =
        outputs.find((d) => /speaker|loud/i.test(d.label)) ||
        outputs.find((d) => d.deviceId === 'default');
      if (target && target.deviceId !== 'default') {
        await sinkCapable.setSinkId(target.deviceId);
        this.customSinkApplied = true;
      }
    } catch {
      // Browser/OS may restrict sink switching; volume level adjustment still applies
    }
  }

  async switchCamera(): Promise<void> {
    if (this.switchingCamera() || this.callType() !== 'video') return;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;

    if (this.screenSharing()) {
      await this.stopScreenShare();
    }

    const nextMode: 'user' | 'environment' = this.facingMode() === 'user' ? 'environment' : 'user';
    this.switchingCamera.set(true);

    try {
      const devices = navigator.mediaDevices.enumerateDevices
        ? await navigator.mediaDevices.enumerateDevices()
        : [];
      const videoInputs = devices.filter((d) => d.kind === 'videoinput');

      const existing = this.localStream();
      const oldVideoTrack = existing?.getVideoTracks()[0] ?? null;
      const oldDeviceId = oldVideoTrack?.getSettings?.().deviceId || this.currentVideoDeviceId;

      // Stop previous video track first so mobile hardware releases the active camera
      if (oldVideoTrack) {
        oldVideoTrack.stop();
      }

      let newStream: MediaStream | null = null;
      try {
        newStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { exact: nextMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
      } catch {
        if (videoInputs.length > 1) {
          const currentIdx = videoInputs.findIndex((d) => d.deviceId === oldDeviceId);
          const nextDevice = videoInputs[(currentIdx + 1) % videoInputs.length];
          try {
            newStream = await navigator.mediaDevices.getUserMedia({
              video: { deviceId: { exact: nextDevice.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
              audio: false,
            });
          } catch {
            newStream = null;
          }
        }
        if (!newStream) {
          newStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: nextMode, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          });
        }
      }

      const newVideoTrack = newStream.getVideoTracks()[0];
      if (!newVideoTrack) return;
      this.currentVideoDeviceId = newVideoTrack.getSettings?.().deviceId || null;

      const audioTracks = existing ? existing.getAudioTracks() : [];
      const updatedStream = new MediaStream([...audioTracks, newVideoTrack]);
      this.localStream.set(updatedStream);
      this.facingMode.set(nextMode);
      this.cameraEnabled.set(true);

      const videoTransceiver = this.pc
        ?.getTransceivers()
        .find((t) => t.sender.track?.kind === 'video' || t.receiver.track?.kind === 'video');
      if (videoTransceiver) {
        if (videoTransceiver.direction === 'recvonly') {
          videoTransceiver.direction = 'sendrecv';
          await videoTransceiver.sender.replaceTrack(newVideoTrack);
          if (this.callId()) {
            const activeCallId = this.callId()!;
            const offer = await this.pc!.createOffer();
            await this.pc!.setLocalDescription(offer);
            await this.emitEncryptedOrPlainCallSignal('call:offer', activeCallId, { sdp: offer });
          }
        } else {
          await videoTransceiver.sender.replaceTrack(newVideoTrack);
        }
      }
      this.syncMediaState();
    } catch {
      this.mediaNotice.set('Could not switch to back/other camera on this device.');
    } finally {
      this.switchingCamera.set(false);
    }
  }

  async toggleScreenShare(): Promise<void> {
    if (this.screenSharing()) {
      await this.stopScreenShare();
      return;
    }
    if (!this.pc) return;
    if (!this.isSecureContext) {
      this.mediaNotice.set('Screen sharing requires HTTPS or localhost.');
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.mediaNotice.set(
        'Mobile browsers block full-screen capture here (supported on desktop browsers or Android 14+ Chrome). Tap Switch Camera to show your back camera instead.'
      );
      return;
    }

    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const screenTrack = display.getVideoTracks()[0];
      if (!screenTrack) {
        this.stopStream(display);
        this.mediaNotice.set('No screen video track was returned by your device.');
        return;
      }

      this.screenStream = display;
      this.screenPreviewStream.set(display);
      const videoTransceiver = this.pc
        .getTransceivers()
        .find((t) => t.sender.track?.kind === 'video' || t.receiver.track?.kind === 'video');
      if (videoTransceiver) {
        const needsRenegotiation =
          videoTransceiver.direction === 'recvonly' || videoTransceiver.direction === 'inactive';
        if (needsRenegotiation) {
          videoTransceiver.direction = 'sendrecv';
        }
        await videoTransceiver.sender.replaceTrack(screenTrack);
        if (needsRenegotiation && this.callId()) {
          const activeCallId = this.callId()!;
          const offer = await this.pc.createOffer();
          await this.pc.setLocalDescription(offer);
          await this.emitEncryptedOrPlainCallSignal('call:offer', activeCallId, { sdp: offer });
        }
      } else {
        const addedTransceiver = this.pc.addTransceiver(screenTrack, {
          direction: 'sendrecv',
          streams: [display],
        });
        if (this.callId()) {
          this.wrapSenderE2ee(addedTransceiver.sender, this.callId()!, this.sendDirTag, 'video');
        }
        if (this.callId()) {
          const activeCallId = this.callId()!;
          const offer = await this.pc.createOffer();
          await this.pc.setLocalDescription(offer);
          await this.emitEncryptedOrPlainCallSignal('call:offer', activeCallId, { sdp: offer });
        }
      }

      this.screenSharing.set(true);
      this.cameraEnabled.set(true);
      this.syncMediaState();

      screenTrack.onended = () => {
        void this.stopScreenShare();
      };
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name || '';
      if (name === 'NotSupportedError' || name === 'NotReadableError' || name === 'TypeError') {
        this.mediaNotice.set(
          'This mobile browser denied screen capture access. Try Chrome on Android 14+ or use Switch Camera.'
        );
      } else if (name === 'NotAllowedError') {
        this.mediaNotice.set('Screen sharing permission was cancelled or denied.');
      }
    }
  }

  private async stopScreenShare(): Promise<void> {
    if (!this.screenSharing()) return;
    this.stopStream(this.screenStream);
    this.screenStream = null;
    this.screenPreviewStream.set(null);
    this.screenSharing.set(false);

    const camTrack = this.localStream()?.getVideoTracks()[0] ?? null;
    const videoSender = this.pc?.getSenders().find((s) => s.track?.kind === 'video');
    if (videoSender) {
      await videoSender.replaceTrack(camTrack);
    }
    this.cameraEnabled.set(Boolean(camTrack?.enabled));
    this.syncMediaState();
  }

  private async handleSignal(event: string, payload: unknown): Promise<void> {
    if (event === 'local:logout') {
      this.endCall('ended');
      return;
    }

    const data = payload as Record<string, unknown>;

    if (event === 'local:notification-call-action') {
      const actionCallId = String(data['callId'] || '');
      const action = (data['action'] as 'accept' | 'decline' | 'open') || 'open';
      const peerId = (data['peerId'] as string | null) || null;
      if (this.phase() === 'incoming' && (!actionCallId || this.callId() === actionCallId)) {
        if (action === 'accept') {
          void this.acceptIncomingCall();
        } else if (action === 'decline') {
          this.declineIncomingCall();
        } else if (peerId) {
          void this.chat.selectPeer(peerId);
        }
        return;
      }
      if (actionCallId) {
        this.chat.pendingCallAction.set({ callId: actionCallId, action, peerId });
      }
      if (peerId && action !== 'decline') {
        void this.chat.selectPeer(peerId);
      }
      return;
    }

    if (event === 'call:incoming') {
      const incomingId = String(data['callId'] || '');
      const fromUser = data['fromUser'] as UserProfile | undefined;
      const type = (data['callType'] === 'audio' ? 'audio' : 'video') as CallType;

      if (this.phase() !== 'idle') {
        this.chat.emitCallSignal('call:end', { callId: incomingId, reason: 'busy' });
        return;
      }

      this.callError.set(null);
      this.mediaNotice.set(null);
      this.callId.set(incomingId);
      this.callType.set(type);
      this.peer.set(fromUser || null);
      this.remoteVideoEnabled.set(type === 'video');
      this.remoteAudioEnabled.set(true);
      this.phase.set('incoming');
      void this.refreshCallE2eeState(incomingId);

      const pending = this.chat.pendingCallAction();
      if (pending && pending.callId === incomingId) {
        this.chat.pendingCallAction.set(null);
        if (pending.action === 'accept') {
          void this.acceptIncomingCall();
          return;
        }
        if (pending.action === 'decline') {
          this.declineIncomingCall();
          return;
        }
      }

      this.startRingtone('incoming');
      return;
    }

    if (event === 'call:sync-close') {
      if (data['byClientInstanceId'] && data['byClientInstanceId'] === this.chat.clientInstanceId) {
        return;
      }
      if (this.phase() === 'incoming' && this.callId() === String(data['callId'] || '')) {
        this.cleanupCallState();
      }
      return;
    }

    if (event === 'call:accepted') {
      const activeId = this.callId();
      if (!activeId || activeId !== String(data['callId'] || '') || this.phase() !== 'outgoing') return;
      this.stopRingtone();
      if (this.ringTimeout) {
        clearTimeout(this.ringTimeout);
        this.ringTimeout = null;
      }
      this.phase.set('connecting');
      if (this.callPrepPromise) {
        await this.callPrepPromise.catch(() => undefined);
      }
      const canFrameE2ee = supportsEncodedFrameE2ee() && this.e2ee.unlocked();
      this.setFrameE2eeMode(activeId, canFrameE2ee ? 'pending' : 'bypass');
      if (!this.localCallEpk && this.e2ee.supported()) {
        this.localCallEpk = await generateCallEphemeralKeyPair();
      }
      const pc = this.createPeerConnection(activeId, true);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await this.emitEncryptedOrPlainCallSignal('call:offer', activeId, {
        sdp: offer,
        callEpk: this.localCallEpk?.pubJwk || null,
        supportsFrameE2ee: this.senderTransformsOk && canFrameE2ee,
      });
      this.syncMediaState();
      return;
    }

    if (event === 'call:offer') {
      const activeId = this.callId();
      if (!activeId || activeId !== String(data['callId'] || '')) return;
      const unwrapped = await this.unwrapCallSignalPayload<{
        sdp?: RTCSessionDescriptionInit;
        callEpk?: JsonWebKey | null;
        supportsFrameE2ee?: boolean;
      }>(data, activeId);
      if (!unwrapped?.sdp) {
        this.pushDiag('Rejected unverified or tampered call offer.');
        this.showError('Rejected unverified call signal.');
        return;
      }

      if (!this.localCallEpk && this.e2ee.supported()) {
        this.localCallEpk = await generateCallEphemeralKeyPair();
      }
      const canFrameE2ee =
        Boolean(unwrapped.supportsFrameE2ee) && supportsEncodedFrameE2ee() && this.e2ee.unlocked();
      let derivedFrameKey: CryptoKey | null = null;
      let derivedFrameKeyRaw: Uint8Array | null = null;
      if (unwrapped.callEpk && this.localCallEpk) {
        const sessionKeys = await deriveCallSessionKeys(
          this.localCallEpk.privJwk,
          unwrapped.callEpk,
          activeId
        );
        derivedFrameKey = sessionKeys.frameKey;
        derivedFrameKeyRaw = sessionKeys.frameKeyRaw;
        this.callSecurityCode.set(sessionKeys.sasCode);
        this.isCallEncrypted.set(true);
      }
      const frameActive = Boolean(canFrameE2ee && derivedFrameKey && derivedFrameKeyRaw);
      this.setFrameE2eeMode(
        activeId,
        frameActive ? 'encrypted' : 'bypass',
        derivedFrameKey,
        derivedFrameKeyRaw
      );

      const pc = this.pc ?? this.createPeerConnection(activeId, false);
      const effectiveFrameE2ee = frameActive && this.senderTransformsOk;
      if (frameActive && !this.senderTransformsOk) {
        this.setFrameE2eeMode(activeId, 'bypass');
      }
      this.pushDiag(
        effectiveFrameE2ee
          ? `Media protection: AES-256-GCM Frame E2EE (${this.callTransformMode}) + DTLS-SRTP active.`
          : 'Media protection: DTLS-SRTP + E2EE signaling active.'
      );

      await pc.setRemoteDescription(new RTCSessionDescription(unwrapped.sdp));
      await this.drainIceCandidates();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await this.emitEncryptedOrPlainCallSignal('call:answer', activeId, {
        sdp: answer,
        callEpk: this.localCallEpk?.pubJwk || null,
        supportsFrameE2ee: effectiveFrameE2ee,
      });
      this.markCallActive();
      return;
    }

    if (event === 'call:answer') {
      const activeId = this.callId();
      if (!activeId || activeId !== String(data['callId'] || '') || !this.pc) return;
      const unwrapped = await this.unwrapCallSignalPayload<{
        sdp?: RTCSessionDescriptionInit;
        callEpk?: JsonWebKey | null;
        supportsFrameE2ee?: boolean;
      }>(data, activeId);
      if (!unwrapped?.sdp) {
        this.pushDiag('Rejected unverified or tampered call answer.');
        this.showError('Rejected unverified call answer.');
        return;
      }

      if (unwrapped.callEpk && this.localCallEpk) {
        const sessionKeys = await deriveCallSessionKeys(
          this.localCallEpk.privJwk,
          unwrapped.callEpk,
          activeId
        );
        this.callSecurityCode.set(sessionKeys.sasCode);
        this.isCallEncrypted.set(true);
        const frameActive =
          Boolean(unwrapped.supportsFrameE2ee) && this.senderTransformsOk && this.e2ee.unlocked();
        if (frameActive) {
          this.setFrameE2eeMode(activeId, 'encrypted', sessionKeys.frameKey, sessionKeys.frameKeyRaw);
          this.pushDiag(
            `Media protection: AES-256-GCM Frame E2EE (${this.callTransformMode}) + DTLS-SRTP active.`
          );
        } else {
          this.setFrameE2eeMode(activeId, 'bypass');
          this.pushDiag('Media protection: DTLS-SRTP + E2EE signaling active.');
        }
      } else {
        this.setFrameE2eeMode(activeId, 'bypass');
      }

      await this.pc.setRemoteDescription(new RTCSessionDescription(unwrapped.sdp));
      await this.drainIceCandidates();
      this.markCallActive();
      return;
    }

    if (event === 'call:ice-candidate') {
      const activeId = this.callId();
      if (!activeId || activeId !== String(data['callId'] || '')) return;
      const unwrapped = await this.unwrapCallSignalPayload<{ candidate?: RTCIceCandidateInit }>(
        data,
        activeId
      );
      const candidate = unwrapped?.candidate;
      if (!candidate) return;
      if (this.pc && this.pc.remoteDescription) {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => undefined);
      } else {
        this.pendingCandidates.push(candidate);
      }
      return;
    }

    if (event === 'call:media-state') {
      if (this.callId() !== String(data['callId'] || '')) return;
      this.remoteVideoEnabled.set(Boolean(data['videoEnabled']));
      this.remoteAudioEnabled.set(Boolean(data['audioEnabled']));
      return;
    }

    if (event === 'call:ended') {
      if (this.callId() !== String(data['callId'] || '')) return;
      const reason = String(data['reason'] || 'ended');
      if (reason === 'declined') {
        this.showError(`${this.peer()?.displayName || 'User'} declined the call.`);
      } else if (reason === 'busy') {
        this.showError(`${this.peer()?.displayName || 'User'} is busy.`);
      }
      this.cleanupCallState();
    }
  }

  private setFrameE2eeMode(
    callId: string,
    mode: 'pending' | 'encrypted' | 'bypass',
    frameKey: CryptoKey | null = null,
    frameKeyRaw: Uint8Array | null = null
  ): void {
    this.frameCipherBox.mode = mode;
    this.frameCipherBox.frameKey = frameKey;
    this.isFrameE2eeActive.set(mode === 'encrypted');
    configureMediaWorkerCall(callId, mode, frameKeyRaw);
  }

  private wrapSenderE2ee(
    sender: RTCRtpSender,
    callId: string,
    directionTag: number,
    kind: 'audio' | 'video'
  ): boolean {
    if (this.callTransformMode === 'script') {
      return attachSenderScriptTransform(sender, callId, directionTag, kind);
    }
    if (this.callTransformMode === 'legacy') {
      return attachSenderFrameEncryption(sender, this.frameCipherBox, directionTag, kind);
    }
    return false;
  }

  private wrapReceiverE2ee(
    receiver: RTCRtpReceiver,
    callId: string,
    expectedDirectionTag: number,
    kind: 'audio' | 'video'
  ): boolean {
    if (this.callTransformMode === 'script') {
      return attachReceiverScriptTransform(receiver, callId, expectedDirectionTag, kind);
    }
    if (this.callTransformMode === 'legacy') {
      return attachReceiverFrameDecryption(receiver, this.frameCipherBox, expectedDirectionTag, kind);
    }
    return false;
  }

  private createPeerConnection(callId: string, isOfferer: boolean): RTCPeerConnection {
    if (this.pc) {
      this.pc.close();
    }

    const useRelayOnly = this.protectCallIp() && this.hasTurnRelay();
    const canE2ee = this.e2ee.unlocked() && this.frameCipherBox.mode !== 'bypass';
    const wantScript = canE2ee && supportsScriptTransformE2ee();
    const wantLegacy = !wantScript && canE2ee && supportsLegacyEncodedStreamsE2ee();
    this.callTransformMode = wantScript ? 'script' : wantLegacy ? 'legacy' : 'none';

    const config: RTCConfiguration & { encodedInsertableStreams?: boolean } = {
      iceServers: this.activeIceServers,
    };
    if (useRelayOnly) {
      config.iceTransportPolicy = 'relay';
    }
    if (wantLegacy) {
      config.encodedInsertableStreams = true;
    }

    const pc = new RTCPeerConnection(config);
    const remote = new MediaStream();
    this.remoteStream.set(remote);
    const sendDirTag = isOfferer ? 1 : 2;
    this.sendDirTag = sendDirTag;
    const recvDirTag = isOfferer ? 2 : 1;

    const local = this.localStream();
    let wrappedAll = this.callTransformMode !== 'none';
    if (local) {
      for (const track of local.getTracks()) {
        track.enabled = true;
        const sender = pc.addTrack(track, local);
        if (this.callTransformMode !== 'none') {
          const ok = this.wrapSenderE2ee(
            sender,
            callId,
            sendDirTag,
            track.kind === 'audio' ? 'audio' : 'video'
          );
          if (!ok) wrappedAll = false;
        }
      }
    }

    if (isOfferer) {
      const hasAudio = Boolean(local?.getAudioTracks().length);
      const hasVideo = Boolean(local?.getVideoTracks().length);
      if (!hasAudio) {
        const tr = pc.addTransceiver('audio', { direction: 'recvonly' });
        if (this.callTransformMode !== 'none') {
          if (!this.wrapSenderE2ee(tr.sender, callId, sendDirTag, 'audio')) {
            wrappedAll = false;
          }
        }
      }
      if (this.callType() === 'video' && !hasVideo) {
        const tr = pc.addTransceiver('video', { direction: 'recvonly' });
        if (this.callTransformMode !== 'none') {
          if (!this.wrapSenderE2ee(tr.sender, callId, sendDirTag, 'video')) {
            wrappedAll = false;
          }
        }
      }
    }

    this.senderTransformsOk = wrappedAll;
    if (this.callTransformMode !== 'none' && !wrappedAll) {
      this.pushDiag(
        `Sender frame transform (${this.callTransformMode}) failed to attach — using standard DTLS-SRTP.`
      );
      this.setFrameE2eeMode(callId, 'bypass');
    }

    pc.ontrack = (ev) => {
      const trackKind = ev.track?.kind === 'audio' ? 'audio' : 'video';
      // Attach receiver transform synchronously before media frames start decoding
      if (
        this.callTransformMode !== 'none' &&
        this.frameCipherBox.mode !== 'bypass' &&
        ev.receiver &&
        !this.wrappedReceivers.has(ev.receiver)
      ) {
        this.wrappedReceivers.add(ev.receiver);
        const recOk = this.wrapReceiverE2ee(ev.receiver, callId, recvDirTag, trackKind);
        if (!recOk) {
          this.pushDiag(`Receiver frame transform (${trackKind}) unsupported — switching to DTLS-SRTP.`);
          this.setFrameE2eeMode(callId, 'bypass');
        }
      }

      const localIds = new Set(
        [
          ...(this.localStream()?.getTracks() ?? []),
          ...(this.screenStream?.getTracks() ?? []),
        ].map((t) => t.id)
      );
      const tracks = ev.streams?.[0]?.getTracks() ?? [ev.track];
      for (const t of tracks) {
        if (localIds.has(t.id)) continue;
        if (t.kind === 'audio') {
          this.pushDiag(`Remote audio track received (${t.readyState}, enabled=${t.enabled}).`);
        }
        if (!remote.getTracks().some((existing) => existing.id === t.id)) {
          remote.addTrack(t);
        }
      }
      this.remoteStream.set(new MediaStream(remote.getTracks()));
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        void this.emitEncryptedOrPlainCallSignal('call:ice-candidate', callId, {
          candidate: ev.candidate.toJSON(),
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      this.pushDiag(`ICE state: ${pc.iceConnectionState}`);
    };

    pc.onconnectionstatechange = () => {
      this.pushDiag(`Peer connection: ${pc.connectionState}`);
      if (pc.connectionState === 'connected') {
        this.markCallActive();
        void this.inspectSelectedCandidatePair(pc);
      } else if (pc.connectionState === 'failed') {
        this.showError('WebRTC media connection failed. Check firewall or TURN settings.');
        this.endCall('ended');
      }
    };

    this.pc = pc;
    return pc;
  }

  private async drainIceCandidates(): Promise<void> {
    if (!this.pc) return;
    const queued = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const candidate of queued) {
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => undefined);
    }
  }

  private markCallActive(): void {
    if (this.phase() === 'active') return;
    this.phase.set('active');
    this.elapsedSeconds.set(0);
    if (!this.durationInterval) {
      this.durationInterval = setInterval(() => {
        this.elapsedSeconds.update((s) => s + 1);
      }, 1000);
    }
  }

  private syncMediaState(): void {
    const activeId = this.callId();
    if (!activeId) return;
    this.chat.emitCallSignal('call:media-state', {
      callId: activeId,
      videoEnabled: this.cameraEnabled() || this.screenSharing(),
      audioEnabled: this.micEnabled(),
    });
  }

  private async acquireLocalMedia(wantVideo: boolean): Promise<MediaStream | null> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      this.mediaNotice.set(
        this.isHttpOrigin
          ? `Browser blocked camera/mic on plain HTTP. Switch to HTTPS (${this.httpsSwitchUrl}) for audio & video.`
          : 'Camera/mic unavailable in this browser context. Check site permissions and reload.'
      );
      this.micEnabled.set(false);
      this.cameraEnabled.set(false);
      return null;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: wantVideo ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
        audio: AUDIO_CONSTRAINTS,
      });
      this.micEnabled.set(stream.getAudioTracks().length > 0);
      this.cameraEnabled.set(wantVideo && stream.getVideoTracks().length > 0);
      return stream;
    } catch (err: unknown) {
      const errName = (err as { name?: string })?.name || '';
      if (wantVideo) {
        try {
          const audioOnly = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: AUDIO_CONSTRAINTS,
          });
          this.mediaNotice.set('Camera unavailable or busy — continuing with audio only.');
          this.micEnabled.set(true);
          this.cameraEnabled.set(false);
          return audioOnly;
        } catch {
          try {
            const videoOnly = await navigator.mediaDevices.getUserMedia({
              video: { width: { ideal: 1280 }, height: { ideal: 720 } },
              audio: false,
            });
            this.mediaNotice.set('Microphone unavailable — continuing with video only.');
            this.micEnabled.set(false);
            this.cameraEnabled.set(true);
            return videoOnly;
          } catch {
            // Fall through to receive-only
          }
        }
      }
      if (errName === 'NotAllowedError' || errName === 'SecurityError') {
        this.mediaNotice.set(
          this.isLocalLanOrigin
            ? 'Browser blocked camera/mic — allow site permissions and install the Local CA cert so HTTPS shows Secure.'
            : 'Browser blocked camera/mic — allow Camera & Microphone permissions in browser site settings.'
        );
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        this.mediaNotice.set(
          'No physical microphone or camera detected on this device — joined in receive-only mode.'
        );
      } else {
        this.mediaNotice.set('No camera or microphone accessible — joined in receive-only mode.');
      }
      this.micEnabled.set(false);
      this.cameraEnabled.set(false);
      return null;
    }
  }

  private getOrCreateAudioContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.audioCtx) {
      this.audioCtx = new AudioCtx();
    }
    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume().catch(() => undefined);
    }
    return this.audioCtx;
  }

  private unlockAudioContext(): void {
    try {
      const ctx = this.getOrCreateAudioContext();
      if (ctx && ctx.state === 'running' && typeof window !== 'undefined') {
        window.removeEventListener('pointerdown', this.handleUserGesture);
        window.removeEventListener('keydown', this.handleUserGesture);
      }
    } catch {
      // Ignore AudioContext restriction prior to gesture
    }
  }

  private scheduleRingBurst(
    ctx: AudioContext,
    freqA: number,
    freqB: number,
    startOffset: number,
    peakGain: number
  ): void {
    const start = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freqA, start);
    osc.frequency.setValueAtTime(freqB, start + 0.14);
    gain.gain.setValueAtTime(0.001, start);
    gain.gain.exponentialRampToValueAtTime(peakGain, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.34);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + 0.36);
  }

  private startRingtone(mode: 'incoming' | 'outgoing'): void {
    this.stopRingtone();
    const playBeep = () => {
      try {
        if (mode === 'incoming' && typeof navigator !== 'undefined' && navigator.vibrate) {
          navigator.vibrate([450, 200, 450]);
        }
        const ctx = this.getOrCreateAudioContext();
        if (!ctx) return;
        if (mode === 'incoming') {
          this.scheduleRingBurst(ctx, 587, 784, 0, 0.14);
          this.scheduleRingBurst(ctx, 587, 784, 0.44, 0.14);
        } else {
          this.scheduleRingBurst(ctx, 440, 440, 0, 0.06);
        }
      } catch {
        // Ignore audio blocked errors
      }
    };

    playBeep();
    this.ringtoneInterval = setInterval(playBeep, 2200);
  }

  private stopRingtone(): void {
    if (this.ringtoneInterval) {
      clearInterval(this.ringtoneInterval);
      this.ringtoneInterval = null;
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        navigator.vibrate(0);
      }
    } catch {
      // Ignore vibration cleanup errors
    }
  }

  private stopStream(stream: MediaStream | null): void {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      track.stop();
    }
  }

  private showError(msg: string): void {
    this.callError.set(msg);
    if (this.errorTimeout) clearTimeout(this.errorTimeout);
    this.errorTimeout = setTimeout(() => {
      this.callError.set(null);
    }, 4500);
  }

  private cleanupCallState(): void {
    this.stopRingtone();
    if (this.ringTimeout) {
      clearTimeout(this.ringTimeout);
      this.ringTimeout = null;
    }
    if (this.durationInterval) {
      clearInterval(this.durationInterval);
      this.durationInterval = null;
    }
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    this.pendingCandidates = [];
    this.stopStream(this.screenStream);
    this.screenStream = null;
    this.screenPreviewStream.set(null);
    this.stopStream(this.localStream());
    this.stopStream(this.remoteStream());

    const activeId = this.callId();
    clearMediaWorkerCall(activeId);

    this.phase.set('idle');
    this.callId.set(null);
    this.peer.set(null);
    this.localStream.set(null);
    this.remoteStream.set(null);
    this.screenSharing.set(false);
    this.audioOutputMode.set('normal');
    this.audioPlaybackBlocked.set(false);
    this.facingMode.set('user');
    this.switchingCamera.set(false);
    this.swappedScreens.set(false);
    this.currentVideoDeviceId = null;
    this.remoteAudioElement = null;
    this.translationDucking = false;
    this.customSinkApplied = false;
    this.callPrepPromise = null;
    this.callTransformMode = 'none';
    this.senderTransformsOk = false;
    this.micEnabled.set(true);
    this.cameraEnabled.set(true);
    this.elapsedSeconds.set(0);
    this.mediaNotice.set(null);
    this.callSecurityCode.set(null);
    this.isCallEncrypted.set(false);
    this.isFrameE2eeActive.set(false);
    this.localCallEpk = null;
    this.frameCipherBox = { mode: 'bypass', frameKey: null };
    this.wrappedReceivers = new WeakSet<RTCRtpReceiver>();
  }

  setProtectCallIp(enabled: boolean): void {
    this.protectCallIp.set(enabled);
    try {
      localStorage.setItem(PROTECT_CALL_IP_KEY, enabled ? '1' : '0');
    } catch {
      // Ignore storage error
    }
  }

  private loadProtectCallIp(): boolean {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem(PROTECT_CALL_IP_KEY) === '1';
    } catch {
      return false;
    }
  }

  private pushDiag(entry: string): void {
    const stamp = new Date().toLocaleTimeString('en-US', { hour12: false });
    this.callDiagnostics.update((list) => [...list.slice(-14), `[${stamp}] ${entry}`]);
  }

  private async prepareCallCryptoAndIce(): Promise<void> {
    if (this.e2ee.supported() && !this.localCallEpk) {
      try {
        this.localCallEpk = await generateCallEphemeralKeyPair();
      } catch {
        this.localCallEpk = null;
      }
    }
    const token = this.chat.sessionToken();
    if (!token) {
      this.activeIceServers = RTC_CONFIG.iceServers || [];
      this.hasTurnRelay.set(false);
      return;
    }
    try {
      const res = await firstValueFrom(
        this.http.get<{ ok: boolean; iceServers?: RTCIceServer[]; hasTurnRelay?: boolean }>(
          `${environment.backendUrl}/api/call/ice-config`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
      );
      if (res?.ok && Array.isArray(res.iceServers) && res.iceServers.length > 0) {
        this.activeIceServers = res.iceServers;
        this.hasTurnRelay.set(Boolean(res.hasTurnRelay));
        this.pushDiag(
          res.hasTurnRelay
            ? this.protectCallIp()
              ? 'ICE config: TURN relay enforced (caller IP hidden).'
              : 'ICE config: STUN + TURN relay available.'
            : 'ICE config: Public STUN only (configure TURN env on backend to hide peer IP).'
        );
      }
    } catch {
      this.activeIceServers = RTC_CONFIG.iceServers || [];
      this.hasTurnRelay.set(false);
    }
  }

  private async inspectSelectedCandidatePair(pc: RTCPeerConnection): Promise<void> {
    if (typeof pc.getStats !== 'function') return;
    try {
      const stats = await pc.getStats();
      let selectedLocalId: string | null = null;
      let audioOutPackets = 0;
      let audioInPackets = 0;
      stats.forEach((report) => {
        const rec = report as {
          type?: string;
          kind?: string;
          mediaType?: string;
          state?: string;
          selected?: boolean;
          localCandidateId?: string;
          packetsSent?: number;
          packetsReceived?: number;
        };
        if (rec.type === 'candidate-pair' && (rec.selected || rec.state === 'succeeded')) {
          selectedLocalId = rec.localCandidateId || null;
        }
        if (rec.type === 'outbound-rtp' && (rec.kind === 'audio' || rec.mediaType === 'audio')) {
          audioOutPackets = Math.max(audioOutPackets, Number(rec.packetsSent || 0));
        }
        if (rec.type === 'inbound-rtp' && (rec.kind === 'audio' || rec.mediaType === 'audio')) {
          audioInPackets = Math.max(audioInPackets, Number(rec.packetsReceived || 0));
        }
      });
      if (selectedLocalId) {
        const localCand = stats.get(selectedLocalId) as { candidateType?: string } | undefined;
        if (localCand?.candidateType) {
          this.pushDiag(
            `Route: ${localCand.candidateType} | audio tx/rx packets: ${audioOutPackets}/${audioInPackets}`
          );
        }
      }
    } catch {
      // Non-fatal stats diagnostic
    }
  }

  private resolvePeerPublicKey(): E2eePublicKeyBundle | null {
    const p = this.peer();
    if (!p) return null;
    if (p.e2eePublicKey) return p.e2eePublicKey;
    return this.chat.contacts().find((c) => c.id === p.id)?.e2eePublicKey || null;
  }

  private async refreshCallE2eeState(activeCallId: string): Promise<void> {
    const peerPub = this.resolvePeerPublicKey();
    if (!this.e2ee.unlocked() || !peerPub) {
      this.isCallEncrypted.set(false);
      this.callSecurityCode.set(null);
      return;
    }
    const sas = await this.e2ee.getCallSecurityCode(peerPub, activeCallId);
    if (this.callId() === activeCallId) {
      this.isCallEncrypted.set(true);
      this.callSecurityCode.set(sas);
    }
  }

  async sendCustomCallSignal(
    event: 'call:translate-pref' | 'call:caption',
    callId: string,
    body: Record<string, unknown>,
    extraTop: Record<string, unknown> = {}
  ): Promise<void> {
    const me = this.chat.currentUser();
    const peer = this.peer();
    const peerPub = this.resolvePeerPublicKey();
    if (me && peer && peerPub && this.e2ee.unlocked()) {
      try {
        const encryptedSignal = await this.e2ee.encryptCallSignal(
          me.id,
          peer.id,
          peerPub,
          callId,
          body
        );
        this.chat.emitCallSignal(event, { callId, ...extraTop, encryptedSignal });
        return;
      } catch {
        // Fallback if WebCrypto unavailable
      }
    }
    this.chat.emitCallSignal(event, { callId, ...extraTop, ...body });
  }

  async unwrapCustomCallSignal<T>(
    data: Record<string, unknown>,
    callId: string
  ): Promise<T | null> {
    return this.unwrapCallSignalPayload<T>(data, callId);
  }

  private async emitEncryptedOrPlainCallSignal(
    event: 'call:offer' | 'call:answer' | 'call:ice-candidate',
    callId: string,
    body: Record<string, unknown>
  ): Promise<void> {
    const me = this.chat.currentUser();
    const peer = this.peer();
    const peerPub = this.resolvePeerPublicKey();
    if (me && peer && peerPub && this.e2ee.unlocked()) {
      try {
        const encryptedSignal = await this.e2ee.encryptCallSignal(
          me.id,
          peer.id,
          peerPub,
          callId,
          body
        );
        this.chat.emitCallSignal(event, { callId, encryptedSignal });
        return;
      } catch {
        // Fallback if WebCrypto unavailable
      }
    }
    this.chat.emitCallSignal(event, { callId, ...body });
  }

  private async unwrapCallSignalPayload<T>(
    data: Record<string, unknown>,
    callId: string
  ): Promise<T | null> {
    const encryptedSignal = data['encryptedSignal'] as E2eeEnvelope | undefined;
    if (!encryptedSignal) {
      return data as T;
    }
    const me = this.chat.currentUser();
    const peerPub = this.resolvePeerPublicKey();
    if (!me || !this.e2ee.unlocked()) {
      return null;
    }
    const decrypted = await this.e2ee.decryptCallSignal<T>(encryptedSignal, me.id, peerPub, callId);
    return decrypted ? decrypted.data : null;
  }
}
