export function getInitials(name: string): string {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function formatShortTime(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatLastSeen(iso: string): string {
  if (!iso) return 'offline';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'offline';

  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  const timeStr = formatShortTime(iso);
  if (sameDay) return `last seen today at ${timeStr}`;
  if (date.toDateString() === yesterday.toDateString()) {
    return `last seen yesterday at ${timeStr}`;
  }
  return `last seen ${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${timeStr}`;
}

export function formatDateDivider(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

export function formatAudioDuration(seconds?: number): string {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(safe / 60);
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export function isSameDay(aIso: string, bIso: string): boolean {
  const a = new Date(aIso);
  const b = new Date(bIso);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export type AttachmentKind = 'image' | 'audio' | 'video' | 'file';

export function classifyAttachmentMime(mimeType?: string): AttachmentKind {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (/^image\/(png|jpeg|jpg|gif|webp|bmp|avif)$/.test(mime)) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (/^video\/(mp4|webm|ogg|quicktime)$/.test(mime)) return 'video';
  return 'file';
}

export function formatFileSize(bytes?: number): string {
  const safe = Number(bytes);
  if (!Number.isFinite(safe) || safe <= 0) return '';
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

export function getFileExtensionLabel(fileName?: string, mimeType?: string): string {
  const name = String(fileName || '').trim();
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < name.length - 1) {
    return name.slice(dotIdx + 1, dotIdx + 7).toUpperCase();
  }
  const mimeSub = String(mimeType || '').split('/')[1]?.split(';')[0];
  if (mimeSub && mimeSub !== 'octet-stream') {
    return mimeSub.slice(0, 6).toUpperCase();
  }
  return 'FILE';
}

export function formatAttachmentLabel(
  attachment?: { name?: string; kind?: string; mimeType?: string; durationSeconds?: number } | null,
  msgType?: string
): string {
  if (!attachment) return '';
  const kind = (msgType && msgType !== 'text' && msgType !== 'system'
    ? msgType
    : attachment.kind || classifyAttachmentMime(attachment.mimeType)) as AttachmentKind;

  if (kind === 'audio') {
    const dur = attachment.durationSeconds ? ` (${formatAudioDuration(attachment.durationSeconds)})` : '';
    return `🎤 Voice message${dur}`;
  }
  if (kind === 'image') return '📷 Photo';
  if (kind === 'video') return '🎬 Video';
  return `📎 ${attachment.name || 'File'}`;
}
