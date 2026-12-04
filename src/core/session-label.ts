const placeholderSessionNames = new Set(["New session", "Untitled session"]);

export function truncateChars(text: string, limit: number) {
  return [...text].slice(0, limit).join("");
}

export function normalizeSessionName(name: string | undefined) {
  const normalized = name?.trim().replace(/\s+/gu, " ");
  return normalized ? truncateChars(normalized, 120) : undefined;
}

export function isPlaceholderSessionName(name: string | undefined) {
  const normalized = normalizeSessionName(name);
  return !normalized || placeholderSessionNames.has(normalized);
}

export function formatSessionHeading(
  prefix: string,
  agentName: string,
  sessionName: string | undefined,
  markdown = false,
) {
  const name = normalizeSessionName(sessionName);
  const label = markdown ? name?.replace(/[\\`*_[\]<>~|]/gu, "\\$&") : name;
  return [prefix, agentName, label].filter(Boolean).join(" · ");
}
