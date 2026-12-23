const FRAME_MAGIC = 0xe2;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

let cachedMediaWorker: Worker | null = null;
let mediaWorkerFailed = false;

export function supportsScriptTransformE2ee(): boolean {
  if (mediaWorkerFailed) return false;
  if (
    typeof window === 'undefined' ||
    typeof Worker === 'undefined' ||
    typeof RTCRtpSender === 'undefined' ||
    typeof RTCRtpReceiver === 'undefined'
  ) {
    return false;
  }
  const hasCtor = typeof (globalThis as { RTCRtpScriptTransform?: unknown }).RTCRtpScriptTransform === 'function';
  return hasCtor && 'transform' in RTCRtpSender.prototype && 'transform' in RTCRtpReceiver.prototype;
}

export function supportsLegacyEncodedStreamsE2ee(): boolean {
  if (
    typeof RTCRtpSender === 'undefined' ||
    typeof RTCRtpReceiver === 'undefined' ||
    typeof TransformStream === 'undefined'
  ) {
    return false;
  }
  const sProto = RTCRtpSender.prototype as unknown as { createEncodedStreams?: unknown };
  const rProto = RTCRtpReceiver.prototype as unknown as { createEncodedStreams?: unknown };
  return (
    typeof sProto.createEncodedStreams === 'function' &&
    typeof rProto.createEncodedStreams === 'function'
  );
}

export function supportsEncodedFrameE2ee(): boolean {
  return supportsScriptTransformE2ee() || supportsLegacyEncodedStreamsE2ee();
}

export function getOrCreateMediaE2eeWorker(): Worker | null {
  if (!supportsScriptTransformE2ee()) return null;
  if (cachedMediaWorker) return cachedMediaWorker;
  try {
    const workerUrl = new URL('e2ee-media-worker.js', document.baseURI).href;
    cachedMediaWorker = new Worker(workerUrl);
    cachedMediaWorker.onerror = () => {
      mediaWorkerFailed = true;
      cachedMediaWorker?.terminate();
      cachedMediaWorker = null;
    };
    return cachedMediaWorker;
  } catch {
    mediaWorkerFailed = true;
    return null;
  }
}

export function configureMediaWorkerCall(
  callId: string,
  mode: 'pending' | 'encrypted' | 'bypass',
  frameKeyRaw?: Uint8Array | null
): void {
  const worker = getOrCreateMediaE2eeWorker();
  if (!worker || !callId) return;
  worker.postMessage({
    type: 'config',
    callId,
    mode,
    frameKeyRaw: frameKeyRaw ? new Uint8Array(frameKeyRaw) : null,
  });
}

export function clearMediaWorkerCall(callId: string | null): void {
  if (!callId || !cachedMediaWorker) return;
  cachedMediaWorker.postMessage({ type: 'clear', callId });
}

export function attachSenderScriptTransform(
  sender: RTCRtpSender,
  callId: string,
  directionTag: number,
  kind: 'audio' | 'video'
): boolean {
  const worker = getOrCreateMediaE2eeWorker();
  const TransformCtor = (
    globalThis as unknown as {
      RTCRtpScriptTransform?: new (worker: Worker, options: Record<string, unknown>) => unknown;
    }
  ).RTCRtpScriptTransform;
  if (!worker || typeof TransformCtor !== 'function') return false;
  try {
    (sender as unknown as { transform?: unknown }).transform = new TransformCtor(worker, {
      callId,
      role: 'sender',
      directionTag,
      kind,
    });
    return true;
  } catch {
    return false;
  }
}

export function attachReceiverScriptTransform(
  receiver: RTCRtpReceiver,
  callId: string,
  expectedDirectionTag: number,
  kind: 'audio' | 'video'
): boolean {
  const worker = getOrCreateMediaE2eeWorker();
  const TransformCtor = (
    globalThis as unknown as {
      RTCRtpScriptTransform?: new (worker: Worker, options: Record<string, unknown>) => unknown;
    }
  ).RTCRtpScriptTransform;
  if (!worker || typeof TransformCtor !== 'function') return false;
  try {
    (receiver as unknown as { transform?: unknown }).transform = new TransformCtor(worker, {
      callId,
      role: 'receiver',
      directionTag: expectedDirectionTag,
      kind,
    });
    return true;
  } catch {
    return false;
  }
}

export function getUnencryptedPrefixLength(kind: 'audio' | 'video', frameType?: string): number {
  if (kind === 'audio') return 1;
  return frameType === 'key' ? 10 : 3;
}

function buildFrameIv(directionTag: number, counter: number): Uint8Array {
  const iv = new Uint8Array(12);
  const view = new DataView(iv.buffer);
  view.setUint32(0, directionTag >>> 0, false);
  const hi = Math.floor(counter / 0x100000000);
  const lo = counter >>> 0;
  view.setUint32(4, hi, false);
  view.setUint32(8, lo, false);
  return iv;
}

export async function encryptEncodedFrameBytes(
  data: Uint8Array,
  frameKey: CryptoKey,
  directionTag: number,
  counter: number,
  kind: 'audio' | 'video',
  frameType?: string
): Promise<ArrayBuffer> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('SubtleCrypto unavailable for frame E2EE.');
  }
  const prefixLen = Math.min(data.byteLength, getUnencryptedPrefixLength(kind, frameType));
  const header = data.subarray(0, prefixLen);
  const payload = data.subarray(prefixLen);
  const iv = buildFrameIv(directionTag, counter);

  const ct = new Uint8Array(
    await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(header),
        tagLength: 128,
      },
      frameKey,
      toArrayBuffer(payload)
    )
  );

  // Layout: [header] [ciphertext + 16B GCM tag] [8B counter] [1B magic 0xE2]
  const out = new Uint8Array(prefixLen + ct.byteLength + 9);
  out.set(header, 0);
  out.set(ct, prefixLen);
  out.set(iv.subarray(4, 12), prefixLen + ct.byteLength);
  out[out.byteLength - 1] = FRAME_MAGIC;
  return out.buffer;
}

export async function decryptEncodedFrameBytes(
  data: Uint8Array,
  frameKey: CryptoKey,
  expectedDirectionTag: number,
  kind: 'audio' | 'video',
  frameType?: string
): Promise<ArrayBuffer> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('SubtleCrypto unavailable for frame E2EE.');
  }
  // Minimum overhead: 16B GCM tag + 8B counter + 1B magic = 25 bytes
  if (data.byteLength < 25 || data[data.byteLength - 1] !== FRAME_MAGIC) {
    throw new Error('Unencrypted or malformed E2EE media frame rejected.');
  }

  const ctEnd = data.byteLength - 9;
  const maxBodyLen = ctEnd - 16;
  const prefixLen = Math.min(maxBodyLen, getUnencryptedPrefixLength(kind, frameType));
  if (prefixLen < 0) {
    throw new Error('Corrupt frame header.');
  }

  const header = data.subarray(0, prefixLen);
  const ct = data.subarray(prefixLen, ctEnd);
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(0, expectedDirectionTag >>> 0, false);
  iv.set(data.subarray(ctEnd, ctEnd + 8), 4);

  const plaintext = new Uint8Array(
    await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(header),
        tagLength: 128,
      },
      frameKey,
      toArrayBuffer(ct)
    )
  );

  const out = new Uint8Array(prefixLen + plaintext.byteLength);
  out.set(header, 0);
  out.set(plaintext, prefixLen);
  return out.buffer;
}

interface EncodedFrameLike {
  data: ArrayBuffer;
  type?: string;
}

interface EncodedStreamsPair {
  readable: ReadableStream<EncodedFrameLike>;
  writable: WritableStream<EncodedFrameLike>;
}

export interface MediaFrameCipherBox {
  mode: 'pending' | 'encrypted' | 'bypass';
  frameKey: CryptoKey | null;
}

export function attachSenderFrameEncryption(
  sender: RTCRtpSender,
  box: MediaFrameCipherBox,
  directionTag: number,
  kind: 'audio' | 'video'
): boolean {
  const s = sender as unknown as { createEncodedStreams?: () => EncodedStreamsPair };
  if (typeof s.createEncodedStreams !== 'function') return false;
  try {
    const streams = s.createEncodedStreams();
    let counter = 1;
    const transformer = new TransformStream<EncodedFrameLike, EncodedFrameLike>({
      async transform(frame, controller) {
        if (!frame?.data || frame.data.byteLength === 0) {
          controller.enqueue(frame);
          return;
        }
        if (box.mode === 'bypass') {
          controller.enqueue(frame);
          return;
        }
        if (box.mode !== 'encrypted' || !box.frameKey) {
          return;
        }
        try {
          frame.data = await encryptEncodedFrameBytes(
            new Uint8Array(frame.data),
            box.frameKey,
            directionTag,
            counter++,
            kind,
            frame.type
          );
          controller.enqueue(frame);
        } catch {
          // Drop failed frame rather than transmitting unencrypted
        }
      },
    });
    void streams.readable.pipeThrough(transformer).pipeTo(streams.writable).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

export function attachReceiverFrameDecryption(
  receiver: RTCRtpReceiver,
  box: MediaFrameCipherBox,
  expectedDirectionTag: number,
  kind: 'audio' | 'video'
): boolean {
  const r = receiver as unknown as { createEncodedStreams?: () => EncodedStreamsPair };
  if (typeof r.createEncodedStreams !== 'function') return false;
  try {
    const streams = r.createEncodedStreams();
    const transformer = new TransformStream<EncodedFrameLike, EncodedFrameLike>({
      async transform(frame, controller) {
        if (!frame?.data || frame.data.byteLength === 0) {
          controller.enqueue(frame);
          return;
        }
        if (box.mode === 'bypass') {
          controller.enqueue(frame);
          return;
        }
        if (box.mode !== 'encrypted' || !box.frameKey) {
          return;
        }
        try {
          frame.data = await decryptEncodedFrameBytes(
            new Uint8Array(frame.data),
            box.frameKey,
            expectedDirectionTag,
            kind,
            frame.type
          );
          controller.enqueue(frame);
        } catch {
          // Reject tampered or unencrypted frames cleanly
        }
      },
    });
    void streams.readable.pipeThrough(transformer).pipeTo(streams.writable).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}
