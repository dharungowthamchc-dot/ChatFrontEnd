export interface E2eeSignedPreKey {
  keyId: string;
  encJwk: JsonWebKey;
  sig: string;
}

export interface E2eePublicKeyBundle {
  v: number;
  alg: string;
  encJwk: JsonWebKey;
  signJwk: JsonWebKey;
  fingerprint: string;
  signedPreKey?: E2eeSignedPreKey | null;
  retiredSignKeys?: Array<{ fingerprint: string; signJwk: JsonWebKey }>;
  updatedAt: string;
}

export interface E2eePrivateKeyBundle {
  encJwk: JsonWebKey;
  signJwk: JsonWebKey;
  fingerprint: string;
  spkKeyId?: string;
  spkEncJwk?: JsonWebKey;
}

export interface E2eeEncryptedBackup {
  v: number;
  kdf: string;
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
  fingerprint?: string | null;
  updatedAt?: string;
}

export interface E2eeWrappedKey {
  iv: string;
  ct: string;
}

export interface E2eeEnvelope {
  v: number;
  alg: string;
  epk?: JsonWebKey;
  iv: string;
  ciphertext: string;
  wrappedKeys?: Record<string, E2eeWrappedKey>;
  dhPub?: JsonWebKey;
  n?: number;
  pn?: number;
  ekPub?: JsonWebKey;
  spkId?: string | null;
  senderFingerprint?: string | null;
  sig?: string | null;
}

export interface DecryptedMessagePayload<TAttachment = unknown, TReply = unknown> {
  text: string;
  type: 'text' | 'image' | 'audio' | 'video' | 'file';
  attachment: TAttachment | null;
  replyTo: TReply | null;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const BACKUP_PBKDF2_ITERATIONS = 310000;
const WRAP_HKDF_INFO = 'whatschat-e2ee-dek-wrap-v2';
const BACKUP_AAD = 'whatschat-e2ee-backup-v2';
const E2EE_ALG = 'ECDH-P256+HKDF-SHA256+AES-256-GCM+ECDSA-P256';

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto SubtleCrypto requires a secure HTTPS or localhost context.');
  }
  return subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function computeFingerprint(encPubJwk: JsonWebKey, signPubJwk: JsonWebKey): Promise<string> {
  const subtle = getSubtle();
  const canonical = `${encPubJwk.x || ''}.${encPubJwk.y || ''}|${signPubJwk.x || ''}.${signPubJwk.y || ''}`;
  const digest = new Uint8Array(await subtle.digest('SHA-256', toArrayBuffer(TEXT_ENCODER.encode(canonical))));
  return bytesToHex(digest.subarray(0, 16)).toUpperCase();
}

export function formatFingerprintBlocks(hex: string): string {
  return hex.replace(/(.{4})(?=.)/g, '$1 ');
}

export async function generateIdentityKeyBundle(): Promise<{
  publicKey: E2eePublicKeyBundle;
  privateKeys: E2eePrivateKeyBundle;
}> {
  const subtle = getSubtle();
  const [encPair, signPair, spkPair] = await Promise.all([
    subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits', 'deriveKey']),
    subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']),
    subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
  ]);

  const [encPubJwk, encPrivJwk, signPubJwk, signPrivJwk, spkPubJwk, spkPrivJwk] = await Promise.all([
    subtle.exportKey('jwk', encPair.publicKey),
    subtle.exportKey('jwk', encPair.privateKey),
    subtle.exportKey('jwk', signPair.publicKey),
    subtle.exportKey('jwk', signPair.privateKey),
    subtle.exportKey('jwk', spkPair.publicKey),
    subtle.exportKey('jwk', spkPair.privateKey),
  ]);

  const fingerprint = await computeFingerprint(encPubJwk, signPubJwk);
  const spkKeyId = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(8)));
  const spkTranscript = TEXT_ENCODER.encode(`whatschat-spk-v3|${spkKeyId}|${spkPubJwk.x || ''}.${spkPubJwk.y || ''}`);
  const spkSigBytes = new Uint8Array(
    await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signPair.privateKey, toArrayBuffer(spkTranscript))
  );

  return {
    publicKey: {
      v: 3,
      alg: 'X3DH+ECDH-P256+ECDSA-P256',
      encJwk: encPubJwk,
      signJwk: signPubJwk,
      fingerprint,
      signedPreKey: {
        keyId: spkKeyId,
        encJwk: spkPubJwk,
        sig: bytesToBase64(spkSigBytes),
      },
      updatedAt: new Date().toISOString(),
    },
    privateKeys: {
      encJwk: encPrivJwk,
      signJwk: signPrivJwk,
      fingerprint,
      spkKeyId,
      spkEncJwk: spkPrivJwk,
    },
  };
}

export async function createSignedPreKey(signPrivJwk: JsonWebKey): Promise<{
  signedPreKey: E2eeSignedPreKey;
  spkKeyId: string;
  spkEncJwk: JsonWebKey;
}> {
  const subtle = getSubtle();
  const [spkPair, signKey] = await Promise.all([
    subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
    subtle.importKey('jwk', signPrivJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
  ]);
  const [spkPubJwk, spkPrivJwk] = await Promise.all([
    subtle.exportKey('jwk', spkPair.publicKey),
    subtle.exportKey('jwk', spkPair.privateKey),
  ]);
  const spkKeyId = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(8)));
  const spkTranscript = TEXT_ENCODER.encode(
    `whatschat-spk-v3|${spkKeyId}|${spkPubJwk.x || ''}.${spkPubJwk.y || ''}`
  );
  const spkSigBytes = new Uint8Array(
    await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKey, toArrayBuffer(spkTranscript))
  );
  return {
    spkKeyId,
    spkEncJwk: spkPrivJwk,
    signedPreKey: {
      keyId: spkKeyId,
      encJwk: spkPubJwk,
      sig: bytesToBase64(spkSigBytes),
    },
  };
}

export async function verifySignedPreKey(
  signPubJwk: JsonWebKey,
  spk: E2eeSignedPreKey | null | undefined
): Promise<boolean> {
  if (!spk?.keyId || !spk.encJwk || !spk.sig) return false;
  try {
    const subtle = getSubtle();
    const verifyKey = await subtle.importKey(
      'jwk',
      signPubJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const spkTranscript = TEXT_ENCODER.encode(
      `whatschat-spk-v3|${spk.keyId}|${spk.encJwk.x || ''}.${spk.encJwk.y || ''}`
    );
    return await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      toArrayBuffer(base64ToBytes(spk.sig)),
      toArrayBuffer(spkTranscript)
    );
  } catch {
    return false;
  }
}

export async function generateCallEphemeralKeyPair(): Promise<{
  pubJwk: JsonWebKey;
  privJwk: JsonWebKey;
}> {
  const subtle = getSubtle();
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const [pubJwk, privJwk] = await Promise.all([
    subtle.exportKey('jwk', pair.publicKey),
    subtle.exportKey('jwk', pair.privateKey),
  ]);
  return { pubJwk, privJwk };
}

export async function deriveCallSessionKeys(
  localCallPrivJwk: JsonWebKey,
  peerCallPubJwk: JsonWebKey,
  callId: string
): Promise<{ frameKey: CryptoKey; frameKeyRaw: Uint8Array; sasCode: string }> {
  const subtle = getSubtle();
  const [privKey, pubKey] = await Promise.all([
    subtle.importKey('jwk', localCallPrivJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
    subtle.importKey('jwk', peerCallPubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []),
  ]);
  const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: pubKey }, privKey, 256);
  const hkdf = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const salt = toArrayBuffer(TEXT_ENCODER.encode(callId));

  const [frameKeyBits, sasRaw] = await Promise.all([
    subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: toArrayBuffer(TEXT_ENCODER.encode('whatschat-call-frame-aes256gcm-v3')),
      },
      hkdf,
      256
    ),
    subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: toArrayBuffer(TEXT_ENCODER.encode('whatschat-call-sas-v3')),
      },
      hkdf,
      64
    ),
  ]);
  const frameKeyRaw = new Uint8Array(frameKeyBits);
  const frameKey = await subtle.importKey(
    'raw',
    frameKeyBits,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  const bytes = new Uint8Array(sasRaw);
  const num = ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
  const code = String(num % 1000000).padStart(6, '0');
  return { frameKey, frameKeyRaw, sasCode: `${code.slice(0, 3)} ${code.slice(3)}` };
}

async function digestIteratedKeyMaterial(pub: E2eePublicKeyBundle): Promise<string> {
  const subtle = getSubtle();
  let buf = toArrayBuffer(
    TEXT_ENCODER.encode(
      `${pub.encJwk.x || ''}|${pub.encJwk.y || ''}|${pub.signJwk.x || ''}|${pub.signJwk.y || ''}`
    )
  );
  for (let i = 0; i < 64; i += 1) {
    buf = await subtle.digest('SHA-256', buf);
  }
  return bytesToHex(new Uint8Array(buf));
}

export async function deriveSafetyNumber(
  pubA: E2eePublicKeyBundle,
  pubB: E2eePublicKeyBundle
): Promise<string> {
  const subtle = getSubtle();
  const [hashA, hashB] = await Promise.all([
    digestIteratedKeyMaterial(pubA),
    digestIteratedKeyMaterial(pubB),
  ]);
  const combined = [hashA, hashB].sort().join(':');
  let blockA = new Uint8Array(await subtle.digest('SHA-256', toArrayBuffer(TEXT_ENCODER.encode(combined))));
  let blockB = new Uint8Array(
    await subtle.digest('SHA-256', toArrayBuffer(TEXT_ENCODER.encode(`${combined}:2`)))
  );
  const pool = new Uint8Array(64);
  pool.set(blockA, 0);
  pool.set(blockB, 32);

  const groups: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const offset = i * 5;
    const val =
      ((pool[offset] << 24) >>> 0) +
      (pool[offset + 1] << 16) +
      (pool[offset + 2] << 8) +
      pool[offset + 3] +
      pool[offset + 4];
    groups.push(String(val % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}

export async function deriveCallSecurityCode(
  localEncPrivJwk: JsonWebKey,
  peerEncPubJwk: JsonWebKey,
  callId: string
): Promise<string> {
  const subtle = getSubtle();
  const [privKey, pubKey] = await Promise.all([
    subtle.importKey('jwk', localEncPrivJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
    subtle.importKey('jwk', peerEncPubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []),
  ]);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: pubKey }, privKey, 256);
  const hkdf = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits']);
  const derived = new Uint8Array(
    await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(TEXT_ENCODER.encode(callId)),
        info: toArrayBuffer(TEXT_ENCODER.encode('whatschat-call-sas-v2')),
      },
      hkdf,
      64
    )
  );
  const num = ((derived[0] << 24) >>> 0) + (derived[1] << 16) + (derived[2] << 8) + derived[3];
  const code = String(num % 1000000).padStart(6, '0');
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

async function deriveWrapKeyFromEcdh(
  epkPrivateKey: CryptoKey,
  targetPublicJwk: JsonWebKey,
  targetUserId: string,
  usages: KeyUsage[]
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const targetPub = await subtle.importKey(
    'jwk',
    targetPublicJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: targetPub }, epkPrivateKey, 256);
  const hkdfKey = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(TEXT_ENCODER.encode(targetUserId)),
      info: toArrayBuffer(TEXT_ENCODER.encode(WRAP_HKDF_INFO)),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
}

async function deriveUnwrapKeyFromEcdh(
  viewerEncPrivJwk: JsonWebKey,
  epkPubJwk: JsonWebKey,
  viewerUserId: string
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const [viewerPriv, epkPub] = await Promise.all([
    subtle.importKey('jwk', viewerEncPrivJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
    subtle.importKey('jwk', epkPubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []),
  ]);
  const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: epkPub }, viewerPriv, 256);
  const hkdfKey = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(TEXT_ENCODER.encode(viewerUserId)),
      info: toArrayBuffer(TEXT_ENCODER.encode(WRAP_HKDF_INFO)),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
}

async function buildSignatureTranscript(
  aadString: string,
  ivB64: string,
  epkPubJwk: JsonWebKey,
  ciphertextBytes: Uint8Array
): Promise<ArrayBuffer> {
  const subtle = getSubtle();
  const ctDigest = new Uint8Array(await subtle.digest('SHA-256', toArrayBuffer(ciphertextBytes)));
  const transcript = `${aadString}|${ivB64}|${epkPubJwk.x || ''}.${epkPubJwk.y || ''}|${bytesToBase64(ctDigest)}`;
  return toArrayBuffer(TEXT_ENCODER.encode(transcript));
}

export async function encryptE2eeEnvelope(
  payload: unknown,
  options: {
    senderId: string;
    senderPrivateKeys: E2eePrivateKeyBundle;
    senderPublicKey: E2eePublicKeyBundle;
    recipientId: string;
    recipientPublicKey: E2eePublicKeyBundle;
    aad: string;
  }
): Promise<E2eeEnvelope> {
  const subtle = getSubtle();
  const plaintextBytes = TEXT_ENCODER.encode(JSON.stringify(payload));
  const aadBytes = toArrayBuffer(TEXT_ENCODER.encode(options.aad));

  const dekBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const ivBytes = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const contentKey = await subtle.importKey('raw', toArrayBuffer(dekBytes), 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(ivBytes), additionalData: aadBytes, tagLength: 128 },
      contentKey,
      toArrayBuffer(plaintextBytes)
    )
  );

  const epkPair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const epkPubJwk = await subtle.exportKey('jwk', epkPair.publicKey);

  const recipients: Array<{ userId: string; encJwk: JsonWebKey }> = [
    { userId: options.senderId, encJwk: options.senderPublicKey.encJwk },
  ];
  if (options.recipientId !== options.senderId) {
    recipients.push({ userId: options.recipientId, encJwk: options.recipientPublicKey.encJwk });
  }

  const wrappedKeys: Record<string, E2eeWrappedKey> = {};
  for (const target of recipients) {
    const wrapKey = await deriveWrapKeyFromEcdh(epkPair.privateKey, target.encJwk, target.userId, ['encrypt']);
    const wrapIv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const wrapAad = toArrayBuffer(TEXT_ENCODER.encode(`${options.aad}|${target.userId}`));
    const wrapped = new Uint8Array(
      await subtle.encrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(wrapIv), additionalData: wrapAad, tagLength: 128 },
        wrapKey,
        toArrayBuffer(dekBytes)
      )
    );
    wrappedKeys[target.userId] = {
      iv: bytesToBase64(wrapIv),
      ct: bytesToBase64(wrapped),
    };
  }

  const ivB64 = bytesToBase64(ivBytes);
  const transcript = await buildSignatureTranscript(options.aad, ivB64, epkPubJwk, ciphertext);
  const signingKey = await subtle.importKey(
    'jwk',
    options.senderPrivateKeys.signJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const sigBytes = new Uint8Array(
    await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, transcript)
  );

  return {
    v: 2,
    alg: E2EE_ALG,
    epk: epkPubJwk,
    iv: ivB64,
    ciphertext: bytesToBase64(ciphertext),
    wrappedKeys,
    senderFingerprint: options.senderPublicKey.fingerprint,
    sig: bytesToBase64(sigBytes),
  };
}

export async function decryptE2eeEnvelope<T = DecryptedMessagePayload>(
  envelope: E2eeEnvelope,
  options: {
    viewerUserId: string;
    viewerPrivateKeys: E2eePrivateKeyBundle;
    senderPublicKey: E2eePublicKeyBundle | null;
    aad: string;
  }
): Promise<{ data: T; signatureVerified: boolean }> {
  const subtle = getSubtle();
  if (!envelope.epk) {
    throw new Error('Missing ephemeral key on encrypted envelope.');
  }
  const epk = envelope.epk;
  const ciphertextBytes = base64ToBytes(envelope.ciphertext);
  let signatureVerified = false;

  if (options.senderPublicKey?.signJwk) {
    if (!envelope.sig) {
      throw new Error('Missing sender signature on encrypted message.');
    }
    const transcript = await buildSignatureTranscript(
      options.aad,
      envelope.iv,
      epk,
      ciphertextBytes
    );
    const verifyKey = await subtle.importKey(
      'jwk',
      options.senderPublicKey.signJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const sigBytes = base64ToBytes(envelope.sig);
    signatureVerified = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      toArrayBuffer(sigBytes),
      transcript
    );
    if (!signatureVerified) {
      throw new Error('Sender ECDSA signature verification failed.');
    }
  }

  const wrapped = envelope.wrappedKeys?.[options.viewerUserId];
  if (!wrapped) {
    throw new Error('No key wrap available for this account.');
  }

  const unwrapKey = await deriveUnwrapKeyFromEcdh(
    options.viewerPrivateKeys.encJwk,
    epk,
    options.viewerUserId
  );
  const wrapAad = toArrayBuffer(TEXT_ENCODER.encode(`${options.aad}|${options.viewerUserId}`));
  const dekBytes = new Uint8Array(
    await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(base64ToBytes(wrapped.iv)),
        additionalData: wrapAad,
        tagLength: 128,
      },
      unwrapKey,
      toArrayBuffer(base64ToBytes(wrapped.ct))
    )
  );

  const contentKey = await subtle.importKey('raw', toArrayBuffer(dekBytes), 'AES-GCM', false, ['decrypt']);
  const ivBytes = base64ToBytes(envelope.iv);
  const aadBytes = toArrayBuffer(TEXT_ENCODER.encode(options.aad));
  const plaintextBytes = new Uint8Array(
    await subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(ivBytes), additionalData: aadBytes, tagLength: 128 },
      contentKey,
      toArrayBuffer(ciphertextBytes)
    )
  );

  return {
    data: JSON.parse(TEXT_DECODER.decode(plaintextBytes)) as T,
    signatureVerified,
  };
}

async function deriveBackupAesKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usages: KeyUsage[]
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const baseKey = await subtle.importKey(
    'raw',
    toArrayBuffer(TEXT_ENCODER.encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBuffer(salt),
      iterations,
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
}

export async function encryptKeyBackup(
  privateKeys: E2eePrivateKeyBundle,
  passphrase: string
): Promise<E2eeEncryptedBackup> {
  const subtle = getSubtle();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const kek = await deriveBackupAesKey(passphrase, salt, BACKUP_PBKDF2_ITERATIONS, ['encrypt']);
  const ct = new Uint8Array(
    await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(TEXT_ENCODER.encode(BACKUP_AAD)),
        tagLength: 128,
      },
      kek,
      toArrayBuffer(TEXT_ENCODER.encode(JSON.stringify(privateKeys)))
    )
  );

  return {
    v: 2,
    kdf: 'PBKDF2-SHA-256',
    iterations: BACKUP_PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ct),
    fingerprint: privateKeys.fingerprint,
    updatedAt: new Date().toISOString(),
  };
}

export async function decryptKeyBackup(
  backup: E2eeEncryptedBackup,
  passphrase: string
): Promise<E2eePrivateKeyBundle> {
  const subtle = getSubtle();
  const salt = base64ToBytes(backup.salt);
  const iv = base64ToBytes(backup.iv);
  const kek = await deriveBackupAesKey(
    passphrase,
    salt,
    backup.iterations || BACKUP_PBKDF2_ITERATIONS,
    ['decrypt']
  );
  const pt = new Uint8Array(
    await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(TEXT_ENCODER.encode(BACKUP_AAD)),
        tagLength: 128,
      },
      kek,
      toArrayBuffer(base64ToBytes(backup.ciphertext))
    )
  );
  return JSON.parse(TEXT_DECODER.decode(pt)) as E2eePrivateKeyBundle;
}
