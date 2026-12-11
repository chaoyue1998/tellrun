import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { createLarkChannel, LarkChannelError, type NormalizedMessage } from "@larksuite/channel";
import { Domain, LoggerLevel } from "@larksuiteoapi/node-sdk";
import { AttachmentError } from "../../../core/attachments.js";
import { isChatCommand } from "../../../core/commands.js";
import type { IncomingMessage } from "../../../core/types.js";
import { parseButton } from "../../buttons.js";
import type { ImContext, ImDeliveryFailure, ImReply } from "../../plugin.js";
import {
  createFeishuAttachmentLoader,
  feishuAttachments,
  sendFeishuAttachment,
} from "./attachments.js";
import { type FeishuConfig, feishuSdkLogger } from "./config.js";
import { feishuMenuClick, feishuMenuEvent } from "./menu.js";

function incomingContent(message: NormalizedMessage): IncomingMessage["content"] {
  switch (message.rawContentType) {
    case "text":
    case "post": {
      const attachments = feishuAttachments(message);
      if (attachments.length) return { type: "attachments", text: message.content, attachments };
      const command = message.content.match(/^\/(\w+)(?:\s+([\s\S]*))?$/u);
      if (command?.[1] && (!message.replyToMessageId || isChatCommand(command[1])))
        return { type: "command", name: command[1], args: command[2]?.trim() ?? "" };
      return {
        type: "text",
        text: message.content,
        ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
      };
    }
    case "image":
    case "file": {
      const attachments = feishuAttachments(message);
      if (attachments.length) return { type: "attachments", text: "", attachments };
    }
  }
  return { type: "unsupported" };
}

function messageCard(text: string, markdown: boolean, buttons: ImReply["buttons"] = []) {
  // Feishu deduplicates clicks by card, operator and button value across updates.
  const revision = buttons.length ? randomUUID() : undefined;
  return {
    schema: "2.0",
    config: { update_multi: true },
    body: {
      elements: [
        markdown
          ? { tag: "markdown", content: text }
          : { tag: "div", text: { tag: "plain_text", content: text } },
        ...buttons.map((row) => ({
          tag: "column_set",
          columns: row.map((button) => ({
            tag: "column",
            width: "auto",
            elements: [
              {
                tag: "button",
                text: { tag: "plain_text", content: [...button.text].slice(0, 100).join("") },
                behaviors: [{ type: "callback", value: { revision, data: button.data } }],
              },
            ],
          })),
        })),
      ],
    },
  };
}

function failureCode(error: unknown) {
  if (error instanceof AttachmentError) return "attachment";
  // Sends are wrapped, while updateCard propagates the original HTTP error.
  const cause = error instanceof LarkChannelError ? error.cause : error;
  const http = cause as {
    response?: { status?: number; data?: { code?: number } };
    isAxiosError?: boolean;
  } | null;
  const status = http?.response?.status;
  const apiCode = http?.response?.data?.code;
  // IM can report a per-chat frequency limit as HTTP 400.
  if (status === 429 || apiCode === 230020 || apiCode === 99991400 || apiCode === 99991401)
    return "rate_limited";
  if (status === 401 || status === 403) return "permission_denied";
  if (status === 404 || apiCode === 230011) return "target_revoked";
  if (status === 408) return "send_timeout";
  if (status && status >= 400 && status < 500) return "format_error";
  if (error instanceof LarkChannelError && error.code === "upload_failed") {
    if ((status && status >= 500) || http?.isAxiosError) return "unknown";
    return "attachment";
  }
  return error instanceof LarkChannelError ? error.code : "unknown";
}

export function createFeishuConnection(
  config: FeishuConfig,
  { handleMessage, state, logger, reportStatus }: ImContext,
) {
  const source = { platform: "feishu", accountId: config.appId, userId: config.ownerOpenId };
  // Bot-menu clicks carry only the operator's open_id, which also addresses their DM for sends.
  const identity = { ...source, chatId: source.userId };
  let ownerDmChatId: string | undefined;
  const channel = createLarkChannel({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: config.domain === "lark" ? Domain.Lark : Domain.Feishu,
    source: "tellrun",
    loggerLevel: LoggerLevel.error,
    logger: feishuSdkLogger,
    policy: { dmMode: "allowlist", dmAllowlist: [source.userId] },
    // Each event has its own command, reply target and attachment source message.
    safety: { batch: { text: { delayMs: 0 } } },
    outbound: { retry: { maxAttempts: 1 } },
    httpTimeoutMs: 60_000,
    connectTimeoutMs: 15_000,
    handshakeTimeoutMs: 15_000,
  });
  const shutdown = new AbortController();
  const inbound = Promise.withResolvers<{ error: unknown } | undefined>();
  let connecting: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let connected = false;

  async function receive(eventId: string, content: IncomingMessage["content"]) {
    try {
      await handleMessage({ channel: identity, eventId, content });
    } catch (error) {
      if (!shutdown.signal.aborted) inbound.resolve({ error });
    }
  }

  channel.onRawEvent(feishuMenuEvent, async (payload) => {
    if (shutdown.signal.aborted) return;
    const parsed = feishuMenuClick.safeParse(payload);
    if (!parsed.success) return;
    const { app_id, operator, event_id, event_key } = parsed.data;
    if (app_id !== source.accountId || operator.operator_id.open_id !== source.userId) return;
    await receive(`menu:${event_id}`, { type: "command", name: event_key, args: "" });
  });

  channel.on({
    message: async (message) => {
      if (
        shutdown.signal.aborted ||
        message.chatType !== "p2p" ||
        message.senderId !== source.userId
      )
        return;
      ownerDmChatId = message.chatId;
      await receive(message.messageId, incomingContent(message));
    },
    cardAction: async (event) => {
      if (shutdown.signal.aborted || event.operator.openId !== source.userId) return;
      const channelId = state.channelId(identity);
      if (channelId === undefined) return;
      const value = event.action.value;
      if (
        !value ||
        typeof value !== "object" ||
        !("data" in value) ||
        typeof value.data !== "string" ||
        !("revision" in value) ||
        typeof value.revision !== "string"
      )
        return;
      const content = parseButton(value.data, event.messageId);
      if (!content) return;
      // When a menu opens the first card (or after a restart), no DM message has supplied its chat ID yet.
      if (!ownerDmChatId) {
        try {
          if ((await channel.getChatMode(event.chatId)) !== "p2p") return;
          ownerDmChatId ??= event.chatId;
        } catch (error) {
          logger.warn({ errorCode: failureCode(error) }, "Could not verify Feishu card chat");
          return { toast: { type: "error", content: "Could not verify this chat. Try again." } };
        }
      }
      if (event.chatId !== ownerDmChatId || shutdown.signal.aborted) return;
      try {
        const response = await handleMessage({
          channel: identity,
          eventId: `card:${event.messageId}:${value.revision}:${value.data}`,
          content,
        });
        if (response && response !== "Already handled.") state.reply(channelId, response);
      } catch (error) {
        if (!shutdown.signal.aborted) inbound.resolve({ error });
      }
    },
    reconnecting: () => {
      reportStatus("reconnecting");
      logger.warn("Feishu reconnecting");
    },
    reconnected: () => {
      reportStatus("online");
      logger.info("Feishu reconnected");
    },
    error: (error) => logger.warn({ errorCode: error.code }, "Feishu event processing failed"),
  });

  async function disconnect() {
    try {
      if (!connected) channel.rawWsClient?.close({ force: true });
    } finally {
      // The SDK ignores disconnect until a pending handshake has settled.
      if (connecting) await Promise.allSettled([connecting]);
      await channel.disconnect();
    }
  }

  function stop() {
    shutdown.abort();
    inbound.resolve(undefined);
    closing ??= disconnect();
    return closing;
  }

  async function deliver(reply: ImReply): Promise<string> {
    if (reply.attachment) return sendFeishuAttachment(channel, reply.chatId, reply.attachment);
    const card = messageCard(reply.text, reply.markdown, reply.buttons);
    if (typeof reply.messageId === "string") {
      try {
        await channel.updateCard(reply.messageId, card);
        return reply.messageId;
      } catch (error) {
        if (
          !reply.resendOnMissingEdit ||
          !["format_error", "target_revoked"].includes(failureCode(error))
        )
          throw error;
        // A recalled or no longer editable draft must not swallow the final result.
      }
    }
    try {
      return (await channel.send(reply.chatId, { card })).messageId;
    } catch (error) {
      if (!reply.markdown || failureCode(error) !== "format_error") throw error;
      return (await channel.send(reply.chatId, { text: reply.text })).messageId;
    }
  }

  let nextPreviewAt = 0;
  const previews = new Map<string, string>();
  async function preview() {
    if (Date.now() < nextPreviewAt) return;
    nextPreviewAt = Date.now() + 1000;
    const drafts = state.pendingDrafts(source).flatMap((draft) =>
      draft.messages.map((message) => ({
        ...message,
        chatId: draft.chatId,
        taskId: draft.taskId,
        key: JSON.stringify([draft.taskId, message.id]),
      })),
    );
    const active = new Set(drafts.map((draft) => draft.key));
    for (const key of previews.keys()) if (!active.has(key)) previews.delete(key);
    const draft = drafts.find(
      (item) =>
        item.id &&
        item.text &&
        previews.get(item.key) !== item.text &&
        Buffer.byteLength(JSON.stringify(item.text)) <= 24_000,
    );
    if (!draft) return;
    let messageId: string;
    try {
      const card = messageCard(draft.text, true);
      if (typeof draft.messageId === "string") {
        await channel.updateCard(draft.messageId, card);
        messageId = draft.messageId;
      } else {
        messageId = (await channel.send(draft.chatId, { card })).messageId;
      }
    } catch (error) {
      nextPreviewAt = Date.now() + 5000;
      logger.warn(
        { errorCode: failureCode(error) },
        "Feishu preview failed; final delivery continues",
      );
      return;
    }
    if (!draft.messageId) state.recordPreview(draft.taskId, messageId, draft.id);
    previews.set(draft.key, draft.text);
  }

  function classifyDeliveryError(error: unknown, reply: ImReply): ImDeliveryFailure {
    const code = failureCode(error);
    if (
      [
        "attachment",
        "format_error",
        "target_revoked",
        "permission_denied",
        "ssrf_blocked",
      ].includes(code)
    )
      return {
        kind: "permanent",
        code,
        attachmentError: error instanceof AttachmentError ? error.message : "飞书拒绝接收该附件。",
      };
    if (code === "rate_limited") {
      const cause = error instanceof LarkChannelError ? error.cause : error;
      const http = cause as { response?: { headers?: Record<string, unknown> } } | null;
      const seconds = Number(http?.response?.headers?.["retry-after"]);
      return {
        kind: "retry",
        code,
        rateLimited: true,
        ...(Number.isFinite(seconds) && seconds > 0 && { retryAfterSeconds: seconds }),
      };
    }
    // An upload failure precedes message creation. A lost send response can follow it.
    if (
      reply.attachment &&
      code !== "not_connected" &&
      !(error instanceof LarkChannelError && error.code === "upload_failed")
    )
      return { kind: "unconfirmed", code, attachmentError: "未取得飞书的消息回执。" };
    return { kind: "retry", code };
  }

  return {
    deliver,
    classifyDeliveryError,
    preview,
    prepareAttachments: createFeishuAttachmentLoader(channel),
    async initialize() {
      let retryDelay = 1000;
      while (!shutdown.signal.aborted) {
        try {
          connecting = channel.connect();
          await connecting;
          connected = true;
        } catch (error) {
          channel.rawWsClient?.close({ force: true });
          if (shutdown.signal.aborted) return;
          const code = failureCode(error);
          if (["permission_denied", "format_error", "target_revoked"].includes(code)) {
            logger.error(
              "Feishu rejected the connection. Check app credentials and bot availability, or run tellrun setup.",
            );
            reportStatus("stopped", "connection rejected");
            throw error;
          }
          reportStatus("reconnecting");
          logger.warn({ errorCode: code, retryDelay }, "Feishu connection failed; retrying");
          try {
            await setTimeout(retryDelay, undefined, { signal: shutdown.signal });
          } catch (sleepError) {
            if (!shutdown.signal.aborted) throw sleepError;
          }
          retryDelay = Math.min(retryDelay * 2, 30_000);
          continue;
        }
        if (shutdown.signal.aborted) return;
        logger.info("Feishu connected");
        return source;
      }
    },
    async start() {
      const failure = await inbound.promise;
      if (failure) throw failure.error;
    },
    stop,
  };
}
