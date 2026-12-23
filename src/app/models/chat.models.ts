import type {
  E2eeEncryptedBackup,
  E2eeEnvelope,
  E2eePublicKeyBundle,
} from '../utils/e2ee-crypto';

export interface UserProfile {
  id: string;
  username: string;
  displayName: string;
  phone: string;
  about: string;
  avatarColor: string;
  isBot: boolean;
  online: boolean;
  hasPassword?: boolean;
  hasBiometric?: boolean;
  biometricCount?: number;
  requireBiometric?: boolean;
  e2eePublicKey?: E2eePublicKeyBundle | null;
  hasE2eeBackup?: boolean;
  lastSeen: string;
  createdAt?: string;
}

export interface ContactSummary extends UserProfile {
  lastMessage?: ChatMessage | null;
  unreadCount?: number;
}

export interface MessageReplyRef {
  id: string;
  senderId: string;
  senderName: string;
  text: string;
}

export interface MessageAttachment {
  name: string;
  dataUrl: string;
  mimeType: string;
  kind?: 'image' | 'audio' | 'video' | 'file';
  sizeBytes?: number;
  durationSeconds?: number;
}

export interface MessageReaction {
  userId: string;
  emoji: string;
}

export type MessageStatus = 'sent' | 'delivered' | 'read';

export interface ChatMessage {
  id: string;
  conversationId: string;
  senderId: string;
  senderName: string;
  recipientId: string;
  text: string;
  type: 'text' | 'image' | 'audio' | 'video' | 'file' | 'system';
  replyTo: MessageReplyRef | null;
  attachment: MessageAttachment | null;
  encrypted?: E2eeEnvelope | null;
  isEncrypted?: boolean;
  e2eeVerified?: boolean;
  e2eeDecryptFailed?: boolean;
  reactions: MessageReaction[];
  status: MessageStatus;
  isBotReply: boolean;
  deletedForEveryone: boolean;
  createdAt: string;
}

export interface AuthResponse {
  ok: boolean;
  user?: UserProfile;
  contacts?: ContactSummary[];
  contactsHasMore?: boolean;
  contactsTotal?: number;
  sessionToken?: string;
  e2eeKeyBackup?: E2eeEncryptedBackup | null;
  requireBiometric?: boolean;
  error?: string;
}

export interface LoginPayload {
  username: string;
  displayName?: string;
  about?: string;
  password?: string;
  sessionToken?: string;
  biometricToken?: string;
}

export interface CreateUserPayload {
  username: string;
  displayName?: string;
  phone?: string;
  about?: string;
  password: string;
}

export interface CreateUserResponse {
  ok: boolean;
  user?: UserProfile;
  existingUser?: UserProfile | null;
  error?: string;
}
