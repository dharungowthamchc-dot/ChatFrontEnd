/* W3C WebRTC Encoded Transform Worker for WhatsChat AES-256-GCM Per-Frame E2EE */
const FRAME_MAGIC = 0xe2;
const callConfigs = new Map();

function getUnencryptedPrefixLength(kind, frameType) {
  if (kind === 'audio') return 1;
  return frameType === 'key' ? 10 : 3;
}

function buildFrameIv(directionTag, counter) {
  const iv = new Uint8Array(12);
  const view = new DataView(iv.buffer);
  view.setUint32(0, directionTag >>> 0, false);
  const hi = Math.floor(counter / 0x100000000);
  const lo = counter >>> 0;
  view.setUint32(4, hi, false);
  view.setUint32(8, lo, false);
  return iv;
}

async function encryptFrame(data, frameKey, directionTag, counter, kind, frameType) {
  const prefixLen = Math.min(data.byteLength, getUnencryptedPrefixLength(kind, frameType));
  const header = data.subarray(0, prefixLen);
  const payload = data.subarray(prefixLen);
  const iv = buildFrameIv(directionTag, counter);

  const ct = new Uint8Array(
    await self.crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: header,
        tagLength: 128,
      },
      frameKey,
      payload
    )
  );

  const out = new Uint8Array(prefixLen + ct.byteLength + 9);
  out.set(header, 0);
  out.set(ct, prefixLen);
  out.set(iv.subarray(4, 12), prefixLen + ct.byteLength);
  out[out.byteLength - 1] = FRAME_MAGIC;
  return out.buffer;
}

async function decryptFrame(data, frameKey, expectedDirectionTag, kind, frameType) {
  if (data.byteLength < 25 || data[data.byteLength - 1] !== FRAME_MAGIC) {
    throw new Error('Unencrypted or invalid E2EE media frame.');
  }
  const ctEnd = data.byteLength - 9;
  const maxBodyLen = ctEnd - 16;
  const prefixLen = Math.min(maxBodyLen, getUnencryptedPrefixLength(kind, frameType));
  if (prefixLen < 0) {
    throw new Error('Invalid frame prefix.');
  }

  const header = data.subarray(0, prefixLen);
  const ct = data.subarray(prefixLen, ctEnd);
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(0, expectedDirectionTag >>> 0, false);
  iv.set(data.subarray(ctEnd, ctEnd + 8), 4);

  const plaintext = new Uint8Array(
    await self.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: header,
        tagLength: 128,
      },
      frameKey,
      ct
    )
  );

  const out = new Uint8Array(prefixLen + plaintext.byteLength);
  out.set(header, 0);
  out.set(plaintext, prefixLen);
  return out.buffer;
}

self.onmessage = (event) => {
  const msg = event.data || {};
  const callId = String(msg.callId || '');
  if (!callId) return;

  if (msg.type === 'clear') {
    callConfigs.delete(callId);
    return;
  }

  if (msg.type === 'config') {
    const mode = msg.mode || 'bypass';
    const existing = callConfigs.get(callId) || { mode: 'bypass', frameKey: null, keyPromise: null };
    existing.mode = mode;

    if (mode === 'encrypted' && msg.frameKeyRaw) {
      const rawBytes = msg.frameKeyRaw instanceof Uint8Array
        ? msg.frameKeyRaw
        : new Uint8Array(msg.frameKeyRaw);
      existing.keyPromise = self.crypto.subtle
        .importKey('raw', rawBytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
        .then((key) => {
          existing.frameKey = key;
          existing.keyPromise = null;
          return key;
        })
        .catch(() => {
          existing.frameKey = null;
          existing.keyPromise = null;
          existing.mode = 'bypass';
          return null;
        });
    } else if (mode !== 'encrypted') {
      existing.frameKey = null;
      existing.keyPromise = null;
    }

    callConfigs.set(callId, existing);
  }
};

self.onrtctransform = (event) => {
  const transformer = event.transformer;
  const options = (transformer && transformer.options) || {};
  const callId = String(options.callId || '');
  const role = options.role === 'receiver' ? 'receiver' : 'sender';
  const directionTag = Number(options.directionTag || 1);
  const kind = options.kind === 'audio' ? 'audio' : 'video';
  let counter = 1;

  const stream = new TransformStream({
    async transform(frame, controller) {
      if (!frame || !frame.data || frame.data.byteLength === 0) {
        controller.enqueue(frame);
        return;
      }

      const cfg = callConfigs.get(callId);
      if (!cfg || cfg.mode === 'bypass') {
        controller.enqueue(frame);
        return;
      }

      if (cfg.keyPromise) {
        await cfg.keyPromise;
      }

      if (cfg.mode === 'bypass') {
        controller.enqueue(frame);
        return;
      }
      if (cfg.mode !== 'encrypted' || !cfg.frameKey) {
        return;
      }

      try {
        const bytes = new Uint8Array(frame.data);
        if (role === 'sender') {
          frame.data = await encryptFrame(
            bytes,
            cfg.frameKey,
            directionTag,
            counter++,
            kind,
            frame.type
          );
        } else {
          frame.data = await decryptFrame(
            bytes,
            cfg.frameKey,
            directionTag,
            kind,
            frame.type
          );
        }
        controller.enqueue(frame);
      } catch {
        // Drop tampered or undecryptable frame cleanly
      }
    },
  });

  void transformer.readable
    .pipeThrough(stream)
    .pipeTo(transformer.writable)
    .catch(() => undefined);
};
