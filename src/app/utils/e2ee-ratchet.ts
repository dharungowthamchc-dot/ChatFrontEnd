import {
  DecryptedMessagePayload,
  E2eeEnvelope,
  E2eePrivateKeyBundle,
  E2eePublicKeyBundle,
  base64ToBytes,
  bytesToBase64,
  verifySignedPreKey,
} from './e2ee-crypto';

export interface RatchetSessionState {
  peerId: string;
  peerIdentityFp: string;
  rootKeyB64: string;
  sendChainKeyB64: string | null;
  recvChainKeyB64: string | null;
  myDhPair: { pub: JsonWebKey; priv: JsonWebKey };
  peerDhPub: JsonWebKey | null;
  sendN: number;
  recvN: number;
  prevSendN: number;
  pendingEkPub: JsonWebKey | null;
  pendingSpkId: string | null;
  initEkThumb: string | null;
  skippedKeys: Record<string, string>;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const MAX_SKIP = 50;
const RATCHET_ALG = 'X3DH+DH-Ratchet+HKDF-SHA256+AES-256-GCM+ECDSA-P256';

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('SubtleCrypto unavailable.');
  }
  return subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function dhThumbprint(jwk: JsonWebKey | null | undefined): string {
  if (!jwk) return '';
  return `${jwk.x || ''}.${jwk.y || ''}`;
}

async function generateDhKeyPair(): Promise<{ pub: JsonWebKey; priv: JsonWebKey }> {
  const subtle = getSubtle();
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const [pub, priv] = await Promise.all([
    subtle.exportKey('jwk', pair.publicKey),
    subtle.exportKey('jwk', pair.privateKey),
  ]);
  return { pub, priv };
}

async function ecdhBits(privJwk: JsonWebKey, pubJwk: JsonWebKey): Promise<Uint8Array> {
  const subtle = getSubtle();
  const [priv, pub] = await Promise.all([
    subtle.importKey('jwk', privJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
    subtle.importKey('jwk', pubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []),
  ]);
  return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256));
}

async function hkdf64(salt: Uint8Array, ikm: Uint8Array, info: string): Promise<[Uint8Array, Uint8Array]> {
  const subtle = getSubtle();
  const key = await subtle.importKey('raw', toArrayBuffer(ikm), 'HKDF', false, ['deriveBits']);
  const raw = new Uint8Array(
    await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(TEXT_ENCODER.encode(info)),
      },
      key,
      512
    )
  );
  return [raw.slice(0, 32), raw.slice(32, 64)];
}

async function kdfRk(rootKey: Uint8Array, dhOut: Uint8Array): Promise<[Uint8Array, Uint8Array]> {
  return hkdf64(rootKey, dhOut, 'whatschat-dr-rk-v3');
}

async function kdfCk(chainKey: Uint8Array): Promise<[Uint8Array, Uint8Array]> {
  const zeroSalt = new Uint8Array(32);
  return hkdf64(zeroSalt, chainKey, 'whatschat-dr-ck-v3');
}

async function buildRatchetTranscript(
  aadString: string,
  ivB64: string,
  dhPub: JsonWebKey,
  n: number,
  pn: number,
  ciphertextBytes: Uint8Array
): Promise<ArrayBuffer> {
  const subtle = getSubtle();
  const ctHash = new Uint8Array(await subtle.digest('SHA-256', toArrayBuffer(ciphertextBytes)));
  const str = `${aadString}|${ivB64}|${dhThumbprint(dhPub)}|${n}|${pn}|${bytesToBase64(ctHash)}`;
  return toArrayBuffer(TEXT_ENCODER.encode(str));
}

export async function createInitiatorRatchetSession(options: {
  myPrivateKeys: E2eePrivateKeyBundle;
  peerId: string;
  peerPublicKey: E2eePublicKeyBundle;
}): Promise<RatchetSessionState> {
  const spk = options.peerPublicKey.signedPreKey;
  if (!spk || !(await verifySignedPreKey(options.peerPublicKey.signJwk, spk))) {
    throw new Error('Peer signed prekey verification failed.');
  }

  const ekPair = await generateDhKeyPair();
  const [dh1, dh2, dh3] = await Promise.all([
    ecdhBits(options.myPrivateKeys.encJwk, spk.encJwk),
    ecdhBits(ekPair.priv, options.peerPublicKey.encJwk),
    ecdhBits(ekPair.priv, spk.encJwk),
  ]);

  const ikm = concatBytes(dh1, dh2, dh3);
  const [rootKey0] = await hkdf64(new Uint8Array(32), ikm, 'whatschat-x3dh-v3');

  const myDhPair = await generateDhKeyPair();
  const dhStep = await ecdhBits(myDhPair.priv, spk.encJwk);
  const [rootKey1, sendChainKey0] = await kdfRk(rootKey0, dhStep);

  return {
    peerId: options.peerId,
    peerIdentityFp: options.peerPublicKey.fingerprint,
    rootKeyB64: bytesToBase64(rootKey1),
    sendChainKeyB64: bytesToBase64(sendChainKey0),
    recvChainKeyB64: null,
    myDhPair,
    peerDhPub: spk.encJwk,
    sendN: 0,
    recvN: 0,
    prevSendN: 0,
    pendingEkPub: ekPair.pub,
    pendingSpkId: spk.keyId,
    initEkThumb: dhThumbprint(ekPair.pub),
    skippedKeys: {},
  };
}

export async function createResponderRatchetSession(options: {
  myPrivateKeys: E2eePrivateKeyBundle;
  peerId: string;
  peerPublicKey: E2eePublicKeyBundle;
  ekPub: JsonWebKey;
}): Promise<RatchetSessionState> {
  if (!options.myPrivateKeys.spkEncJwk || !options.myPrivateKeys.spkKeyId) {
    throw new Error('Local signed prekey missing.');
  }
  const spkPriv = options.myPrivateKeys.spkEncJwk;
  const [dh1, dh2, dh3] = await Promise.all([
    ecdhBits(spkPriv, options.peerPublicKey.encJwk),
    ecdhBits(options.myPrivateKeys.encJwk, options.ekPub),
    ecdhBits(spkPriv, options.ekPub),
  ]);

  const ikm = concatBytes(dh1, dh2, dh3);
  const [rootKey0] = await hkdf64(new Uint8Array(32), ikm, 'whatschat-x3dh-v3');

  // Derive responder's matching public key coordinates from JWK fields
  const spkPub: JsonWebKey = {
    kty: spkPriv.kty,
    crv: spkPriv.crv,
    x: spkPriv.x,
    y: spkPriv.y,
  };

  return {
    peerId: options.peerId,
    peerIdentityFp: options.peerPublicKey.fingerprint,
    rootKeyB64: bytesToBase64(rootKey0),
    sendChainKeyB64: null,
    recvChainKeyB64: null,
    myDhPair: { pub: spkPub, priv: spkPriv },
    peerDhPub: null,
    sendN: 0,
    recvN: 0,
    prevSendN: 0,
    pendingEkPub: null,
    pendingSpkId: null,
    initEkThumb: dhThumbprint(options.ekPub),
    skippedKeys: {},
  };
}

export async function ratchetEncryptPayload(
  state: RatchetSessionState,
  payload: unknown,
  options: {
    senderPrivateKeys: E2eePrivateKeyBundle;
    senderFingerprint: string;
    aad: string;
  }
): Promise<{ envelope: E2eeEnvelope; nextState: RatchetSessionState }> {
  const subtle = getSubtle();
  const next: RatchetSessionState = {
    ...state,
    skippedKeys: { ...state.skippedKeys },
  };

  if (!next.sendChainKeyB64) {
    if (!next.peerDhPub) {
      throw new Error('Cannot send before DH ratchet peer key exists.');
    }
    const freshDh = await generateDhKeyPair();
    const dhOut = await ecdhBits(freshDh.priv, next.peerDhPub);
    const [nextRk, nextSendCk] = await kdfRk(base64ToBytes(next.rootKeyB64), dhOut);
    next.myDhPair = freshDh;
    next.rootKeyB64 = bytesToBase64(nextRk);
    next.sendChainKeyB64 = bytesToBase64(nextSendCk);
  }

  const [nextSendCk, messageKey] = await kdfCk(base64ToBytes(next.sendChainKeyB64));
  const msgNumber = next.sendN;
  next.sendN += 1;
  next.sendChainKeyB64 = bytesToBase64(nextSendCk);

  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ivB64 = bytesToBase64(iv);
  const fullAad = `${options.aad}|${dhThumbprint(next.myDhPair.pub)}|${msgNumber}|${next.prevSendN}`;

  const aesKey = await subtle.importKey('raw', toArrayBuffer(messageKey), 'AES-GCM', false, ['encrypt']);
  const ptBytes = TEXT_ENCODER.encode(JSON.stringify(payload));
  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(TEXT_ENCODER.encode(fullAad)),
        tagLength: 128,
      },
      aesKey,
      toArrayBuffer(ptBytes)
    )
  );
  // Zeroize ephemeral messageKey bytes immediately
  messageKey.fill(0);

  const transcript = await buildRatchetTranscript(
    options.aad,
    ivB64,
    next.myDhPair.pub,
    msgNumber,
    next.prevSendN,
    ciphertext
  );
  const signKey = await subtle.importKey(
    'jwk',
    options.senderPrivateKeys.signJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const sigBytes = new Uint8Array(
    await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKey, transcript)
  );

  const envelope: E2eeEnvelope = {
    v: 3,
    alg: RATCHET_ALG,
    dhPub: next.myDhPair.pub,
    n: msgNumber,
    pn: next.prevSendN,
    iv: ivB64,
    ciphertext: bytesToBase64(ciphertext),
    senderFingerprint: options.senderFingerprint,
    sig: bytesToBase64(sigBytes),
  };

  if (next.pendingEkPub && next.recvN === 0) {
    envelope.ekPub = next.pendingEkPub;
    envelope.spkId = next.pendingSpkId;
  } else {
    next.pendingEkPub = null;
    next.pendingSpkId = null;
  }

  return { envelope, nextState: next };
}

async function skipMessageKeys(state: RatchetSessionState, until: number): Promise<void> {
  if (!state.recvChainKeyB64) return;
  if (until - state.recvN > MAX_SKIP) {
    throw new Error('Too many skipped messages in ratchet chain.');
  }
  const dhThumb = dhThumbprint(state.peerDhPub);
  let ck = base64ToBytes(state.recvChainKeyB64);
  while (state.recvN < until) {
    const [nextCk, mk] = await kdfCk(ck);
    ck = nextCk;
    state.skippedKeys[`${dhThumb}:${state.recvN}`] = bytesToBase64(mk);
    state.recvN += 1;
  }
  state.recvChainKeyB64 = bytesToBase64(ck);
}

async function performDhRatchetStep(state: RatchetSessionState, newPeerDhPub: JsonWebKey): Promise<void> {
  state.prevSendN = state.sendN;
  state.sendN = 0;
  state.recvN = 0;
  state.peerDhPub = newPeerDhPub;
  state.pendingEkPub = null;
  state.pendingSpkId = null;

  const dhRecv = await ecdhBits(state.myDhPair.priv, newPeerDhPub);
  const [rk1, recvCk] = await kdfRk(base64ToBytes(state.rootKeyB64), dhRecv);

  const freshDh = await generateDhKeyPair();
  const dhSend = await ecdhBits(freshDh.priv, newPeerDhPub);
  const [rk2, sendCk] = await kdfRk(rk1, dhSend);

  state.rootKeyB64 = bytesToBase64(rk2);
  state.recvChainKeyB64 = bytesToBase64(recvCk);
  state.sendChainKeyB64 = bytesToBase64(sendCk);
  state.myDhPair = freshDh;
}

export async function ratchetDecryptPayload<T = DecryptedMessagePayload>(
  state: RatchetSessionState,
  envelope: E2eeEnvelope,
  options: {
    senderPublicKey: E2eePublicKeyBundle | null;
    aad: string;
  }
): Promise<{ data: T; nextState: RatchetSessionState; signatureVerified: boolean }> {
  const subtle = getSubtle();
  if (!envelope.dhPub || typeof envelope.n !== 'number') {
    throw new Error('Malformed v3 ratchet header.');
  }

  const ciphertextBytes = base64ToBytes(envelope.ciphertext);
  const n = envelope.n;
  const pn = envelope.pn || 0;
  let signatureVerified = false;

  if (options.senderPublicKey?.signJwk) {
    if (!envelope.sig) {
      throw new Error('Missing sender ECDSA signature on ratchet message.');
    }
    const transcript = await buildRatchetTranscript(
      options.aad,
      envelope.iv,
      envelope.dhPub,
      n,
      pn,
      ciphertextBytes
    );
    const verifyKey = await subtle.importKey(
      'jwk',
      options.senderPublicKey.signJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    signatureVerified = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      toArrayBuffer(base64ToBytes(envelope.sig)),
      transcript
    );
    if (!signatureVerified) {
      throw new Error('ECDSA signature verification failed on ratchet message.');
    }
  }

  const next: RatchetSessionState = {
    ...state,
    skippedKeys: { ...state.skippedKeys },
  };
  const incomingDhThumb = dhThumbprint(envelope.dhPub);
  const skipKeyId = `${incomingDhThumb}:${n}`;
  let messageKey: Uint8Array | null = null;

  if (next.skippedKeys[skipKeyId]) {
    messageKey = base64ToBytes(next.skippedKeys[skipKeyId]);
    delete next.skippedKeys[skipKeyId];
  } else {
    if (incomingDhThumb !== dhThumbprint(next.peerDhPub)) {
      await skipMessageKeys(next, pn);
      await performDhRatchetStep(next, envelope.dhPub);
    }
    await skipMessageKeys(next, n);
    if (!next.recvChainKeyB64) {
      throw new Error('Receive chain uninitialized.');
    }
    const [nextRecvCk, mk] = await kdfCk(base64ToBytes(next.recvChainKeyB64));
    next.recvChainKeyB64 = bytesToBase64(nextRecvCk);
    next.recvN += 1;
    messageKey = mk;
  }

  try {
    const fullAad = `${options.aad}|${incomingDhThumb}|${n}|${pn}`;
    const aesKey = await subtle.importKey('raw', toArrayBuffer(messageKey), 'AES-GCM', false, [
      'decrypt',
    ]);
    const ptBytes = new Uint8Array(
      await subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: toArrayBuffer(base64ToBytes(envelope.iv)),
          additionalData: toArrayBuffer(TEXT_ENCODER.encode(fullAad)),
          tagLength: 128,
        },
        aesKey,
        toArrayBuffer(ciphertextBytes)
      )
    );
    return {
      data: JSON.parse(TEXT_DECODER.decode(ptBytes)) as T,
      nextState: next,
      signatureVerified,
    };
  } finally {
    messageKey?.fill(0);
  }
}
