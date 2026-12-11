import { basename } from "node:path";
import { sandboxFileRoot } from "../../core/attachments.js";
import type { AgentAttachment } from "../../core/types.js";

const localLink =
  /\\.|(`+).*?\1(?!`)|!?\[([^\]\r\n]+)\]\(<?(sandbox:\/mnt\/data\/[^\s<>()]+)>?\)|<(sandbox:\/mnt\/data\/[^\s<>]+)>|(?<!\S)\((sandbox:\/mnt\/data\/[^\s<>()]+)\)|^\s*(sandbox:\/mnt\/data\/[^\s<>()]+)\s*$/gu;

export function extractSandboxLinks(text: string) {
  const attachments: AgentAttachment[] = [];
  let fence: string | undefined;
  const reply = text.split("\n").flatMap((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
      return [line];
    }
    if (marker?.[1]) {
      fence = marker[1];
      return [line];
    }
    if (/^(?: {4}|\t)/u.test(line) || line.trimStart().startsWith(">")) return [line];
    const content = line.trim().replace(/^(?:[-+*]|\d+[.)])\s+/u, "");
    const visible = line.replace(
      localLink,
      (match: string, _ticks, label, link, auto, wrapped, bare) => {
        const uri: string | undefined = link ?? auto ?? wrapped ?? bare;
        if (!uri || /[?#]/u.test(uri)) return match;
        let path: string;
        try {
          path = decodeURIComponent(uri.slice("sandbox:".length));
        } catch {
          return match;
        }
        const relative = path.slice(sandboxFileRoot.length + 1);
        if (
          !path.startsWith(`${sandboxFileRoot}/`) ||
          /[\\\p{Cc}]/u.test(relative) ||
          relative.split("/").some((part) => !part || part === "." || part === "..")
        )
          return match;
        const name = basename(path);
        attachments.push({ name, path, kind: /\.(?:jpe?g|png)$/iu.test(name) ? "image" : "file" });
        return content === match.trim() ? "" : (label ?? name);
      },
    );
    return visible !== line && /^\s*(?:[-+*]|\d+[.)])?\s*$/u.test(visible) ? [] : [visible];
  });
  return { text: reply.join("\n"), attachments };
}
