import { TestBed } from '@angular/core/testing';
import { E2eeService } from './e2ee.service';
import { generateIdentityKeyBundle } from '../utils/e2ee-crypto';
import type { UserProfile } from '../models/chat.models';

describe('E2eeService lifecycle, key backup unlock, and peer verification', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('initializes identity keys, detects verified peer key rotation, and keeps old keys for history', async () => {
    const service = new E2eeService();
    const aliceUser: UserProfile = {
      id: 'alice',
      username: 'alice',
      displayName: 'Alice',
      phone: '',
      about: '',
      avatarColor: '#7c5dfa',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    };

    let publishedCount = 0;
    const ok = await service.ensureInitializedForUser({
      user: aliceUser,
      password: 'alicePassword!',
      backup: null,
      publishKeys: async (pub, backup) => {
        publishedCount += 1;
        aliceUser.e2eePublicKey = pub;
        aliceUser.hasE2eeBackup = Boolean(backup);
      },
    });

    expect(ok).toBe(true);
    expect(publishedCount).toBe(1);
    expect(service.unlocked()).toBe(true);
    expect(aliceUser.hasE2eeBackup).toBe(true);

    const bobKeys = await generateIdentityKeyBundle();
    const bobPeer: UserProfile = {
      id: 'bob',
      username: 'bob',
      displayName: 'Bob',
      phone: '',
      about: '',
      avatarColor: '#0088cc',
      isBot: false,
      online: true,
      e2eePublicKey: bobKeys.publicKey,
      lastSeen: new Date().toISOString(),
    };

    // Encrypt message with Alice's first key before rotation
    const envelope = await service.encryptChatPayload({
      senderId: 'alice',
      recipientId: 'bob',
      recipientPublicKey: bobKeys.publicKey,
      conversationId: 'alice:bob',
      text: 'Before rotation secret',
      type: 'text',
      attachment: null,
      replyTo: null,
    });

    service.togglePeerVerification(bobPeer);
    expect(service.isPeerVerified(bobPeer)).toBe(true);
    expect(service.hasPeerKeyChanged(bobPeer)).toBe(false);

    // If Bob's public key changes unexpectedly, flag key change warning
    const rotatedBob = await generateIdentityKeyBundle();
    bobPeer.e2eePublicKey = rotatedBob.publicKey;
    expect(service.isPeerVerified(bobPeer)).toBe(false);
    expect(service.hasPeerKeyChanged(bobPeer)).toBe(true);

    // Rotate Alice's own keys and confirm she can still decrypt her earlier message
    await service.rotateKeys('alicePassword!', async (pub) => {
      aliceUser.e2eePublicKey = pub;
    });

    const decryptedOld = await service.decryptChatMessage(
      {
        id: 'm1',
        conversationId: 'alice:bob',
        senderId: 'alice',
        senderName: 'Alice',
        recipientId: 'bob',
        text: '',
        type: 'text',
        replyTo: null,
        attachment: null,
        encrypted: envelope,
        reactions: [],
        status: 'sent',
        isBotReply: false,
        deletedForEveryone: false,
        createdAt: new Date().toISOString(),
      },
      'alice',
      aliceUser.e2eePublicKey || null
    );
    expect(decryptedOld.isEncrypted).toBe(true);
    expect(decryptedOld.text).toBe('Before rotation secret');
  });

  it('runs end-to-end v3 Double Ratchet exchanges cleanly between two E2eeService instances', async () => {
    const aliceSvc = new E2eeService();
    const bobSvc = new E2eeService();
    const aliceUser: UserProfile = {
      id: 'alice',
      username: 'alice',
      displayName: 'Alice',
      phone: '',
      about: '',
      avatarColor: '#7c5dfa',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    };
    const bobUser: UserProfile = {
      id: 'bob',
      username: 'bob',
      displayName: 'Bob',
      phone: '',
      about: '',
      avatarColor: '#0088cc',
      isBot: false,
      online: true,
      lastSeen: new Date().toISOString(),
    };

    await aliceSvc.ensureInitializedForUser({
      user: aliceUser,
      password: 'alicePass!',
      publishKeys: async (pub) => {
        aliceUser.e2eePublicKey = pub;
      },
    });
    await bobSvc.ensureInitializedForUser({
      user: bobUser,
      password: 'bobPass!',
      publishKeys: async (pub) => {
        bobUser.e2eePublicKey = pub;
      },
    });

    const env1 = await aliceSvc.encryptChatPayload({
      senderId: 'alice',
      recipientId: 'bob',
      recipientPublicKey: bobUser.e2eePublicKey!,
      conversationId: 'alice:bob',
      text: 'Hello via X3DH Double Ratchet',
      type: 'text',
      attachment: null,
      replyTo: null,
    });
    expect(env1.v).toBe(3);

    const bobDecrypted = await bobSvc.decryptChatMessage(
      {
        id: 'ratchet-msg-1',
        conversationId: 'alice:bob',
        senderId: 'alice',
        senderName: 'Alice',
        recipientId: 'bob',
        text: '',
        type: 'text',
        replyTo: null,
        attachment: null,
        encrypted: env1,
        reactions: [],
        status: 'delivered',
        isBotReply: false,
        deletedForEveryone: false,
        createdAt: new Date().toISOString(),
      },
      'bob',
      aliceUser.e2eePublicKey || null
    );
    expect(bobDecrypted.text).toBe('Hello via X3DH Double Ratchet');
    expect(bobDecrypted.e2eeVerified).toBe(true);
    expect(bobDecrypted.e2eeDecryptFailed).toBe(false);
  });
});
