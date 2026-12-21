export function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((base64Url.length + 3) % 4);
  const raw = atob(padded);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

export function bufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isDomainWebAuthnSupported(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) return false;
  if (!window.isSecureContext) return false;
  const host = window.location.hostname;
  // WebAuthn rejects raw IPv4/IPv6 literals in browser RP ID rules
  if (/^(\d+\.){3}\d+$/.test(host) || host.includes(':')) return false;
  return true;
}
