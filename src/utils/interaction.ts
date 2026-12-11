import { randomUUID } from "node:crypto";
import type { AgentInteraction } from "../core/types.js";

export const noApprovalOptionsError =
  "No supported approval options. Handle locally before sending a new message.";

export function createApprovalInteraction(text = ""): AgentInteraction {
  return {
    id: randomUUID(),
    kind: "approval",
    text,
    expiresAt: null,
    blocking: true,
    choices: [],
    questions: [],
  };
}

export function unsupportedInteraction() {
  return {
    error: "Unsupported request. Handle locally before sending a new message.",
    unsupported: true as const,
  };
}

export function checkInteractionSize(interaction: AgentInteraction) {
  if (JSON.stringify(interaction).length > 64_000) {
    return { error: "Request too large. Handle locally before sending a new message." };
  }
}
