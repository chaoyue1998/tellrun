import { readFile } from "node:fs/promises";
import type { AgentAttachment } from "../core/types.js";

export type AgyContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function detectImageMimeType(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString("ascii").startsWith("GIF8"))
    return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  return undefined;
}

export async function createAgyInput(
  prompt: string,
  attachments: AgentAttachment[] = [],
): Promise<AgyContentBlock[]> {
  const text = attachments.length
    ? [
        prompt.trim() || "Files:",
        ...attachments.map(
          (attachment) =>
            `- ${JSON.stringify(attachment.name)} (${attachment.kind}): ${JSON.stringify(attachment.path)}`,
        ),
      ].join("\n")
    : prompt;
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
