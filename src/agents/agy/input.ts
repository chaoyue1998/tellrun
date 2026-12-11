import { readFile } from "node:fs/promises";
import { detectImageMimeType } from "../../core/attachments.js";
import type { AgentAttachment } from "../../core/types.js";
import { formatPromptWithAttachments } from "../../utils/input.js";

export type AgyContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export async function createAgyInput(
  prompt: string,
  attachments: AgentAttachment[] = [],
): Promise<AgyContentBlock[]> {
  const text = formatPromptWithAttachments(prompt, attachments, "Files:");
  const blocks: AgyContentBlock[] = [{ type: "text", text }];
  for (const attachment of attachments) {
    if (attachment.kind !== "image") continue;
    try {
      const bytes = await readFile(attachment.path);
      const mimeType = detectImageMimeType(bytes);
      if (mimeType) blocks.push({ type: "image", data: bytes.toString("base64"), mimeType });
    } catch {}
  }
  return blocks;
}
