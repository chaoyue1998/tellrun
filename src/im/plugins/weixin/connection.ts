import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { AttachmentError } from "../../../core/attachments.js";
import { createAttachmentLoader } from "../../../storage/attachments.js";
import type { ImConnection, ImContext, ImDeliveryFailure, ImReply } from "../../plugin.js";
import { botRequest, WeixinError } from "./api.js";
import { downloadWeixinAttachment } from "./attachments.js";
import type { WeixinConfig } from "./config.js";
import { readWeixinMessage, sendWeixinMessage } from "./messages.js";
import { runWeixinTyping } from "./typing.js";

const updatesSchema = z.object({
  msgs: z
    .array(z.unknown())
    .nullish()
    .transform((items) => items ?? []),
  get_updates_buf: z.string().nullish(),
  longpolling_timeout_ms: z.number().int().nonnegative().nullish(),
});

export function createWeixinConnection(
  config: WeixinConfig,
  { state, handleMessage, reportStatus, logger }: ImContext,
): ImConnection {
  const source = { platform: "weixin", accountId: config.botId, userId: config.ownerId };
  const channel = { ...source, chatId: config.ownerId };
  const controller = new AbortController();
  const { signal } = controller;
  let pausedUntil = 0;
  const canDeliver = () => !signal.aborted && pausedUntil <= Date.now();

  function pauseAccount() {
    if (!canDeliver()) return;
    pausedUntil = Date.now() + 3_600_000;
    reportStatus("reconnecting", "Session expired. Rebind with tellrun setup.");
    logger.warn("WeChat session expired. Retry in one hour or rebind with tellrun setup.");
  }

  function disconnect() {
    if (signal.aborted) return;
    reportStatus("stopped", "Authorization failed. Rebind with tellrun setup.");
    logger.error("WeChat authorization failed. Run tellrun setup to rebind.");
    controller.abort();
  }

  async function poll() {
    let cursor = state.pollingState(channel).cursor ?? "";
    let timeout = 35_000;
    let retryMs = 1_000;
    while (!signal.aborted) {
      if (pausedUntil > Date.now()) {
        await delay(pausedUntil - Date.now(), undefined, { signal });
        continue;
      }
      let batch: z.infer<typeof updatesSchema>;
      try {
        batch = await botRequest(
          config,
          "getupdates",
          { get_updates_buf: cursor },
          updatesSchema,
          signal,
          timeout,
        );
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof WeixinError)) throw error;
        if (error.unauthorized) return disconnect();
        if (error.code === -14) {
          pauseAccount();
          continue;
        }
        if (error.code === "timeout") continue;
        if (!canDeliver()) continue;
        reportStatus("reconnecting", "Polling failed. Retrying automatically.");
        const wait = error.retryAfterSeconds ? error.retryAfterSeconds * 1000 : retryMs;
        logger.warn({ code: error.code, retryMs: wait }, "WeChat polling failed. Retrying.");
        await delay(wait, undefined, { signal });
        retryMs = Math.min(retryMs * 2, 30_000);
        continue;
      }
      if (signal.aborted) return;
      retryMs = 1_000;
      if (canDeliver()) reportStatus("online");
      if (batch.longpolling_timeout_ms)
        timeout = Math.min(120_000, batch.longpolling_timeout_ms + 5_000);
      for (const raw of batch.msgs) {
        if (signal.aborted) return;
        const message = readWeixinMessage(channel, raw);
        if (message) await handleMessage(message);
      }
      // A crash before this commit replays the batch. State.accept deduplicates its saved events.
      if (signal.aborted) return;
      if (batch.get_updates_buf) {
        cursor = batch.get_updates_buf;
        state.savePollCursor(channel, cursor);
      }
      if (!batch.msgs.length) await delay(200, undefined, { signal });
    }
  }

  async function deliver(reply: ImReply) {
    if (reply.chatId !== source.userId) throw new WeixinError("wrong_recipient");
    if (pausedUntil > Date.now()) throw new WeixinError("paused");
    return sendWeixinMessage(config, reply, state.pollingState(channel).replyContext, signal);
  }

  function classifyDeliveryError(error: unknown): ImDeliveryFailure | undefined {
    if (error instanceof AttachmentError)
      return { kind: "permanent", code: "attachment", attachmentError: error.message };
    if (!(error instanceof WeixinError)) return;
    const { code } = error;
    if (code === "send_unconfirmed")
      return { kind: "unconfirmed", code, attachmentError: "未取得微信的发送回执。" };
    if (error.unauthorized) {
      disconnect();
      return { kind: "disconnected", code };
    }
    if (code === -14) pauseAccount();
    // The connection owns this pause. Persisting it per reply would also delay a fresh binding.
    if (code === -14 || code === "paused") return { kind: "retry", code, retryAfterSeconds: 0 };
    if (code === 429)
      return {
        kind: "retry",
        code,
        rateLimited: true,
        retryAfterSeconds: error.retryAfterSeconds ?? 5,
      };
    if (code === "wrong_recipient" || (typeof code === "number" && code < 500 && code !== 408))
      return { kind: "permanent", code, attachmentError: "微信拒绝接收附件。" };
    return { kind: "retry", code };
  }

  return {
    async initialize() {
      return source;
    },
    async start() {
      logger.info("WeChat ClawBot polling started");
      const workers = [
        poll(),
        runWeixinTyping(config, channel, { state, logger }, canDeliver, signal),
      ];
      try {
        await Promise.all(workers);
      } catch (error) {
        if (!signal.aborted || !(error instanceof Error && error.name === "AbortError"))
          throw error;
      } finally {
        controller.abort();
        await Promise.allSettled(workers);
      }
    },
    stop() {
      controller.abort();
    },
    prepareAttachments: createAttachmentLoader({ download: downloadWeixinAttachment }),
    canDeliver,
    deliver,
    classifyDeliveryError,
  };
}
