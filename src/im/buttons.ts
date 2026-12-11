import type { CoreState } from "../core/state.js";
import { type IncomingMessage, listPageSize, type MessageId } from "../core/types.js";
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
  const page = data.match(/^([ld]):([0-9a-f-]{36}):(\d+)$/);
  if (page?.[2])
    return {
      type: page[1] === "d" ? "cwdPage" : "sessionPage",
      id: page[2],
      page: Number(page[3]),
      messageId,
    };

  const session = data.match(/^s:(\S+)$/u);
  if (session?.[1]) return { type: "session", id: session[1] };

  const selection = data.match(/^([pmca]):([0-9a-f-]{36}):(\d+)$/);
  if (selection?.[2])
    return {
      type:
        selection[1] === "p"
          ? "permissions"
          : selection[1] === "c"
            ? "cwd"
            : selection[1] === "a"
              ? "agent"
              : "model",
      id: selection[2],
      optionIndex: Number(selection[3]),
      messageId,
    };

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
  const list = reply.sessionMenu ?? reply.cwdMenu;
  if (list && list.expiresAt > now) {
    const offset = reply.cwdMenu ? list.page * listPageSize : 0;
    const options = list.options.slice(offset, offset + listPageSize);
    const rows = options.map((option, index) => {
      const label = truncateButtonLabel(
        option.label,
        reply.cwdMenu
          ? () =>
              `${option.label.startsWith("✓ ") ? "✓ " : ""}…${[...option.id].slice(-46).join("")}`
          : undefined,
      );
      return [
        {
          text: `${index + 1}. ${label}`,
          data: reply.cwdMenu ? `c:${list.id}:${offset + index}` : `s:${option.id}`,
        },
      ];
    });
    const navigation: Button[] = [];
    const pageButton = (text: string, page: number) => ({
      text,
      data: `${reply.cwdMenu ? "d" : "l"}:${list.id}:${page}`,
    });
    if (list.page > 0) navigation.push(pageButton("‹ Previous", list.page - 1));
    const pages =
      reply.sessionMenu?.cursors.length ?? Math.ceil(list.options.length / listPageSize);
    if (list.page + 1 < pages) navigation.push(pageButton("Next ›", list.page + 1));
    if (navigation.length) rows.push(navigation);
    return rows;
  }

  const menu = reply.permissionMenu ?? reply.modelMenu ?? reply.agentMenu;
  const numbered = (label: string, index: number) => `${index + 1}. ${truncateButtonLabel(label)}`;
  if (menu && menu.expiresAt > now)
    return menu.options.map((option, index) => [
      {
        text: numbered(option.label, index),
        data: `${reply.modelMenu ? "m" : reply.agentMenu ? "a" : "p"}:${menu.id}:${index}`,
      },
    ]);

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
      text: numbered(option.label, index),
      data: `i:${interaction.id}:q${reply.questionIndex}_${index}`,
    },
  ]);
}

export function deliveryReceipt(reply: Reply, messageId: MessageId) {
  if (
    reply.messageId !== undefined &&
    !reply.taskId &&
    !reply.modelMenuId &&
    !reply.permissionMenuId &&
    !reply.agentMenuId &&
    !reply.sessionMenuId &&
    !reply.cwdMenuId
  )
    return;
  return {
    messageId,
    text: reply.text,
    ...(reply.interactionId ? { interactionId: reply.interactionId } : {}),
    ...(reply.questionIndex !== undefined ? { questionIndex: reply.questionIndex } : {}),
    ...(reply.promptEnd && reply.permissionMenuId
      ? { permissionMenuId: reply.permissionMenuId }
      : {}),
    ...(reply.promptEnd && reply.modelMenuId ? { modelMenuId: reply.modelMenuId } : {}),
    ...(reply.promptEnd && reply.agentMenuId ? { agentMenuId: reply.agentMenuId } : {}),
    ...(reply.promptEnd && reply.sessionMenuId ? { sessionMenuId: reply.sessionMenuId } : {}),
    ...(reply.promptEnd && reply.cwdMenuId ? { cwdMenuId: reply.cwdMenuId } : {}),
  };
}
