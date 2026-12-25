export type TransportKind = "linq" | "telegram";

export type TapbackType = "seen" | "approve" | "reject" | "thanks";

export interface Attachment {
  id: string;
  kind: "audio" | "image" | "file";
  mimeType: string;
  url?: string;
  fileId?: string;
  filename?: string;
  localPath?: string;
  sizeBytes?: number;
}

export interface IncomingTapback {
  type: TapbackType;
  targetMessageId?: string;
  raw?: string;
}

export interface IncomingMessage {
  id: string;
  transport: TransportKind;
  externalId: string;
  senderId: string;
  chatId: string;
  threadId: string;
  timestamp: string;
  text: string;
  attachments: Attachment[];
  tapback?: IncomingTapback;
  callbackData?: string;
  callbackQueryId?: string;
}

export interface SendMessageOptions {
  replyToMessageId?: string;
  approvalId?: string;
  inlineApprovalButtons?: boolean;
}

export interface SentMessageReceipt {
  messageId: string;
  chunksSent: number;
}

export type ApprovalCategory =
  | "delete"
  | "deploy_service"
  | "publish_outbound"
  | "money"
  | "write_sensitive"
  | "compound_risk";

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "superseded";

export interface PendingApproval {
  id: string;
  threadId: string;
  senderId: string;
  actionKey: string;
  category: ApprovalCategory;
  summary: string;
  prompt: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  consumed?: boolean;
  consumedAt?: string;
  assistantMessageId?: string;
  originalPrompt?: string;
}

export interface ThreadMessage {
  role: "user" | "assistant" | "system";
  text: string;
  timestamp: string;
  messageId?: string;
  approvalId?: string;
}

export interface ThreadState {
  threadId: string;
  senderId: string;
  transport: TransportKind;
  summary: string;
  messages: ThreadMessage[];
  lastAssistantMessageId?: string;
  lastAssistantApprovalId?: string;
  updatedAt: string;
}

export type TaskStatus = "running" | "completed" | "cancelled" | "failed" | "awaiting_approval";

export interface ActiveTask {
  id: string;
  threadId: string;
  senderId: string;
  transport: TransportKind;
  chatId: string;
  startedAt: number;
  prompt: string;
  status: TaskStatus;
  progressCount: number;
  steeringQueue: string[];
  kill: () => void;
}

export interface RelayTransportAdapter {
  readonly kind: TransportKind;
  poll(): Promise<IncomingMessage[]>;
  sendMessage(
    chatId: string,
    text: string,
    options?: SendMessageOptions,
  ): Promise<SentMessageReceipt>;
  sendTapback(
    chatId: string,
    messageId: string,
    tapback: TapbackType,
  ): Promise<void>;
  sendTyping(chatId: string): Promise<void>;
  downloadAttachment(attachment: Attachment, cacheDir: string): Promise<string>;
  answerCallbackQuery?(callbackQueryId: string, text?: string): Promise<void>;
}
