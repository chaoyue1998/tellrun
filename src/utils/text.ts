const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function truncateText(
  text: string,
  limit: number,
  {
    unit = "grapheme",
    onOverflow,
  }: {
    unit?: "grapheme" | "codePoint";
    onOverflow?: (characters: readonly string[]) => string;
  } = {},
) {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;

  const characters =
    unit === "codePoint"
      ? [...text]
      : Array.from(graphemeSegmenter.segment(text), ({ segment }) => segment);
  if (characters.length <= limit) return text;

  return onOverflow?.(characters) ?? `${characters.slice(0, limit - 1).join("")}…`;
}
