import { deriveCallSessionKeys, generateCallEphemeralKeyPair } from './e2ee-crypto';
import { decryptEncodedFrameBytes, encryptEncodedFrameBytes } from './e2ee-media';

describe('WebRTC Per-Frame AES-256-GCM Media Encryption', () => {
  it('encrypts & authenticates audio and video RTP payloads while preserving packet headers', async () => {
    const caller = await generateCallEphemeralKeyPair();
    const callee = await generateCallEphemeralKeyPair();

    const callerKeys = await deriveCallSessionKeys(caller.privJwk, callee.pubJwk, 'call-42');
    const calleeKeys = await deriveCallSessionKeys(callee.privJwk, caller.pubJwk, 'call-42');

    expect(callerKeys.sasCode).toBe(calleeKeys.sasCode);
    expect(callerKeys.sasCode).toMatch(/^\d{3} \d{3}$/);

    // Video keyframe: first 10 bytes preserved as unencrypted header, payload encrypted
    const videoFrame = new Uint8Array(64);
    for (let i = 0; i < videoFrame.length; i += 1) videoFrame[i] = i + 1;

    const encVideo = new Uint8Array(
      await encryptEncodedFrameBytes(videoFrame, callerKeys.frameKey, 1, 7, 'video', 'key')
    );
    expect(encVideo.subarray(0, 10)).toEqual(videoFrame.subarray(0, 10));
    expect(encVideo.subarray(10, 64)).not.toEqual(videoFrame.subarray(10, 64));

    const decVideo = new Uint8Array(
      await decryptEncodedFrameBytes(encVideo, calleeKeys.frameKey, 1, 'video', 'key')
    );
    expect(decVideo).toEqual(videoFrame);

    // Tampering with a single ciphertext byte fails GCM verification
    const tampered = new Uint8Array(encVideo);
    tampered[20] ^= 0xff;
    await expect(
      decryptEncodedFrameBytes(tampered, calleeKeys.frameKey, 1, 'video', 'key')
    ).rejects.toThrow();

    // Unencrypted spoofed packet injection fails magic/GCM check
    await expect(
      decryptEncodedFrameBytes(videoFrame, calleeKeys.frameKey, 1, 'video', 'key')
    ).rejects.toThrow();

    // Wrong direction tag fails IV/tag verification (prevents reflection attacks)
    await expect(
      decryptEncodedFrameBytes(encVideo, calleeKeys.frameKey, 2, 'video', 'key')
    ).rejects.toThrow();
  });
});
