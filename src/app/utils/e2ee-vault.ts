const VAULT_DB_NAME = 'whatschat_e2ee_vault_v1';
const VAULT_STORE_KEYS = 'master_keys';
const VAULT_STORE_RATCHETS = 'ratchets';
const VAULT_STORE_MESSAGES = 'decrypted_messages';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Local IndexedDB vault backed by a non-extractable AES-256-GCM CryptoKey
 * (so raw master key material cannot be read out via CryptoKey export).
 * Falls back cleanly to memory when IndexedDB is unavailable (e.g., jsdom tests).
 */
export class SecureE2eeVault {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private memoryStore = new Map<string, unknown>();

  private openDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }

    this.dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(VAULT_DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(VAULT_STORE_KEYS)) {
            db.createObjectStore(VAULT_STORE_KEYS);
          }
          if (!db.objectStoreNames.contains(VAULT_STORE_RATCHETS)) {
            db.createObjectStore(VAULT_STORE_RATCHETS);
          }
          if (!db.objectStoreNames.contains(VAULT_STORE_MESSAGES)) {
            db.createObjectStore(VAULT_STORE_MESSAGES);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  private async idbGet<T>(storeName: string, key: string): Promise<T | null> {
    const db = await this.openDb();
    if (!db) {
      return (this.memoryStore.get(`${storeName}:${key}`) as T | undefined) ?? null;
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  private async idbSet(storeName: string, key: string, value: unknown): Promise<void> {
    const db = await this.openDb();
    if (!db) {
      this.memoryStore.set(`${storeName}:${key}`, value);
      return;
    }
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  private async getOrCreateVaultSealKey(userId: string): Promise<CryptoKey | null> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const keyId = `seal:${userId}`;
    const existing = await this.idbGet<CryptoKey>(VAULT_STORE_KEYS, keyId);
    if (existing) return existing;
    try {
      // Non-extractable key stored directly as opaque CryptoKey in IndexedDB
      const generated = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ]);
      await this.idbSet(VAULT_STORE_KEYS, keyId, generated);
      return generated;
    } catch {
      return null;
    }
  }

  private async sealRecord(userId: string, record: unknown): Promise<unknown> {
    const key = await this.getOrCreateVaultSealKey(userId);
    const subtle = globalThis.crypto?.subtle;
    if (!key || !subtle) return record;
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(JSON.stringify(record));
    const ct = new Uint8Array(
      await subtle.encrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv) },
        key,
        toArrayBuffer(encoded)
      )
    );
    return { iv: Array.from(iv), ct: Array.from(ct) };
  }

  private async unsealRecord<T>(userId: string, payload: unknown): Promise<T | null> {
    if (!payload) return null;
    const wrapped = payload as { iv?: number[]; ct?: number[] };
    const subtle = globalThis.crypto?.subtle;
    if (Array.isArray(wrapped.iv) && Array.isArray(wrapped.ct) && subtle) {
      const key = await this.getOrCreateVaultSealKey(userId);
      if (!key) return null;
      try {
        const pt = await subtle.decrypt(
          { name: 'AES-GCM', iv: toArrayBuffer(new Uint8Array(wrapped.iv)) },
          key,
          toArrayBuffer(new Uint8Array(wrapped.ct))
        );
        return JSON.parse(new TextDecoder().decode(pt)) as T;
      } catch {
        return null;
      }
    }
    return payload as T;
  }

  async saveRatchetSession(userId: string, peerId: string, state: unknown): Promise<void> {
    const sealed = await this.sealRecord(userId, state);
    await this.idbSet(VAULT_STORE_RATCHETS, `${userId}:${peerId}`, sealed);
  }

  async loadRatchetSession<T>(userId: string, peerId: string): Promise<T | null> {
    const raw = await this.idbGet<unknown>(VAULT_STORE_RATCHETS, `${userId}:${peerId}`);
    return this.unsealRecord<T>(userId, raw);
  }

  async saveDecryptedMessage(userId: string, messageId: string, decrypted: unknown): Promise<void> {
    const sealed = await this.sealRecord(userId, decrypted);
    await this.idbSet(VAULT_STORE_MESSAGES, `${userId}:${messageId}`, sealed);
  }

  async loadDecryptedMessage<T>(userId: string, messageId: string): Promise<T | null> {
    const raw = await this.idbGet<unknown>(VAULT_STORE_MESSAGES, `${userId}:${messageId}`);
    return this.unsealRecord<T>(userId, raw);
  }
}
