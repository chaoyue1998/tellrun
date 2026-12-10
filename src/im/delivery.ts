import { setTimeout } from "node:timers/promises";
import type { Logger } from "pino";
import type { CoreState } from "../core/state.js";
import type { MessageId } from "../core/types.js";
import { deliveryReceipt, replyButtons } from "./buttons.js";
import type { ImConnection, ImSource } from "./plugin.js";

export type DeliveryState = Pick<
  CoreState,
  "claimReply" | "removeReply" | "retryReply" | "replyRetryAt"
>;

export async function deliverReplies(
  kind: "priority" | "text" | "attachment",
  source: ImSource,
  connection: Pick<ImConnection, "deliver" | "classifyDeliveryError" | "preview">,
  state: DeliveryState,
  logger: Logger,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    const reply = state.claimReply(source, kind);
    if (!reply) {
      if (kind === "text" && connection.preview && state.replyRetryAt(source) <= Date.now())
        await connection.preview(source);
      await setTimeout(100);
      continue;
    }
    let messageId: MessageId;
    const payload = {
      chatId: reply.chatId,
      text: reply.text,
      markdown: Boolean(reply.markdown),
      messageId: reply.messageId,
      attachment: reply.attachment,
      buttons: replyButtons(reply),
      resendOnMissingEdit: reply.taskId !== undefined,
    };
    try {
      messageId = await connection.deliver(payload);
    } catch (error) {
      const failure = connection.classifyDeliveryError?.(error);
      if (!failure) {
        if (!signal.aborted) throw error;
        state.retryReply(reply.id, 0);
        return;
      }
      logger.warn(
        {
          platform: source.platform,
          outboxId: reply.id,
          outcome: failure.kind,
          code: failure.code,
        },
        "IM delivery failed",
      );
      if (failure.kind === "disconnected") {
        state.retryReply(reply.id, 0);
        return;
      }
      if (failure.kind === "retry") {
        const seconds =
          failure.retryAfterSeconds ?? Math.min(60, 2 ** Math.min(reply.attempts + 1, 6));
        state.retryReply(reply.id, seconds, failure.rateLimited);
      } else {
        const detail = failure.attachmentError ? `\n${failure.attachmentError}` : "";
        const notice = reply.attachment
          ? `${reply.text ? `${reply.text}\n\n` : ""}附件发送失败：${reply.attachment.name}${detail}`
          : undefined;
        state.removeReply(reply.id, undefined, notice);
      }
      continue;
    }
    state.removeReply(reply.id, deliveryReceipt(reply, messageId));
  }
}
