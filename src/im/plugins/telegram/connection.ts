import { Agent } from "node:https";
import { setTimeout } from "node:timers/promises";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, BotError, GrammyError, HttpError } from "grammy";
import { AttachmentError } from "../../../core/attachments.js";
import { commandMenu, isChatCommand } from "../../../core/commands.js";
import { parseButton } from "../../buttons.js";
import type { ImContext, ImDeliveryFailure, ImReply, ImSource } from "../../plugin.js";
import {
  createTelegramAttachmentLoader,
  sendTelegramAttachment,
  telegramAttachments,
} from "./attachments.js";
import type { TelegramConfig } from "./config.js";

const connectionMethods = new Set([
  "getMe",
  "getWebhookInfo",
  "setMyCommands",
  "setChatMenuButton",
  "getUpdates",
]);
const transientMethods = new Set(["sendChatAction", "answerCallbackQuery"]);
const uploadMethods = new Set(["sendPhoto", "sendDocument"]);
const maxConnectionRetryDelayMs = 30_000;
const stablePollingResetMs = 60_000;
const defaultPollingConflictRetryDelaysMs = [3_000, 6_000, 12_000] as const;

function telegramConflictType(error: GrammyError): "webhook" | "polling" {
  return /webhook/i.test(error.description) ? "webhook" : "polling";
}

function errorCodeOf(error: unknown): string | number | undefined {
  if (error instanceof GrammyError) return error.error_code;
  if (error instanceof Error) {
    if ("code" in error && typeof error.code === "string") return error.code;
    if (
      "cause" in error &&
      error.cause instanceof Error &&
      "code" in error.cause &&
      typeof error.cause.code === "string"
    )
      return error.cause.code;
  }
  return undefined;
}

export function createTelegramConnection(
  config: TelegramConfig,
  { handleMessage, state, logger, capabilities, reportStatus }: ImContext,
  options?: { pollingConflictRetryDelaysMs?: readonly number[] },
) {
  const agent = new Agent({
    keepAlive: true,
    proxyEnv:
      config.proxyUrl === undefined
        ? process.env
        : config.proxyUrl
          ? { ...process.env, https_proxy: config.proxyUrl }
          : {},
  });
  const bot = new Bot(config.token, {
    client: { timeoutSeconds: 65, baseFetchConfig: { agent } },
  });
  const polling = new AbortController();
  const inFlight = new Set<Promise<unknown>>();
  let retryAfterAt = 0;
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (connectionMethods.has(method)) return prev(method, payload, signal);
    if (uploadMethods.has(method) && Date.now() < retryAfterAt) {
      return {
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: Math.ceil((retryAfterAt - Date.now()) / 1000) },
      };
    }
    while (Date.now() < retryAfterAt) {
      try {
        await setTimeout(retryAfterAt - Date.now(), undefined, { signal: signal as AbortSignal });
      } catch (error) {
        throw new HttpError("Telegram rate limit wait interrupted.", error);
      }
    }
    const result = await prev(method, payload, signal);
    if (!result.ok && result.error_code === 429)
      retryAfterAt = Math.max(
        retryAfterAt,
        Date.now() + (result.parameters?.retry_after ?? 5) * 1_000,
      );
    return result;
  });
  bot.api.config.use((prev, method, payload, signal) =>
    connectionMethods.has(method) || transientMethods.has(method) || uploadMethods.has(method)
      ? prev(method, payload, signal)
      : autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 5, rethrowHttpErrors: true })(
          prev,
          method,
          payload,
          signal,
        ),
  );
  bot.api.config.use(async (prev, method, payload, signal) => {
    const result = await prev(method, payload, signal);
    if (
      !result.ok &&
      result.error_code === 400 &&
      !/message is not modified/i.test(result.description) &&
      "rich_message" in payload &&
      payload.rich_message?.markdown
    )
      return prev(
        method,
        {
          ...payload,
          rich_message: {
            blocks: [{ type: "paragraph", text: payload.rich_message.markdown }],
          },
        },
        signal,
      );
    return result;
  });
  bot.api.config.use((prev, method, payload, signal) =>
    prev(
      method,
      payload,
      signal ??
        (AbortSignal.any([
          AbortSignal.timeout(
            method === "getUpdates"
              ? 40_000
              : uploadMethods.has(method)
                ? 60_000
                : transientMethods.has(method)
                  ? 4_000
                  : 15_000,
          ),
          ...(connectionMethods.has(method) ||
          transientMethods.has(method) ||
          uploadMethods.has(method)
            ? [polling.signal]
            : []),
        ]) as Parameters<typeof prev>[2]),
    ),
  );

  bot.use(async (ctx, next) => {
    if (ctx.chat?.type === "private" && ctx.from?.id === config.ownerId) {
      await next();
    }
  });

  bot.on("message", async (ctx) => {
    let command =
      ctx.message.text === undefined
        ? undefined
        : ctx.message.entities?.find(
            (entity) => entity.type === "bot_command" && entity.offset === 0,
          );
    const [name, target] = command
      ? (ctx.message.text?.slice(1, command.length).split("@") ?? [])
      : [];
    if (ctx.message.reply_to_message?.from?.id === ctx.me.id && !isChatCommand(name))
      command = undefined;
    if (command && target !== undefined && target.toLowerCase() !== ctx.me.username?.toLowerCase())
      return;

    const attachments = telegramAttachments(ctx.message);
    await handleMessage({
      channel: {
        platform: "telegram",
        accountId: String(ctx.me.id),
        chatId: String(ctx.chat.id),
        userId: String(ctx.from.id),
      },
      eventId: String(ctx.update.update_id),
      content: command
        ? {
            type: "command",
            name: name ?? "",
            args: ctx.message.text?.slice(command.length).trim() ?? "",
          }
        : ctx.message.text !== undefined
          ? {
              type: "text",
              text: ctx.message.text,
              ...(ctx.message.reply_to_message?.from?.id === ctx.me.id
                ? { replyToMessageId: ctx.message.reply_to_message.message_id }
                : {}),
            }
          : attachments.length
            ? { type: "attachments", text: ctx.message.caption ?? "", attachments }
            : { type: "unsupported" },
    });
  });

  bot.on("callback_query:data", async (ctx) => {
    const content = ctx.callbackQuery.message
      ? parseButton(ctx.callbackQuery.data, ctx.callbackQuery.message.message_id)
      : undefined;
    let reply = "Button expired.";
    if (content && ctx.chat) {
      reply =
        (await handleMessage({
          channel: {
            platform: "telegram",
            accountId: String(ctx.me.id),
            chatId: String(ctx.chat.id),
            userId: String(ctx.from.id),
          },
          eventId: String(ctx.update.update_id),
          content,
        })) ?? "Received.";
    }
    void ctx.answerCallbackQuery({ text: reply }).catch((error: unknown) => {
      logger.warn(
        { errorType: error instanceof Error ? error.name : "UnknownError" },
        "Callback acknowledgement failed; saved choice remains valid",
      );
    });
  });

  const pollingConflictRetryDelaysMs =
    options?.pollingConflictRetryDelaysMs ?? defaultPollingConflictRetryDelaysMs;

  let conflictAttempts = 0;
  let stablePollingSince: number | undefined;

  async function retryConnection<T>(
    request: () => Promise<T>,
    { retryPollingConflict = false }: { retryPollingConflict?: boolean } = {},
  ): Promise<T | undefined> {
    let delay = 1_000;
    let retrying = false;
    let webhookSetupPending = false;
    while (!polling.signal.aborted) {
      try {
        const result = await request();
        if (polling.signal.aborted) return;
        if (retryPollingConflict && conflictAttempts > 0) {
          const now = performance.now();
          stablePollingSince ??= now;
          if (now - stablePollingSince >= stablePollingResetMs) conflictAttempts = 0;
        }
        if (retrying) {
          logger.info("Telegram connection restored");
          reportStatus("online");
        }
        return result;
      } catch (error) {
        if (polling.signal.aborted) return;
        if (retryPollingConflict) stablePollingSince = undefined;
        let retryAfterMs: number;
        if (retryPollingConflict && error instanceof GrammyError && error.error_code === 409) {
          const conflictType = telegramConflictType(error);
          const conflictDelay = pollingConflictRetryDelaysMs[conflictAttempts];
          if (conflictDelay === undefined) throw error;
          if (conflictType === "webhook") {
            // setWebhook interrupts polling before Telegram finishes validating the URL.
            webhookSetupPending ||= /terminated by setWebhook request/i.test(error.description);
            if (!webhookSetupPending) {
              const webhook = await retryConnection(() => bot.api.getWebhookInfo());
              if (polling.signal.aborted) return;
              if (webhook?.url) throw error;
            }
          }
          retryAfterMs = conflictDelay;
          conflictAttempts += 1;
          logger.warn(
            {
              errorType: error.name,
              errorCode: error.error_code,
              conflictType,
              attempt: conflictAttempts,
              maxAttempts: pollingConflictRetryDelaysMs.length,
              retryAfterSeconds: retryAfterMs / 1_000,
            },
            "Telegram polling conflict; retrying",
          );
        } else if (
          error instanceof HttpError ||
          (error instanceof GrammyError &&
            (error.error_code === 429 || (error.error_code >= 500 && error.error_code < 600)))
        ) {
          retryAfterMs = Math.max(
            delay,
            error instanceof GrammyError ? (error.parameters.retry_after ?? 0) * 1_000 : 0,
          );
          delay = Math.min(delay * 2, maxConnectionRetryDelayMs);
          const cause = error instanceof HttpError ? error.error : error;
          logger.warn(
            {
              errorType: error.name,
              causeType:
                error instanceof HttpError && cause instanceof Error ? cause.name : undefined,
              errorCode: errorCodeOf(cause),
              retryAfterSeconds: retryAfterMs / 1_000,
            },
            "Telegram connection failed; retrying",
          );
        } else {
          throw error;
        }

        reportStatus("reconnecting");
        retrying = true;
        try {
          await setTimeout(retryAfterMs, undefined, { signal: polling.signal });
        } catch (sleepError) {
          if (!polling.signal.aborted) throw sleepError;
        }
      }
    }
  }

  function logFailure(error: unknown) {
    let cause = error instanceof BotError ? error.error : error;
    if (cause instanceof HttpError) cause = cause.error;
    const conflictType =
      cause instanceof GrammyError && cause.error_code === 409
        ? telegramConflictType(cause)
        : undefined;
    if (cause instanceof GrammyError && cause.error_code === 401)
      reportStatus("stopped", "authentication rejected");
    if (conflictType)
      reportStatus("stopped", conflictType === "webhook" ? "webhook conflict" : "polling conflict");
    logger.error(
      {
        updateId: error instanceof BotError ? error.ctx.update.update_id : undefined,
        errorType: cause instanceof Error ? cause.name : "UnknownError",
        errorCode: errorCodeOf(cause),
        conflictType,
      },
      conflictType === "webhook"
        ? "Telegram webhook conflict. Check the webhook configuration before using long polling."
        : conflictType === "polling"
          ? "Telegram polling conflict. Check other instances or webhook."
          : cause instanceof GrammyError && cause.error_code === 401
            ? "Telegram authentication failed. Check bot token."
            : error instanceof HttpError ||
                (error instanceof BotError && error.error instanceof HttpError)
              ? "Telegram connection failed. Check your network or set im.telegram.proxyUrl in ~/.tellrun/config.json."
              : "Telegram or storage error. Stopping service.",
    );
  }

  let nextPreviewAt = 0;
  const sentPreviews = new Map<
    number,
    {
      sentAt: number;
      messages: Map<string | undefined, { text: string; failed?: boolean }>;
    }
  >();

  async function preview(source: ImSource) {
    if (polling.signal.aborted || Date.now() < retryAfterAt) return;
    const active = new Set(state.activeTasks(source).map((task) => task.id));
    for (const id of sentPreviews.keys()) if (!active.has(id)) sentPreviews.delete(id);
    const pending = state
      .pendingDrafts(source)
      .map((draft) => ({
        draft,
        message: draft.messages.find((message) => {
          const sent = sentPreviews.get(draft.taskId)?.messages.get(message.id);
          return message.text.trim() && !sent?.failed && message.text !== sent?.text;
        }),
      }))
      .filter((item) => item.message && item.message.text.length <= 32768)
      .sort(
        (a, b) =>
          (sentPreviews.get(a.draft.taskId)?.sentAt ?? 0) -
          (sentPreviews.get(b.draft.taskId)?.sentAt ?? 0),
      )[0];
    const { draft, message } = pending ?? {};
    let sentPreview = draft ? sentPreviews.get(draft.taskId) : undefined;
    if (draft && !sentPreview) {
      sentPreview = { sentAt: 0, messages: new Map() };
      sentPreviews.set(draft.taskId, sentPreview);
    }
    if (draft && message && Date.now() >= nextPreviewAt) {
      nextPreviewAt = Date.now() + 1000;
      if (sentPreview) sentPreview.sentAt = Date.now();
      try {
        if (message.messageId)
          await bot.api.editMessageText(draft.chatId, Number(message.messageId), {
            markdown: message.text,
          });
        else
          state.recordPreview(
            draft.taskId,
            (
              await bot.api.sendRichMessage(
                draft.chatId,
                { markdown: message.text },
                { disable_notification: true },
              )
            ).message_id,
            message.id,
          );
        sentPreview?.messages.set(message.id, { text: message.text });
      } catch (error) {
        if (polling.signal.aborted) return;
        if (!(error instanceof HttpError || error instanceof GrammyError)) throw error;
        if (error instanceof GrammyError && error.error_code === 401) {
          logFailure(error);
          polling.abort();
          return;
        }
        if (
          error instanceof GrammyError &&
          error.error_code === 400 &&
          /message is not modified/i.test(error.description)
        ) {
          sentPreview?.messages.set(message.id, { text: message.text });
          return;
        }
        if (
          error instanceof GrammyError &&
          error.error_code >= 400 &&
          error.error_code < 500 &&
          error.error_code !== 429
        )
          sentPreview?.messages.set(message.id, { text: message.text, failed: true });
        else
          nextPreviewAt =
            Date.now() +
            (error instanceof GrammyError ? (error.parameters.retry_after ?? 5) : 5) * 1000;
        logger.warn(
          {
            errorType: error.name,
            errorCode: error instanceof GrammyError ? error.error_code : undefined,
          },
          "Telegram preview failed; final reply delivery continues",
        );
      }
    }
  }

  async function deliver(reply: ImReply) {
    const markup = {
      reply_markup: {
        inline_keyboard: reply.buttons.map((row) =>
          row.map(({ text, data }) => ({ text, callback_data: data })),
        ),
      },
    };
    let messageId = reply.messageId === undefined ? undefined : Number(reply.messageId);
    if (reply.attachment)
      messageId = (
        await sendTelegramAttachment(bot.api, reply.chatId, reply.attachment, reply.text)
      ).message_id;
    else if (messageId) {
      try {
        await bot.api.editMessageText(
          reply.chatId,
          messageId,
          reply.markdown ? { markdown: reply.text } : reply.text,
          markup,
        );
      } catch (error) {
        if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
        if (!/message is not modified/i.test(error.description)) {
          if (!reply.resendOnMissingEdit) throw error;
          messageId = (
            await bot.api.sendRichMessage(reply.chatId, { markdown: reply.text }, markup)
          ).message_id;
        }
      }
    } else
      messageId = (
        reply.markdown
          ? await bot.api.sendRichMessage(reply.chatId, { markdown: reply.text }, markup)
          : await bot.api.sendMessage(reply.chatId, reply.text, markup)
      ).message_id;

    return messageId;
  }

  function classifyDeliveryError(error: unknown, reply: ImReply): ImDeliveryFailure | undefined {
    // No request reached Telegram if the socket never connected.
    if (
      error instanceof HttpError &&
      error.error instanceof Error &&
      "code" in error.error &&
      ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"].includes(
        String(error.error.code),
      )
    )
      return { kind: "retry", code: String(error.error.code) };
    if (
      reply.attachment &&
      (error instanceof HttpError ||
        (error instanceof Error && /timed out/i.test(error.message)) ||
        (error instanceof GrammyError && error.error_code >= 500))
    ) {
      return {
        kind: "unconfirmed",
        code: "upload_unconfirmed",
        attachmentError: "未取得 Telegram 的消息回执。",
      };
    }
    if (
      !(
        error instanceof GrammyError ||
        error instanceof HttpError ||
        error instanceof AttachmentError
      )
    )
      return;
    const code = error instanceof GrammyError ? error.error_code : error.name;
    if (error instanceof GrammyError && error.error_code === 401) {
      logFailure(error);
      return { kind: "disconnected", code };
    }
    if (
      error instanceof AttachmentError ||
      (error instanceof GrammyError &&
        error.error_code >= 400 &&
        error.error_code < 500 &&
        error.error_code !== 429)
    )
      return {
        kind: "permanent",
        code,
        attachmentError:
          error instanceof AttachmentError
            ? error.message
            : "Telegram 拒绝接收附件，原文件仍保留在生成位置。",
      };
    const wait = Math.max(
      Math.ceil((retryAfterAt - Date.now()) / 1_000),
      error instanceof GrammyError ? (error.parameters.retry_after ?? 0) : 0,
    );
    return { kind: "retry", code, ...(wait > 0 && { retryAfterSeconds: wait, rateLimited: true }) };
  }

  function track<T>(request: Promise<T>) {
    inFlight.add(request);
    return request.finally(() => inFlight.delete(request));
  }

  return {
    deliver: (reply: ImReply) => track(deliver(reply)),
    preview: (source: ImSource) => track(preview(source)),
    classifyDeliveryError,
    prepareAttachments: createTelegramAttachmentLoader(bot.api, config.token, agent),
    async initialize() {
      try {
        return await retryConnection(async () => {
          bot.botInfo = await bot.api.getMe();
          if (polling.signal.aborted) return;
          if ((await bot.api.getWebhookInfo()).url) {
            logger.error("Webhook configured. Remove it before starting long polling.");
            throw new Error("Bot has an active webhook.");
          }
          const commands = commandMenu(capabilities);
          await bot.api.setMyCommands(commands);
          await bot.api.setMyCommands(commands, { scope: { type: "all_private_chats" } });
          await bot.api.setChatMenuButton({ menu_button: { type: "commands" } });
          if (polling.signal.aborted) return;
          return {
            platform: "telegram",
            accountId: String(bot.botInfo.id),
            userId: String(config.ownerId),
          };
        });
      } catch (error) {
        if (polling.signal.aborted && error instanceof HttpError) return;
        logFailure(error);
        throw error;
      }
    },
    async start() {
      const workers: Promise<void>[] = [];
      try {
        if (polling.signal.aborted) return;
        logger.info({ botId: bot.botInfo.id }, "Telegram polling started");
        const source = {
          platform: "telegram",
          accountId: String(bot.botInfo.id),
          userId: String(config.ownerId),
        };
        retryAfterAt = Math.max(retryAfterAt, state.replyRetryAt(source));
        workers.push(
          (async () => {
            let offset = 0;
            while (!polling.signal.aborted) {
              const updates = await retryConnection(
                () =>
                  bot.api.getUpdates({
                    offset,
                    timeout: 30,
                    allowed_updates: ["message", "callback_query"],
                  }),
                { retryPollingConflict: true },
              );
              if (!updates || polling.signal.aborted) return;
              state.confirmUpdates(
                source,
                (eventId) => updates.length === 0 || Number(eventId) < offset,
              );
              for (const update of updates) {
                if (polling.signal.aborted) return;
                await bot.handleUpdate(update);
              }
              if (polling.signal.aborted) return;
              offset = updates.reduce(
                (next, update) => Math.max(next, update.update_id + 1),
                offset,
              );
            }
          })(),
          (async () => {
            let nextTypingAt = 0;
            while (!polling.signal.aborted) {
              if (
                Date.now() >= nextTypingAt &&
                state
                  .activeTasks(source)
                  .some(
                    (task) =>
                      ["dispatching", "running"].includes(task.status) &&
                      !task.interactions.some((item) => item.blocking),
                  )
              ) {
                nextTypingAt = Date.now() + 4_000;
                try {
                  await bot.api.sendChatAction(config.ownerId, "typing");
                } catch (error) {
                  if (polling.signal.aborted) return;
                  if (error instanceof GrammyError && error.parameters.retry_after !== undefined)
                    nextTypingAt = Math.max(
                      nextTypingAt,
                      Date.now() + error.parameters.retry_after * 1_000,
                    );
                  logger.warn(
                    {
                      errorType: error instanceof Error ? error.name : "UnknownError",
                      errorCode: error instanceof GrammyError ? error.error_code : undefined,
                    },
                    "Telegram typing update failed; task continues",
                  );
                }
              }
              await setTimeout(250);
            }
          })(),
        );
        await Promise.all(workers);
      } catch (error) {
        if (
          polling.signal.aborted &&
          error instanceof HttpError &&
          error.error instanceof Error &&
          error.error.name === "AbortError"
        )
          return;
        logFailure(error);
        if (error instanceof GrammyError && [401, 409].includes(error.error_code)) return;
        throw error;
      } finally {
        polling.abort();
        await Promise.allSettled(workers);
      }
    },
    async stop() {
      polling.abort();
      await Promise.allSettled(inFlight);
      agent.destroy();
    },
  };
}
