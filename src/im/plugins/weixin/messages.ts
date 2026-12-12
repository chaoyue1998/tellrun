import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parseChatText } from "../../../core/commands.js";
import type { Attachment, ChannelIdentity, IncomingMessage } from "../../../core/types.js";
import type { ImReply } from "../../plugin.js";
import { botRequest, WeixinError } from "./api.js";
import { uploadWeixinAttachment, weixinAttachment } from "./attachments.js";
import type { WeixinConfig } from "./config.js";
import { formatWeixinMarkdown } from "./format.js";

const textSchema = z.object({ text: z.string().nullish() });
const itemSchema = z.object({
  type: z.number(),
  msg_id: z.string().optional(),
  text_item: textSchema.nullish(),
  voice_item: textSchema.nullish(),
  image_item: z.unknown().optional(),
  file_item: z.unknown().optional(),
  ref_msg: z
    .object({
      svr_id: z.string().nullish(),
      message_item: z
        .object({ msg_id: z.string().nullish(), text_item: textSchema.nullish() })
        .nullish(),
    })
    .nullish(),
});
const messageSchema = z.object({
  message_id: z.string().optional(),
  client_id: z.string().optional(),
  seq: z.string().optional(),
  from_user_id: z.string(),
  to_user_id: z.string().optional(),
  group_id: z.string().nullish(),
  message_type: z.literal(1),
  message_state: z.literal(2).optional(),
  delete_time_ms: z.number().nullish(),
  context_token: z.string().nullish(),
  item_list: z.array(itemSchema).default([]),
});
const sentSchema = z
  .object({ message_id: z.string().nullish(), ret: z.number().nullish() })
  .refine((result) => result.ret === 0 || Boolean(result.message_id));

function incomingContent(items: z.infer<typeof itemSchema>[]): IncomingMessage["content"] {
  const attachments: Attachment[] = [];
  const parts: string[] = [];
  let quote: z.infer<typeof itemSchema>["ref_msg"];
  let transcribed = false;
  for (const item of items) {
    if (item.type === 1 && item.text_item?.text) {
      parts.push(item.text_item.text);
      quote ??= item.ref_msg;
    } else if (item.type === 3) {
      const transcript = item.voice_item?.text?.trim();
      if (!transcript)
        return {
          type: "unsupported",
          reason: "WeChat did not include a voice transcript. Please resend as text.",
        };
      transcribed = true;
      parts.push(transcript);
    } else if (item.type === 2 || item.type === 4) {
      const attachment = weixinAttachment(item);
      if (!attachment) return { type: "unsupported" };
      attachments.push(attachment);
    }
  }
  const text = parts.join("\n").trim();
  if (attachments.length) return { type: "attachments", attachments, text };
  if (!text) return { type: "unsupported" };
  // Speech recognition must never select an option, approve a request or run a chat command.
  if (transcribed) return { type: "text", text, transcribed };
  const id = quote?.svr_id || quote?.message_item?.msg_id || undefined;
  const content = parseChatText(text, id, "numbered");
  if (quote && content.type === "text") {
    const original = quote.message_item?.text_item?.text;
    if (original || !id) content.replyToText = original ?? "";
  }
  return content;
}

export function readWeixinMessage(
  channel: ChannelIdentity,
  raw: unknown,
): IncomingMessage | undefined {
  const message = messageSchema.safeParse(raw).data;
  if (
    !message ||
    message.from_user_id !== channel.userId ||
    message.group_id ||
    message.delete_time_ms ||
    (message.to_user_id && message.to_user_id !== channel.accountId)
  )
    return;
  const eventId =
    message.message_id ||
    message.item_list.find((item) => item.msg_id)?.msg_id ||
    message.client_id ||
    message.seq;
  if (!eventId) return;
  return {
    channel,
    eventId,
    ...(message.context_token && { replyContext: message.context_token }),
    content: incomingContent(message.item_list),
  };
}

export async function sendWeixinMessage(
  config: WeixinConfig,
  reply: ImReply,
  context: string | undefined,
  signal: AbortSignal,
) {
  const item = reply.attachment
    ? await uploadWeixinAttachment(config, reply.attachment, signal)
    : {
        type: 1,
        text_item: { text: reply.markdown ? formatWeixinMarkdown(reply.text) : reply.text },
      };
  const clientId = randomUUID();
  const msg = {
    from_user_id: "",
    to_user_id: config.ownerId,
    client_id: clientId,
    message_type: 2,
    message_state: 2,
    context_token: context,
    item_list: [item],
  };
  try {
    const sent = await botRequest(config, "sendmessage", { msg }, sentSchema, signal);
    return sent.message_id || (reply.attachment ? "" : clientId);
  } catch (error) {
    if (
      error instanceof WeixinError &&
      (error.code === "invalid_response" ||
        (reply.attachment && (typeof error.code === "string" || error.code >= 500)))
    )
      throw new WeixinError("send_unconfirmed");
    throw error;
  }
}
