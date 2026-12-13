import { menuPage } from "../core/choices.js";
import type { CoreState } from "../core/state.js";
import type { IncomingMessage, MessageId } from "../core/types.js";
import { truncateText } from "../utils/text.js";

type Reply = NonNullable<ReturnType<CoreState["claimReply"]>>;
type Button = { text: string; data: string };
const buttonLabelLimit = 50;

function truncateButtonLabel(
  label: string,
  onOverflow = (characters: readonly string[]) => characters.slice(0, buttonLabelLimit).join(""),
) {
  return truncateText(label, buttonLabelLimit, { unit: "codePoint", onOverflow });
}

export function parseButton(
  data: string,
  messageId: MessageId,
): IncomingMessage["content"] | undefined {
  const menu = data.match(/^m:([0-9a-f-]{36}):([1-9]\d*|prev|next)$/u);
  if (menu?.[1] && menu[2]) return { type: "menu", id: menu[1], answer: menu[2], messageId };

  const action = data.match(/^i:([0-9a-f-]{36}):(?:a(\d+)|q(\d+)_(\d+))$/);
  if (action?.[1])
    return {
      type: "interaction",
      id: action[1],
      messageId,
      action: action[2] !== undefined ? "approval" : "option",
      optionIndex: Number(action[2] ?? action[4]),
      ...(action[3] !== undefined ? { questionIndex: Number(action[3]) } : {}),
    };
}

export function replyButtons(reply: Reply): Button[][] {
  if (!reply.supportsButtons || !reply.promptEnd) return [];
  const now = Date.now();
  const { menu } = reply;
  if (menu && menu.expiresAt > now) {
    const { options, pages, page } = menuPage(menu);
    const data = (answer: string | number) => `m:${menu.id}:${answer}`;
    const rows = options.map((option, index) => {
      const label = truncateButtonLabel(
        option.label,
        "page" in menu && !("cursors" in menu)
          ? () =>
              `${option.label.startsWith("✓ ") ? "✓ " : ""}…${[...option.id].slice(-46).join("")}`
          : undefined,
      );
      return [{ text: `${index + 1}. ${label}`, data: data(index + 1) }];
    });
    const navigation: Button[] = [];
    if (page > 0) navigation.push({ text: "‹ Previous", data: data("prev") });
    if (page + 1 < pages) navigation.push({ text: "Next ›", data: data("next") });
    if (navigation.length) rows.push(navigation);
    return rows;
  }

  const interaction = reply.interaction;
  if (
    reply.messageId !== undefined ||
    interaction?.status !== "pending" ||
    (interaction.expiresAt !== null && interaction.expiresAt <= now)
  )
    return [];
  if (interaction.kind === "approval")
    return interaction.choices.map((choice, index) => [
      { text: choice.label, data: `i:${interaction.id}:a${index}` },
    ]);
  return (interaction.questions[reply.questionIndex ?? -1]?.options ?? []).map((option, index) => [
    {
      text: `${index + 1}. ${truncateButtonLabel(option.label)}`,
      data: `i:${interaction.id}:q${reply.questionIndex}_${index}`,
    },
  ]);
}
