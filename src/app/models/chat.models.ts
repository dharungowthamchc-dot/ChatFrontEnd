export interface UserProfile {
  id: string;
  username: string;
  displayName: string;
  phone: string;
  about: string;
  avatarColor: string;
  isBot: boolean;
  online: boolean;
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
  kind?: 'image' | 'audio';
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
  type: 'text' | 'image' | 'audio' | 'system';
  replyTo: MessageReplyRef | null;
  attachment: MessageAttachment | null;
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
  error?: string;
}

export interface LoginPayload {
  username: string;
  displayName?: string;
  about?: string;
}

export interface CreateUserPayload {
  username: string;
  displayName?: string;
  phone?: string;
  about?: string;
}

export interface CreateUserResponse {
  ok: boolean;
  user?: UserProfile;
  existingUser?: UserProfile | null;
  error?: string;
}
