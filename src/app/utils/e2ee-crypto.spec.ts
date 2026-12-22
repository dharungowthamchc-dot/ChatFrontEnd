import {
  decryptE2eeEnvelope,
  decryptKeyBackup,
  deriveCallSecurityCode,
  deriveSafetyNumber,
  encryptE2eeEnvelope,
  encryptKeyBackup,
  generateIdentityKeyBundle,
} from './e2ee-crypto';

describe('Web Crypto E2EE Engine (ECDH P-256 + HKDF-SHA-256 + AES-256-GCM + ECDSA P-256)', () => {
  it('encrypts & signs messages + attachments for both sender and recipient and rejects tampering', async () => {
    const alice = await generateIdentityKeyBundle();
    const bob = await generateIdentityKeyBundle();
    const charlie = await generateIdentityKeyBundle();
    const aad = 'whatschat:msg:alice:bob:alice:bob:v2';

    const secretPayload = {
      text: 'Top secret meeting at 5 PM 🔐',
      type: 'audio',
      attachment: {
        name: 'voice.webm',
        dataUrl: 'data:audio/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibQ==',
        mimeType: 'audio/webm',
        kind: 'audio',
        durationSeconds: 3,
      },
      replyTo: { id: 'r1', senderId: 'bob', senderName: 'Bob', text: 'When?' },
    };

    const envelope = await encryptE2eeEnvelope(secretPayload, {
      senderId: 'alice',
      senderPrivateKeys: alice.privateKeys,
      senderPublicKey: alice.publicKey,
      recipientId: 'bob',
      recipientPublicKey: bob.publicKey,
      aad,
    });

    // Server/wire envelope never contains plaintext
    const wireJson = JSON.stringify(envelope);
    expect(wireJson).not.toContain('Top secret meeting');
    expect(wireJson).not.toContain('GkXfo59ChoEB');

    // Recipient decrypts & verifies sender signature
    const bobRes = await decryptE2eeEnvelope<typeof secretPayload>(envelope, {
      viewerUserId: 'bob',
      viewerPrivateKeys: bob.privateKeys,
      senderPublicKey: alice.publicKey,
      aad,
    });
    expect(bobRes.signatureVerified).toBe(true);
    expect(bobRes.data).toEqual(secretPayload);

    // Sender decrypts own sent history too
    const aliceRes = await decryptE2eeEnvelope<typeof secretPayload>(envelope, {
      viewerUserId: 'alice',
      viewerPrivateKeys: alice.privateKeys,
      senderPublicKey: alice.publicKey,
      aad,
    });
    expect(aliceRes.signatureVerified).toBe(true);
    expect(aliceRes.data.text).toBe(secretPayload.text);

    // Unauthorized 3rd party cannot decrypt
    await expect(
      decryptE2eeEnvelope(envelope, {
        viewerUserId: 'charlie',
        viewerPrivateKeys: charlie.privateKeys,
        senderPublicKey: alice.publicKey,
        aad,
      })
    ).rejects.toThrow();

    // Swapped conversation AAD fails signature/tag verification
    await expect(
      decryptE2eeEnvelope(envelope, {
        viewerUserId: 'bob',
        viewerPrivateKeys: bob.privateKeys,
        senderPublicKey: alice.publicKey,
        aad: 'whatschat:msg:alice:charlie:alice:charlie:v2',
      })
    ).rejects.toThrow();

    // Wrong sender public key fails ECDSA signature check
    await expect(
      decryptE2eeEnvelope(envelope, {
        viewerUserId: 'bob',
        viewerPrivateKeys: bob.privateKeys,
        senderPublicKey: charlie.publicKey,
        aad,
      })
    ).rejects.toThrow();
  });

  it('derives identical 60-digit safety numbers and 6-digit call SAS codes on both sides', async () => {
    const alice = await generateIdentityKeyBundle();
    const bob = await generateIdentityKeyBundle();

    const safetyAB = await deriveSafetyNumber(alice.publicKey, bob.publicKey);
    const safetyBA = await deriveSafetyNumber(bob.publicKey, alice.publicKey);
    expect(safetyAB).toBe(safetyBA);
    expect(safetyAB.split(' ')).toHaveLength(12);
    expect(safetyAB.replace(/\s+/g, '')).toMatch(/^\d{60}$/);

    const sasAlice = await deriveCallSecurityCode(
      alice.privateKeys.encJwk,
      bob.publicKey.encJwk,
      'call-uuid-1'
    );
    const sasBob = await deriveCallSecurityCode(
      bob.privateKeys.encJwk,
      alice.publicKey.encJwk,
      'call-uuid-1'
    );
    expect(sasAlice).toBe(sasBob);
    expect(sasAlice).toMatch(/^\d{3} \d{3}$/);
  });

  it('protects private key backup with PBKDF2-SHA-256 + AES-256-GCM and rejects wrong passphrase', async () => {
    const alice = await generateIdentityKeyBundle();
    const backup = await encryptKeyBackup(alice.privateKeys, 'StrongPassphrase!99');

    expect(JSON.stringify(backup)).not.toContain(alice.privateKeys.encJwk.d || 'private');
    const restored = await decryptKeyBackup(backup, 'StrongPassphrase!99');
    expect(restored).toEqual(alice.privateKeys);

    await expect(decryptKeyBackup(backup, 'WrongPassphrase')).rejects.toThrow();
  });
});
