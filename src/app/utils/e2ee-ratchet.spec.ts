import { generateIdentityKeyBundle } from './e2ee-crypto';
import {
  createInitiatorRatchetSession,
  createResponderRatchetSession,
  ratchetDecryptPayload,
  ratchetEncryptPayload,
} from './e2ee-ratchet';

describe('X3DH + Double Ratchet (v3 Forward Secrecy & Break-In Recovery)', () => {
  it('advances symmetric chains, handles out-of-order messages, and rotates DH keys on turns', async () => {
    const alice = await generateIdentityKeyBundle();
    const bob = await generateIdentityKeyBundle();
    const aadAB = 'whatschat:msg:alice:bob:alice:bob:v3';
    const aadBA = 'whatschat:msg:alice:bob:bob:alice:v3';

    let aliceState = await createInitiatorRatchetSession({
      myPrivateKeys: alice.privateKeys,
      peerId: 'bob',
      peerPublicKey: bob.publicKey,
    });

    // Alice sends 2 messages; simulate out-of-order delivery (msg 2 arrives before msg 1)
    const s1 = await ratchetEncryptPayload(
      aliceState,
      { text: 'First msg' },
      { senderPrivateKeys: alice.privateKeys, senderFingerprint: alice.publicKey.fingerprint, aad: aadAB }
    );
    aliceState = s1.nextState;

    const s2 = await ratchetEncryptPayload(
      aliceState,
      { text: 'Second msg (arrives early)' },
      { senderPrivateKeys: alice.privateKeys, senderFingerprint: alice.publicKey.fingerprint, aad: aadAB }
    );
    aliceState = s2.nextState;

    expect(s1.envelope.n).toBe(0);
    expect(s2.envelope.n).toBe(1);

    let bobState = await createResponderRatchetSession({
      myPrivateKeys: bob.privateKeys,
      peerId: 'alice',
      peerPublicKey: alice.publicKey,
      ekPub: s2.envelope.ekPub!,
    });

    // Bob decrypts msg 2 first (skips & stores mk 0), then decrypts msg 1
    const r2 = await ratchetDecryptPayload<{ text: string }>(bobState, s2.envelope, {
      senderPublicKey: alice.publicKey,
      aad: aadAB,
    });
    bobState = r2.nextState;
    expect(r2.signatureVerified).toBe(true);
    expect(r2.data.text).toBe('Second msg (arrives early)');

    const r1 = await ratchetDecryptPayload<{ text: string }>(bobState, s1.envelope, {
      senderPublicKey: alice.publicKey,
      aad: aadAB,
    });
    bobState = r1.nextState;
    expect(r1.signatureVerified).toBe(true);
    expect(r1.data.text).toBe('First msg');

    // Replaying already-used msg 1 fails because skipped/consumed message key was deleted
    await expect(
      ratchetDecryptPayload(bobState, s1.envelope, { senderPublicKey: alice.publicKey, aad: aadAB })
    ).rejects.toThrow();

    // Direction reversal triggers DH Ratchet turn with a fresh peer DH public key
    const prevAliceRoot = aliceState.rootKeyB64;
    const bReply = await ratchetEncryptPayload(
      bobState,
      { text: 'Bob reply with DH ratchet' },
      { senderPrivateKeys: bob.privateKeys, senderFingerprint: bob.publicKey.fingerprint, aad: aadBA }
    );
    bobState = bReply.nextState;
    expect(bReply.envelope.ekPub).toBeUndefined();

    const aRecv = await ratchetDecryptPayload<{ text: string }>(aliceState, bReply.envelope, {
      senderPublicKey: bob.publicKey,
      aad: aadBA,
    });
    aliceState = aRecv.nextState;
    expect(aRecv.signatureVerified).toBe(true);
    expect(aRecv.data.text).toBe('Bob reply with DH ratchet');
    // Root key rotated cleanly for Break-In Recovery
    expect(aliceState.rootKeyB64).not.toBe(prevAliceRoot);
  });
});
