import type { AgentAttachment } from "../core/types.js";

export function formatPromptWithAttachments(
  prompt: string,
  attachments: readonly AgentAttachment[],
  emptyPrompt: string,
) {
  if (!attachments.length) return prompt;
  return [
    prompt.trim() || emptyPrompt,
    ...attachments.map(
      (attachment) =>
        `- ${JSON.stringify(attachment.name)} (${attachment.kind}): ${JSON.stringify(attachment.path)}`,
    ),
  ].join("\n");
}
