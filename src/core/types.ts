export interface ImCapabilities {
  /** Maximum UTF-16 length of a Markdown message including its heading and part number. */
  markdownLimit: number;
  /** Push events expire after this window. Polling transports release events with confirmUpdates. */
  deduplicationTtlMs?: number;
  /** How a user can provide instructions when sending a photo or file. */
  attachments: "none" | "caption" | "separate";
  choices: "buttons" | "numbered" | "none";
  editMessages: boolean;
}

export interface ChannelIdentity {
  platform: string;
  accountId: string;
  chatId: string;
  userId: string;
}

export interface ImPluginStatus {
  label: string;
  state: "connecting" | "online" | "reconnecting" | "stopped";
  detail?: string;
}

export type MessageId = number | string;

export interface Attachment {
  id: string;
  fileId: string;
  sourceMessageId?: string | undefined;
  name: string;
  kind: "image" | "file";
  size: number | null;
}

export interface AgentAttachment {
  name: string;
  path: string;
  kind: "image" | "file";
}

export type AttachmentLoader = (
  attachments: Attachment[],
  signal: AbortSignal,
) => Promise<AgentAttachment[]>;

export interface IncomingMessage {
  channel: ChannelIdentity;
  eventId: string;
  replyContext?: string;
  content:
    | { type: "command"; name: string; args: string }
    | { type: "session"; id: string }
    | { type: "sessionPage" | "cwdPage"; id: string; page: number; messageId: MessageId }
    | { type: "cwd"; id: string; optionIndex: number; messageId: MessageId }
    | {
        type: "text";
        text: string;
        replyToMessageId?: MessageId;
        replyToText?: string;
        transcribed?: boolean;
      }
    | { type: "attachments"; text: string; attachments: Attachment[] }
    | {
        type: "permissions" | "model" | "agent";
        id: string;
        optionIndex: number;
        messageId: MessageId;
      }
    | {
        type: "interaction";
        id: string;
        action: "approval" | "option";
        messageId: MessageId;
        questionIndex?: number;
        optionIndex?: number;
      }
    | { type: "unsupported"; reason?: string };
}

export interface AgentMessage {
  id?: string;
  text: string;
}

export interface AgentResult {
  status: "completed" | "failed" | "cancelled" | "interrupted";
  text: string;
  messages?: AgentMessage[];
  attachments?: AgentAttachment[];
}

export interface AgentInteraction {
  id: string;
  kind: "approval" | "question";
  text: string;
  expiresAt: number | null;
  blocking: boolean;
  choices: AgentOption[];
  questions: {
    id: string;
    header: string;
    question: string;
    options: { label: string; description: string }[];
    allowText: boolean;
  }[];
}

export type InteractionAnswer =
  | { decision: string }
  | { answers: Record<string, { answers: string[] }> };

export interface AgentOption {
  id: string;
  label: string;
}

export const listPageSize = 10;

export interface AgentSessionPage {
  sessions: AgentOption[];
  nextCursor: string | null;
}

export interface AgentSessionHistory {
  session: AgentOption;
  running: boolean;
  results: (Pick<AgentResult, "status" | "text"> & { id: string; prompt: string })[];
}

export interface AgentModel extends AgentOption {
  reasoningEfforts: AgentOption[];
  defaultReasoningEffort: string;
}

export interface AgentModelSelection {
  model: string | null;
  reasoningEffort: string | null;
}

export interface AgentUsageWindow {
  label: string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt: number | null;
}

export interface AgentUsageGroup {
  name: string;
  windows: AgentUsageWindow[];
}

export interface AgentUsage {
  plan?: string;
  status?: string;
  groups: AgentUsageGroup[];
  details?: string[];
}

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

export interface Agent {
  name: string;
  version: string;
  unavailableReason?: string;
  permissionModes: readonly AgentOption[];
  listSessions(cwd: string, signal: AbortSignal, cursor?: string | null): Promise<AgentSessionPage>;
  listDirectories(cwd: string, signal: AbortSignal): Promise<string[]>;
  createSession(
    input: {
      cwd: string;
      name: string;
      model: string | null;
      permissionMode: string | null;
    },
    signal: AbortSignal,
  ): Promise<AgentOption | null>;
  readSession(cwd: string, sessionId: string, signal: AbortSignal): Promise<AgentOption>;
  readLastResult(
    cwd: string,
    sessionId: string,
    signal: AbortSignal,
    count: number,
  ): Promise<AgentSessionHistory>;
  listModels(cwd: string, signal: AbortSignal): Promise<AgentModel[]>;
  describeModel(
    cwd: string,
    selection: AgentModelSelection,
    signal: AbortSignal,
  ): Promise<AgentOption & { reasoningEffort: string | null }>;
  readUsage?: (cwd: string, signal: AbortSignal) => Promise<AgentUsage>;
  run(input: {
    taskId: number;
    cwd: string;
    prompt: string;
    attachments?: AgentAttachment[];
    sessionId: string | null;
    runId?: string | null;
    permissionMode?: string | null;
    model?: string | null;
    reasoningEffort?: string | null;
    onSession: (sessionId: string) => void;
    onStarted: (runId: string) => void;
    onText: (messages: AgentMessage[]) => void;
    onNotice: (text: string) => void;
    onInteraction: (interaction: AgentInteraction) => void;
    onInteractionClosed: (id: string, reason: string) => void;
  }): Promise<AgentResult | undefined>;
  respond(taskId: number, id: string, answer: InteractionAnswer): Promise<boolean>;
  steer(taskId: number, prompt: string, attachments?: AgentAttachment[]): Promise<void>;
  disconnect(taskId?: number): void;
  interrupt(taskId: number): void;
}

export interface AgentRegistry {
  defaultId: string;
  list(): readonly AgentOption[];
  has(id: string): boolean;
  get(id?: string | null): Agent | undefined;
  resolve(id?: string | null): Agent;
  all(): readonly Agent[];
}

export type MessageHandler = (message: IncomingMessage) => Promise<string | undefined>;
