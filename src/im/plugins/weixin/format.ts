// The outbox has already split Markdown at the platform limit and reopened fenced
// blocks on each page. Keep every replacement at most as long as its input.
export function formatWeixinMarkdown(text: string) {
  let fence: string | undefined;
  return text
    .split(/\r?\n/u)
    .map((line) => {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
      if (fence) {
        if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) {
          fence = undefined;
          return "──";
        }
        return line;
      }
      if (marker?.[1] && !(marker[1].startsWith("`") && marker[2]?.includes("`"))) {
        fence = marker[1];
        const language = marker[2]?.trim();
        return language ? `── ${language}` : "──";
      }
      return line
        .replace(/^#{1,6}\s+(.+)$/u, "【$1】")
        .replace(/^(\s*)[-*+]\s+/u, "$1• ")
        .replace(
          /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\\([\\`*_[\]<>~|])/gu,
          (_, code, bold, label, url, escaped) => code ?? bold ?? escaped ?? `${label} (${url})`,
        );
    })
    .join("\n");
}
