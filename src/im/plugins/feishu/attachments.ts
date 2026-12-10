import { randomUUID } from "node:crypto";
import { access, constants, stat } from "node:fs/promises";
import type { Readable } from "node:stream";
import type { LarkChannel, NormalizedMessage } from "@larksuiteoapi/node-sdk";
import { AttachmentError } from "../../../core/attachments.js";
import type { AgentAttachment, Attachment } from "../../../core/types.js";
import { createAttachmentLoader } from "../../../storage/attachments.js";

const maxImageBytes = 10 * 1024 * 1024;
const maxUploadBytes = 30 * 1024 * 1024;

export function feishuAttachments(
  message: Pick<NormalizedMessage, "messageId" | "resources">,
): Attachment[] {
  return message.resources.flatMap((resource) => {
    if (resource.type !== "image" && resource.type !== "file") return [];
    return [
      {
        id: randomUUID(),
        fileId: resource.fileKey,
        sourceMessageId: message.messageId,
        name: resource.fileName || (resource.type === "image" ? "image" : "attachment"),
        kind: resource.type,
        size: null,
      },
    ];
  });
}

export function createFeishuAttachmentLoader(channel: Pick<LarkChannel, "rawClient">) {
  return createAttachmentLoader({
    async download(attachment, signal) {
      const { fileId, sourceMessageId } = attachment;
      if (!sourceMessageId || !/^[\w-]+$/.test(sourceMessageId) || !/^[\w-]+$/.test(fileId))
        throw new AttachmentError("Invalid Feishu attachment reference. Resend the attachment.");
      // The generated messageResource.get helper cannot cancel a pending HTTP request.
      return channel.rawClient.request<Readable>({
        url: `/open-apis/im/v1/messages/${sourceMessageId}/resources/${fileId}`,
        method: "GET",
        params: { type: attachment.kind },
        responseType: "stream",
        signal,
      });
    },
  });
}

export async function sendFeishuAttachment(
  channel: Pick<LarkChannel, "send">,
  chatId: string,
  attachment: AgentAttachment,
) {
  const [file] = await Promise.all([
    stat(attachment.path),
    access(attachment.path, constants.R_OK),
  ]).catch(() => {
    throw new AttachmentError(
      "Cannot read the attachment. Check that the file is still available.",
    );
  });
  if (!file.isFile() || file.size === 0)
    throw new AttachmentError("Attachment must be a nonempty file.");
  if (file.size > maxUploadBytes)
    throw new AttachmentError("Attachment exceeds the 30 MB Feishu upload limit.");
  const media =
    attachment.kind === "image" && file.size <= maxImageBytes
      ? { image: { source: attachment.path } }
      : { file: { source: attachment.path, fileName: attachment.name } };
  return (await channel.send(chatId, media)).messageId;
}
