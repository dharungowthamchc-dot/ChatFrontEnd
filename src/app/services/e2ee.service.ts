import { Injectable, signal } from '@angular/core';
import { ChatMessage, MessageAttachment, MessageReplyRef, UserProfile } from '../models/chat.models';
import {
  DecryptedMessagePayload,
  E2eeEncryptedBackup,
  E2eeEnvelope,
  E2eePrivateKeyBundle,
  E2eePublicKeyBundle,
  decryptE2eeEnvelope,
  decryptKeyBackup,
  deriveCallSecurityCode,
  deriveSafetyNumber,
  encryptE2eeEnvelope,
  encryptKeyBackup,
  formatFingerprintBlocks,
  generateIdentityKeyBundle,
} from '../utils/e2ee-crypto';

const KEY_STORAGE_PREFIX = 'whatschat_e2ee_keys_v2:';
const VERIFIED_PEERS_PREFIX = 'whatschat_e2ee_verified_v2:';

interface StoredLocalIdentity {
  publicKey: E2eePublicKeyBundle;
  privateKeys: E2eePrivateKeyBundle;
  previousPrivateKeys?: Record<string, E2eePrivateKeyBundle>;
}

@Injectable({
  providedIn: 'root',
})
export class E2eeService {
  readonly supported = signal<boolean>(
    typeof globalThis !== 'undefined' && Boolean(globalThis.crypto?.subtle)
  );
  readonly unlocked = signal<boolean>(false);
  readonly needsBackupUnlock = signal<boolean>(false);
  readonly publicFingerprint = signal<string | null>(null);
  readonly safetyNumbers = signal<Record<string, string>>({});
  readonly verifiedPeers = signal<Record<string, string>>({});

  private activeUserId: string | null = null;
  private activePublicKey: E2eePublicKeyBundle | null = null;
  private activePrivateKeys: E2eePrivateKeyBundle | null = null;
  private previousKeysByFp: Record<string, E2eePrivateKeyBundle> = {};
  private pendingBackup: E2eeEncryptedBackup | null = null;

  getFormattedFingerprint(): string | null {
    const fp = this.publicFingerprint();
    return fp ? formatFingerprintBlocks(fp) : null;
  }

  getActivePublicKey(): E2eePublicKeyBundle | null {
    return this.activePublicKey;
  }

  resetSession(): void {
    this.activeUserId = null;
    this.activePublicKey = null;
    this.activePrivateKeys = null;
    this.previousKeysByFp = {};
    this.pendingBackup = null;
    this.unlocked.set(false);
    this.needsBackupUnlock.set(false);
    this.publicFingerprint.set(null);
    this.safetyNumbers.set({});
    this.verifiedPeers.set({});
  }

  async ensureInitializedForUser(options: {
    user: UserProfile;
    password?: string;
    backup?: E2eeEncryptedBackup | null;
    publishKeys: (pub: E2eePublicKeyBundle, backup: E2eeEncryptedBackup | null) => Promise<void>;
  }): Promise<boolean> {
    if (!this.supported()) return false;
    const { user, password, backup, publishKeys } = options;

    this.activeUserId = user.id;
    this.verifiedPeers.set(this.loadVerifiedPeers(user.id));

    const stored = this.loadStoredIdentity(user.id);
    if (
      stored &&
      (!user.e2eePublicKey || stored.publicKey.fingerprint === user.e2eePublicKey.fingerprint)
    ) {
      this.setLoadedIdentity(stored);
      if (!user.e2eePublicKey || (!user.hasE2eeBackup && password)) {
        const nextBackup = password ? await encryptKeyBackup(stored.privateKeys, password) : null;
        await publishKeys(stored.publicKey, nextBackup);
      }
      return true;
    }

    const serverBackup = backup || null;
    if (serverBackup && user.e2eePublicKey) {
      this.pendingBackup = serverBackup;
      this.activePublicKey = user.e2eePublicKey;
      this.publicFingerprint.set(user.e2eePublicKey.fingerprint);
      if (password) {
        try {
          const priv = await decryptKeyBackup(serverBackup, password);
          const merged: StoredLocalIdentity = {
            publicKey: user.e2eePublicKey,
            privateKeys: priv,
            previousPrivateKeys: stored?.previousPrivateKeys || {},
          };
          if (stored?.privateKeys && stored.privateKeys.fingerprint !== priv.fingerprint) {
            merged.previousPrivateKeys![stored.privateKeys.fingerprint] = stored.privateKeys;
          }
          this.saveStoredIdentity(user.id, merged);
          this.setLoadedIdentity(merged);
          return true;
        } catch {
          // Wrong password for backup unwrap; leave backup prompt available
        }
      }
      this.unlocked.set(false);
      this.needsBackupUnlock.set(true);
      return false;
    }

    // Generate brand-new identity keys (either new user or migrating key store)
    const generated = await generateIdentityKeyBundle();
    const prevMap: Record<string, E2eePrivateKeyBundle> = {
      ...(stored?.previousPrivateKeys || {}),
    };
    if (stored?.privateKeys) {
      prevMap[stored.privateKeys.fingerprint] = stored.privateKeys;
    }
    const fresh: StoredLocalIdentity = {
      publicKey: generated.publicKey,
      privateKeys: generated.privateKeys,
      previousPrivateKeys: prevMap,
    };
    this.saveStoredIdentity(user.id, fresh);
    this.setLoadedIdentity(fresh);

    const encryptedBackup = password ? await encryptKeyBackup(generated.privateKeys, password) : null;
    await publishKeys(generated.publicKey, encryptedBackup);
    return true;
  }

  async unlockWithPassphrase(
    passphrase: string,
    serverPublicKey: E2eePublicKeyBundle | null
  ): Promise<boolean> {
    if (!this.pendingBackup || !this.activeUserId || !passphrase) return false;
    try {
      const priv = await decryptKeyBackup(this.pendingBackup, passphrase);
      const pub = serverPublicKey || this.activePublicKey;
      if (!pub) return false;
      const existing = this.loadStoredIdentity(this.activeUserId);
      const merged: StoredLocalIdentity = {
        publicKey: pub,
        privateKeys: priv,
        previousPrivateKeys: existing?.previousPrivateKeys || {},
      };
      this.saveStoredIdentity(this.activeUserId, merged);
      this.setLoadedIdentity(merged);
      return true;
    } catch {
      return false;
    }
  }

  async rewrapBackupWithPassword(
    newPassword: string,
    publishKeys: (pub: E2eePublicKeyBundle, backup: E2eeEncryptedBackup | null) => Promise<void>
  ): Promise<boolean> {
    if (!this.unlocked() || !this.activePublicKey || !this.activePrivateKeys || !newPassword) {
      return false;
    }
    const backup = await encryptKeyBackup(this.activePrivateKeys, newPassword);
    await publishKeys(this.activePublicKey, backup);
    return true;
  }

  async rotateKeys(
    passphrase: string | null,
    publishKeys: (pub: E2eePublicKeyBundle, backup: E2eeEncryptedBackup | null) => Promise<void>
  ): Promise<E2eePublicKeyBundle | null> {
    if (!this.supported() || !this.activeUserId) return null;
    const generated = await generateIdentityKeyBundle();
    const prevMap: Record<string, E2eePrivateKeyBundle> = {
      ...this.previousKeysByFp,
    };
    if (this.activePrivateKeys) {
      prevMap[this.activePrivateKeys.fingerprint] = this.activePrivateKeys;
    }
    const retiredSignKeys = [
      ...(this.activePublicKey?.retiredSignKeys || []),
      ...(this.activePublicKey
        ? [{ fingerprint: this.activePublicKey.fingerprint, signJwk: this.activePublicKey.signJwk }]
        : []),
    ].slice(-10);
    generated.publicKey.retiredSignKeys = retiredSignKeys;

    const next: StoredLocalIdentity = {
      publicKey: generated.publicKey,
      privateKeys: generated.privateKeys,
      previousPrivateKeys: prevMap,
    };
    this.saveStoredIdentity(this.activeUserId, next);
    this.setLoadedIdentity(next);

    const backup = passphrase ? await encryptKeyBackup(generated.privateKeys, passphrase) : null;
    await publishKeys(generated.publicKey, backup);
    this.safetyNumbers.set({});
    return generated.publicKey;
  }

  exportRecoveryBundle(): string | null {
    if (!this.activeUserId || !this.activePublicKey || !this.activePrivateKeys) return null;
    return JSON.stringify(
      {
        version: 2,
        userId: this.activeUserId,
        publicKey: this.activePublicKey,
        privateKeys: this.activePrivateKeys,
      },
      null,
      2
    );
  }

  async importRecoveryBundle(rawJson: string): Promise<boolean> {
    if (!this.activeUserId) return false;
    try {
      const parsed = JSON.parse(rawJson) as {
        userId?: string;
        publicKey?: E2eePublicKeyBundle;
        privateKeys?: E2eePrivateKeyBundle;
      };
      if (
        !parsed?.publicKey?.encJwk ||
        !parsed?.privateKeys?.encJwk ||
        !parsed?.privateKeys?.signJwk ||
        (parsed.userId && parsed.userId !== this.activeUserId)
      ) {
        return false;
      }
      const existing = this.loadStoredIdentity(this.activeUserId);
      const merged: StoredLocalIdentity = {
        publicKey: parsed.publicKey,
        privateKeys: parsed.privateKeys,
        previousPrivateKeys: existing?.previousPrivateKeys || {},
      };
      this.saveStoredIdentity(this.activeUserId, merged);
      this.setLoadedIdentity(merged);
      return true;
    } catch {
      return false;
    }
  }

  canEncryptForPeer(peer: UserProfile | null | undefined): boolean {
    return Boolean(
      peer &&
        !peer.isBot &&
        peer.e2eePublicKey?.encJwk &&
        this.unlocked() &&
        this.activePublicKey &&
        this.activePrivateKeys
    );
  }

  async encryptChatPayload(options: {
    senderId: string;
    recipientId: string;
    recipientPublicKey: E2eePublicKeyBundle;
    conversationId: string;
    text: string;
    type: 'text' | 'image' | 'audio';
    attachment: MessageAttachment | null;
    replyTo: MessageReplyRef | null;
  }): Promise<E2eeEnvelope> {
    if (!this.activePrivateKeys || !this.activePublicKey) {
      throw new Error('End-to-end encryption keys are locked.');
    }
    const aad = `whatschat:msg:${options.conversationId}:${options.senderId}:${options.recipientId}:v2`;
    const inner: DecryptedMessagePayload<MessageAttachment, MessageReplyRef> = {
      text: options.text,
      type: options.type,
      attachment: options.attachment,
      replyTo: options.replyTo,
    };
    return encryptE2eeEnvelope(inner, {
      senderId: options.senderId,
      senderPrivateKeys: this.activePrivateKeys,
      senderPublicKey: this.activePublicKey,
      recipientId: options.recipientId,
      recipientPublicKey: options.recipientPublicKey,
      aad,
    });
  }

  async decryptChatMessage(
    message: ChatMessage,
    viewerUserId: string,
    senderPublicKey: E2eePublicKeyBundle | null
  ): Promise<ChatMessage> {
    if (!message.encrypted || message.deletedForEveryone) {
      return message;
    }
    if (!this.activePrivateKeys) {
      return {
        ...message,
        text: '🔒 Encrypted message — unlock your encryption key to view.',
        attachment: null,
        replyTo: null,
        isEncrypted: true,
        e2eeVerified: false,
        e2eeDecryptFailed: true,
      };
    }

    const aad = `whatschat:msg:${message.conversationId}:${message.senderId}:${message.recipientId}:v2`;
    const candidates = [this.activePrivateKeys, ...Object.values(this.previousKeysByFp)];
    const rawSenderPub =
      message.senderId === viewerUserId ? this.activePublicKey : senderPublicKey;
    const msgSenderFp = message.encrypted.senderFingerprint;

    let effectiveSenderPub = rawSenderPub;
    if (msgSenderFp && rawSenderPub && rawSenderPub.fingerprint !== msgSenderFp) {
      const retiredMatch = rawSenderPub.retiredSignKeys?.find((r) => r.fingerprint === msgSenderFp);
      if (retiredMatch) {
        effectiveSenderPub = {
          ...rawSenderPub,
          signJwk: retiredMatch.signJwk,
          fingerprint: retiredMatch.fingerprint,
        };
      } else if (message.senderId === viewerUserId && this.previousKeysByFp[msgSenderFp]) {
        const localPrev = this.previousKeysByFp[msgSenderFp];
        effectiveSenderPub = {
          ...rawSenderPub,
          signJwk: {
            kty: localPrev.signJwk.kty,
            crv: localPrev.signJwk.crv,
            x: localPrev.signJwk.x,
            y: localPrev.signJwk.y,
          },
          fingerprint: localPrev.fingerprint,
        };
      }
    }

    for (const privCandidate of candidates) {
      try {
        const result = await decryptE2eeEnvelope<
          DecryptedMessagePayload<MessageAttachment, MessageReplyRef>
        >(message.encrypted, {
          viewerUserId,
          viewerPrivateKeys: privCandidate,
          senderPublicKey: effectiveSenderPub,
          aad,
        });
        return {
          ...message,
          text: result.data.text || '',
          type: result.data.type || message.type,
          attachment: result.data.attachment || null,
          replyTo: result.data.replyTo || null,
          isEncrypted: true,
          e2eeVerified: result.signatureVerified,
          e2eeDecryptFailed: false,
        };
      } catch {
        // Try fallback key from previous key rotations if applicable
      }
    }

    return {
      ...message,
      text: '🔒 Unable to decrypt with current keys on this device.',
      attachment: null,
      replyTo: null,
      isEncrypted: true,
      e2eeVerified: false,
      e2eeDecryptFailed: true,
    };
  }

  async encryptCallSignal<T>(
    senderId: string,
    recipientId: string,
    recipientPublicKey: E2eePublicKeyBundle,
    callId: string,
    signalData: T
  ): Promise<E2eeEnvelope> {
    if (!this.activePrivateKeys || !this.activePublicKey) {
      throw new Error('E2EE keys locked');
    }
    return encryptE2eeEnvelope(signalData, {
      senderId,
      senderPrivateKeys: this.activePrivateKeys,
      senderPublicKey: this.activePublicKey,
      recipientId,
      recipientPublicKey,
      aad: `whatschat:call:${callId}:v2`,
    });
  }

  async decryptCallSignal<T>(
    envelope: E2eeEnvelope,
    viewerUserId: string,
    senderPublicKey: E2eePublicKeyBundle | null,
    callId: string
  ): Promise<{ data: T; signatureVerified: boolean } | null> {
    if (!this.activePrivateKeys) return null;
    try {
      return await decryptE2eeEnvelope<T>(envelope, {
        viewerUserId,
        viewerPrivateKeys: this.activePrivateKeys,
        senderPublicKey,
        aad: `whatschat:call:${callId}:v2`,
      });
    } catch {
      return null;
    }
  }

  async getCallSecurityCode(peerPublicKey: E2eePublicKeyBundle | null, callId: string): Promise<string | null> {
    if (!this.activePrivateKeys?.encJwk || !peerPublicKey?.encJwk || !callId) return null;
    try {
      return await deriveCallSecurityCode(this.activePrivateKeys.encJwk, peerPublicKey.encJwk, callId);
    } catch {
      return null;
    }
  }

  async computePeerSafetyNumber(peer: UserProfile | null): Promise<string | null> {
    if (!peer?.e2eePublicKey || !this.activePublicKey) return null;
    const code = await deriveSafetyNumber(this.activePublicKey, peer.e2eePublicKey);
    this.safetyNumbers.update((map) => ({ ...map, [peer.id]: code }));
    return code;
  }

  isPeerVerified(peer: UserProfile | null): boolean {
    if (!peer?.e2eePublicKey?.fingerprint) return false;
    return this.verifiedPeers()[peer.id] === peer.e2eePublicKey.fingerprint;
  }

  hasPeerKeyChanged(peer: UserProfile | null): boolean {
    if (!peer?.e2eePublicKey?.fingerprint) return false;
    const recorded = this.verifiedPeers()[peer.id];
    return Boolean(recorded && recorded !== peer.e2eePublicKey.fingerprint);
  }

  togglePeerVerification(peer: UserProfile): void {
    if (!this.activeUserId || !peer.e2eePublicKey?.fingerprint) return;
    const next = { ...this.verifiedPeers() };
    if (next[peer.id] === peer.e2eePublicKey.fingerprint) {
      delete next[peer.id];
    } else {
      next[peer.id] = peer.e2eePublicKey.fingerprint;
    }
    this.verifiedPeers.set(next);
    try {
      localStorage.setItem(`${VERIFIED_PEERS_PREFIX}${this.activeUserId}`, JSON.stringify(next));
    } catch {
      // Ignore storage errors
    }
  }

  private setLoadedIdentity(identity: StoredLocalIdentity): void {
    this.activePublicKey = identity.publicKey;
    this.activePrivateKeys = identity.privateKeys;
    this.previousKeysByFp = identity.previousPrivateKeys || {};
    this.pendingBackup = null;
    this.publicFingerprint.set(identity.publicKey.fingerprint);
    this.unlocked.set(true);
    this.needsBackupUnlock.set(false);
  }

  private loadStoredIdentity(userId: string): StoredLocalIdentity | null {
    try {
      const raw = localStorage.getItem(`${KEY_STORAGE_PREFIX}${userId}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as StoredLocalIdentity;
      if (!parsed?.publicKey?.encJwk || !parsed?.privateKeys?.encJwk || !parsed?.privateKeys?.signJwk) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private saveStoredIdentity(userId: string, identity: StoredLocalIdentity): void {
    try {
      localStorage.setItem(`${KEY_STORAGE_PREFIX}${userId}`, JSON.stringify(identity));
    } catch {
      // Ignore storage errors
    }
  }

  private loadVerifiedPeers(userId: string): Record<string, string> {
    try {
      const raw = localStorage.getItem(`${VERIFIED_PEERS_PREFIX}${userId}`);
      return raw ? (JSON.parse(raw) as Record<string, string>) : {};
    } catch {
      return {};
    }
  }
}
