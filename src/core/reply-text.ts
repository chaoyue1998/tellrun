function* chunks(text: string, limit: number) {
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + limit, text.length);
    // Keep menu options and the final /pick instruction together on their own lines.
    if (end < text.length) {
      const newline = text.slice(start, end).lastIndexOf("\n");
      if (newline >= limit / 2) end = start + newline + 1;
    }
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield text.slice(start, end);
    start = end;
  }
}

function markdownParts(text: string, limit: number) {
  const parts: string[] = [];
  const chunkSize = Math.max(2, Math.floor(limit / 3));
  let part = "";
  let fence: { marker: string; opening: string } | undefined;
  for (const [line] of text.matchAll(/[^\n]*\n|[^\n]+$/gu)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n)?$/u);
    let nextFence = fence;
    if (
      !fence &&
      marker?.[1] &&
      marker[2] !== undefined &&
      line.length <= Math.min(256, chunkSize - 2)
    ) {
      if (marker[1].startsWith("~") || !marker[2].includes("`"))
        nextFence = { marker: marker[1], opening: line.trimEnd() };
    } else if (
      fence &&
      marker?.[1] &&
      marker[1][0] === fence.marker[0] &&
      marker[1].length >= fence.marker.length &&
      !marker[2]?.trim()
    )
      nextFence = undefined;

    for (const chunk of chunks(line, chunkSize)) {
      const closingLength = nextFence ? nextFence.marker.length + 1 : 0;
      if (part && part.length + chunk.length + closingLength > limit) {
        parts.push(part + (fence ? `${part.endsWith("\n") ? "" : "\n"}${fence.marker}` : ""));
        part = fence ? `${fence.opening}\n` : "";
      }
      part += chunk;
    }
    fence = nextFence;
  }
  if (part) parts.push(part);
  return parts;
}

export function splitReply(text: string, heading: string, limit: number, markdown: boolean) {
  if (heading.length + text.length <= limit) return [heading + text];
  const digits = String(heading.length + text.length).length;
  const separator = markdown ? "\n\n" : "\n";
  const pageLabelLength = 2 * digits + 3 + separator.length;
  if (limit - heading.length - pageLabelLength < 8) {
    text = heading + text;
    heading = "";
  }
  const numbered = limit - pageLabelLength >= 8;
  const bodyLimit = limit - heading.length - (numbered ? pageLabelLength : 0);
  const parts = markdown ? markdownParts(text, bodyLimit) : [...chunks(text, bodyLimit)];
  return parts.map(
    (part, index) =>
      heading + (numbered ? `(${index + 1}/${parts.length})${separator}` : "") + part,
  );
}
