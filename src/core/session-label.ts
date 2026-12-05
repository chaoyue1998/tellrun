const placeholderSessionNames = new Set(["New session", "Untitled session"]);
const headingNameLimit = 20;
const headingNameSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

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
  let name = normalizeSessionName(sessionName);
  if (name && name.length > headingNameLimit) {
    const characters = Array.from(headingNameSegmenter.segment(name), ({ segment }) => segment);
    if (characters.length > headingNameLimit) {
      const shortened = characters
        .slice(0, headingNameLimit - 1)
        .join("")
        .trimEnd();
      name = `${shortened}…`;
    }
  }
  const label = markdown ? name?.replace(/[\\`*_[\]<>~|]/gu, "\\$&") : name;
  return [prefix, agentName, label].filter(Boolean).join(" · ");
}
