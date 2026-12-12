import type { State } from "./schema.js";
import { type AgentOption, type IncomingMessage, listPageSize, type MessageId } from "./types.js";

type Channel = State["channels"][number];
type Content = IncomingMessage["content"];

// Include the page or question so an earlier reply cannot act on a different set of options.
function choiceCode(id: string, index?: number) {
  return id.slice(0, 8) + (index === undefined ? "" : `-${index + 1}`);
}

export function choiceHint(id: string, index?: number, freeText = false) {
  const answer = freeText ? "a number or your answer" : "the option number";
  return `Quote this message with ${answer}, or send /pick ${choiceCode(id, index)} <answer>.`;
}

export interface MenuOptions {
  id: string;
  options: AgentOption[];
  page?: number;
  cursors?: (string | null)[];
}

export function menuPage(menu: MenuOptions) {
  // Agents page the session list at the source. Directory lists are paged locally.
  const offset = menu.cursors ? 0 : (menu.page ?? 0) * listPageSize;
  const options =
    menu.page === undefined ? menu.options : menu.options.slice(offset, offset + listPageSize);
  const pages = menu.cursors?.length ?? Math.ceil(menu.options.length / listPageSize);
  return { offset, options, pages };
}

export function numberedMenu(menu: MenuOptions, allowDirect: boolean) {
  const { options, pages } = menuPage(menu);
  const lines = options.map((option, index) => `${index + 1}. ${option.label}`);
  if (menu.page !== undefined) {
    if (menu.page > 0) lines.push("prev · Previous page");
    if (menu.page + 1 < pages) lines.push("next · Next page");
  }
  if (allowDirect) lines.push("If this is the only open menu or request, just send the number.");
  return [...lines, choiceHint(menu.id, menu.page)].join("\n");
}

export function resolveNumberedChoice(
  state: Pick<State, "interactions" | "tasks">,
  channel: Channel,
  input: Content,
): Content | string {
  if (input.type === "text" && input.transcribed) return input;
  const pick = input.type === "command" && input.name === "pick";
  const quote = input.type === "text" ? input.replyToMessageId : undefined;
  const quotedText = input.type === "text" ? input.replyToText : undefined;
  const direct = !pick && quote === undefined && quotedText === undefined;
  if (direct && (input.type !== "text" || !/^[1-9]\d*$/u.test(input.text.trim()))) return input;
  const match = pick ? input.args.match(/^(\S+)\s+([\s\S]+)$/u) : undefined;
  const answer = (input.type === "text" ? input.text : match?.[2])?.trim();
  if (!answer) return "Use /pick <code> <answer> with the code shown in the message.";

  function matches(id: string, message: { messageId: MessageId; text: string }, index?: number) {
    const code = choiceCode(id, index);
    if (pick) return match?.[1] === code;
    if (quote === message.messageId) return true;
    // Some transports omit the server ID on send. Only accept the full delivered
    // prompt, including this page's code. A partial quote must not resolve a request.
    return quotedText === message.text && quotedText.includes(`/pick ${code} <answer>`);
  }

  const now = Date.now();
  const pending = state.interactions.filter(
    (interaction) =>
      interaction.status === "pending" &&
      (interaction.expiresAt === null || interaction.expiresAt > now) &&
      state.tasks.some((task) => task.id === interaction.taskId && task.channelId === channel.id),
  );
  const menus = [
    ["agent", channel.agentMenu],
    ["permissions", channel.permissionMenu],
    ["model", channel.modelMenu],
    ["session", channel.sessionMenu],
    ["cwd", channel.cwdMenu],
  ] as const;
  if (direct) {
    const current = menus.filter(([, menu]) => menu && menu.expiresAt > now);
    if (!current.length && !pending.length) return input;
    const only = current[0];
    if (pending.length || current.length !== 1 || !only || only[0] === "permissions")
      return "Quote the specific prompt or send /pick <code> <answer>.";
    if (!only[1]?.messages.length || ("loading" in only[1] && only[1].loading))
      return "Menu loading. Wait for the options, then try again.";
  }

  const actions: Content[] = [];
  for (const interaction of pending) {
    const message = interaction.messages.findLast((row) =>
      matches(interaction.id, row, row.questionIndex),
    );
    if (message) actions.push({ type: "text", text: answer, replyToMessageId: message.messageId });
  }

  for (const [type, menu] of menus) {
    if (!menu || menu.expiresAt <= now || ("loading" in menu && menu.loading)) continue;
    const page = "page" in menu ? menu.page : undefined;
    const message = menu.messages.at(-1);
    if (!message || (!direct && !matches(menu.id, message, page))) continue;
    const { messageId } = message;
    if (page !== undefined && (answer === "prev" || answer === "next")) {
      actions.push({
        type: type === "session" ? "sessionPage" : "cwdPage",
        id: menu.id,
        messageId,
        page: page + (answer === "next" ? 1 : -1),
      });
      continue;
    }
    const index = Number(answer) - 1;
    const { offset, options } = menuPage(menu);
    const option = options[index];
    if (!/^[1-9]\d*$/u.test(answer) || !option)
      return "Invalid choice. Reply with one of the listed options.";
    if (type === "session") actions.push({ type, id: option.id });
    else actions.push({ type, id: menu.id, messageId, optionIndex: offset + index });
  }
  return actions.length === 1 && actions[0]
    ? actions[0]
    : "Choice expired or unavailable. Send /pick <code> <answer> from the current prompt or reopen the menu.";
}
