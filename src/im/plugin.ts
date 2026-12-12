import type { Logger } from "pino";
import type { z } from "zod";
import type { CoreState } from "../core/state.js";
import type {
  AgentAttachment,
  AttachmentLoader,
  ChannelIdentity,
  ImCapabilities,
  MessageHandler,
  MessageId,
} from "../core/types.js";

export type ImSource = Omit<ChannelIdentity, "chatId">;

export interface ImContext {
  logger: Logger;
  capabilities: ImCapabilities;
  /** The detail is displayed in chat. Use a short reason without credentials or raw SDK errors. */
  reportStatus(status: "online" | "reconnecting" | "stopped", detail?: string): void;
  handleMessage: MessageHandler;
  state: Pick<
    CoreState,
    | "channelId"
    | "pollingState"
    | "savePollCursor"
    | "confirmUpdates"
    | "pendingDrafts"
    | "recordPreview"
    | "replyRetryAt"
    | "reply"
    | "activeTasks"
    | "hasWorkingTask"
  >;
}

/** Platform-facing payload. The runtime owns queue metadata and delivery receipts. */
export interface ImReply {
  chatId: string;
  text: string;
  markdown: boolean;
  messageId: MessageId | undefined;
  attachment: AgentAttachment | undefined;
  buttons: { text: string; data: string }[][];
  resendOnMissingEdit: boolean;
}

export type ImDeliveryFailure = (
  | { kind: "retry"; retryAfterSeconds?: number; rateLimited?: boolean }
  | { kind: "permanent" | "unconfirmed"; attachmentError?: string }
  | { kind: "disconnected" }
) & { code: string | number };

export interface ImConnection {
  initialize(): Promise<ImSource | undefined>;
  start(): Promise<void>;
  stop(): void | Promise<void>;
  prepareAttachments: AttachmentLoader;
  /** Avoid claiming queued replies while a connection is temporarily paused. */
  canDeliver?(): boolean;
  deliver(reply: ImReply): Promise<MessageId>;
  /** Unclassified exceptions stop the service. A disconnected source keeps its pending reply. */
  classifyDeliveryError?(error: unknown, reply: ImReply): ImDeliveryFailure | undefined;
  /** Send a draft preview when the text queue has no deliverable reply. */
  preview?(source: ImSource): Promise<void>;
}

export interface ImPlugin<Config = unknown> {
  id: string;
  label: string;
  schema: z.ZodType<Config>;
  envPrefix: string;
  secretFields: readonly string[];
  capabilities: ImCapabilities;
  readEnv(env: NodeJS.ProcessEnv): Record<string, string>;
  configure(current?: unknown): Promise<Config>;
  // loadConfig has already validated and normalized this plugin's config using its schema.
  createConnection(config: Config, context: ImContext): ImConnection | Promise<ImConnection>;
}

export function defineImPlugin<T>(plugin: ImPlugin<T>) {
  return plugin;
}

export function createImRegistry(plugins: readonly ImPlugin[]): ReadonlyMap<string, ImPlugin> {
  const registry = new Map<string, ImPlugin>();
  for (const plugin of plugins) {
    if (registry.has(plugin.id)) throw new Error(`Duplicate IM plugin ID: ${plugin.id}`);
    const { markdownLimit, deduplicationTtlMs } = plugin.capabilities;
    if (!Number.isSafeInteger(markdownLimit) || markdownLimit < 2)
      throw new Error(`Invalid markdown limit for IM plugin: ${plugin.id}`);
    if (
      deduplicationTtlMs !== undefined &&
      (!Number.isSafeInteger(deduplicationTtlMs) || deduplicationTtlMs <= 0)
    )
      throw new Error(`Invalid deduplication TTL for IM plugin: ${plugin.id}`);
    registry.set(plugin.id, plugin);
  }
  return registry;
}
