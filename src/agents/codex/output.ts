import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AgentAttachment } from "../../core/types.js";

const output = z.strictObject({ reply: z.string(), deliverFiles: z.array(z.string()) });

export function exportPrefix(sessionId: string, taskId: number) {
  const key = createHash("sha256")
    .update(JSON.stringify([sessionId, taskId]))
    .digest("hex");
  return join(tmpdir(), `tellrun-${key.slice(0, 24)}-`);
}

export function codexOutputSchema(prefix: string, receipt: string) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["reply", "deliverFiles"],
    properties: {
      reply: {
        type: "string",
        description: `Reply to the user in Markdown. For file-only delivery use an empty string. TellRun handles upload and confirmation. Never claim delivery without a receipt for that task. Latest attachment status in this chat: ${receipt || "No recorded receipt."}`,
      },
      deliverFiles: {
        type: "array",
        items: { type: "string" },
        description: `When the user wants files, write each requested file to the exact local path formed by appending its filename to ${JSON.stringify(prefix)}. For an existing file, stage a private copy there. List only those filenames here. TellRun uploads the bytes to the current chat. Use [] when no files were requested.`,
      },
    },
  };
}

export function parseCodexOutput(text: string) {
  if (!text.trimStart().startsWith("{")) return;
  try {
    return output.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

// The schema puts the visible reply first. Only stream complete JSON string escapes.
export function visibleCodexText(text: string) {
  const start = text.trimStart();
  if (!start.startsWith("{")) return text;
  const match = /^\{\s*"reply"\s*:\s*"((?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)/su.exec(start);
  if (!match) return "";
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return "";
  }
}

export function exportedFiles(names: string[], prefix: string): AgentAttachment[] {
  return [...new Set(names)].map((name) => {
    if (!name || name === "." || name === ".." || /[/\\\p{Cc}]/u.test(name))
      throw new Error("Codex 提供了无效的附件文件名。");
    return { name, path: prefix + name, kind: /\.(?:jpe?g|png)$/iu.test(name) ? "image" : "file" };
  });
}
