import type { AgentAttachment } from "../../core/types.js";
import { formatPromptWithAttachments } from "../../utils/input.js";

export function createCodexInput(prompt: string, attachments: AgentAttachment[] = []) {
  const text = formatPromptWithAttachments(prompt, attachments, "files：");
  return [
    { type: "text" as const, text, text_elements: [] },
    ...attachments
      .filter((attachment) => attachment.kind === "image")
      .map((attachment) => ({
        type: "localImage" as const,
        path: attachment.path,
      })),
  ];
}
