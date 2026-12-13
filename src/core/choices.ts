import type { State } from "./schema.js";
import {
  type AgentModel,
  type AgentOption,
  type ImCapabilities,
  type IncomingMessage,
  listPageSize,
  localMessageIdPrefix,
  type MessageId,
} from "./types.js";

export const menuFields = {
  command: "commandMenu",
  agent: "agentMenu",
  permissions: "permissionMenu",
  model: "modelMenu",
  session: "sessionMenu",
  cwd: "cwdMenu",
} as const;

export type Channel = State["channels"][number];
export type MenuKind = keyof typeof menuFields;
export type Menu = NonNullable<Channel[(typeof menuFields)[MenuKind]]>;
type OpenMenu = { kind: MenuKind; menu: Menu };
type Input = IncomingMessage["content"];

// Session IDs, command arguments and settings come from the displayed options.
export type Action =
  | Exclude<Input, { type: "menu" | "command" }>
  | (Extract<Input, { type: "command" }> & { menuMessageId?: MessageId })
  | { type: "session"; id: string }
  | { type: "page"; kind: "session" | "cwd"; id: string; page: number }
  | {
      type: "model" | "permissions";
      id: string;
      option: AgentOption | AgentModel;
      messageId: MessageId;
    };

const kinds = Object.keys(menuFields) as MenuKind[];

export function openMenus(channel: Channel) {
  const result: OpenMenu[] = [];
  for (const kind of kinds) {
    const menu = channel[menuFields[kind]];
    if (menu) result.push({ kind, menu });
  }
  return result;
}

export function findMenu(channel: Channel, id: string | undefined) {
  if (id) return openMenus(channel).find(({ menu }) => menu.id === id);
}

export function menuPage(menu: Menu) {
  const { options } = menu;
  if (!("page" in menu)) return { options, page: 0, pages: 1 };
  const { page } = menu;
  // Session results are already paged by the agent. Directories are paged locally.
  if ("cursors" in menu) return { options, page, pages: menu.cursors.length };
  const start = page * listPageSize;
  return {
    options: options.slice(start, start + listPageSize),
    page,
    pages: Math.ceil(options.length / listPageSize),
  };
}

export function numberedMenu(menu: Menu, allowDirect: boolean) {
  const { options, page, pages } = menuPage(menu);
  const lines = options.map((option, index) => `${index + 1}. ${option.label}`);
  if (page > 0) lines.push("引用本页回复 prev 查看上一页。");
  if (page + 1 < pages) lines.push("引用本页回复 next 查看下一页。");
  lines.push(
    allowDirect
      ? "回复数字选择，0 退出。有其他菜单或待处理请求时，请引用本条消息回复。"
      : "请引用本条消息回复选项序号。",
  );
  return lines.join("\n");
}

const expired = "选项已失效或无法匹配。请引用最新消息回复，或重新打开菜单。";
const expiredButton = "Menu expired. Reopen it and try again.";
const exitMenu = { type: "command", name: "menu", args: "0" } as const;

function select({ kind, menu }: OpenMenu, answer: string, button: boolean): Action | string {
  const message = menu.messages[0];
  if (!message || ("loading" in menu && menu.loading))
    return button ? expiredButton : "菜单加载中，请在收到选项后重试。";
  if (!button && answer === "0") return exitMenu;

  const { page, pages, options } = menuPage(menu);
  if ((kind === "session" || kind === "cwd") && (answer === "prev" || answer === "next")) {
    const target = page + (answer === "next" ? 1 : -1);
    if (target < 0 || target >= pages) return button ? "Invalid page." : "没有这一页。";
    return { type: "page", kind, id: menu.id, page: target };
  }
  const option = options[Number(answer) - 1];
  if (!/^[1-9]\d*$/u.test(answer) || !option)
    return button ? "Invalid choice." : "序号无效，请按菜单中的编号选择。";
  if (kind === "command") return { type: "command", name: option.id, args: "" };
  if (kind === "session") return { type: "session", id: option.id };
  if (kind === "cwd" || kind === "agent")
    return { type: "command", name: kind, args: option.id, menuMessageId: message.messageId };
  return { type: kind, id: menu.id, option, messageId: message.messageId };
}

export function resolveChoice(
  state: Pick<State, "interactions" | "tasks">,
  channel: Channel,
  input: Input,
  choices: ImCapabilities["choices"],
): Action | string {
  const now = Date.now();
  if (input.type === "menu") {
    const target = findMenu(channel, input.id);
    if (
      choices !== "buttons" ||
      !target ||
      target.kind === "command" ||
      target.menu.expiresAt <= now ||
      target.menu.messages[0]?.messageId !== input.messageId
    )
      return expiredButton;
    return select(target, input.answer, true);
  }
  if (input.type !== "text" || input.transcribed || choices !== "numbered") return input;

  const { replyToMessageId, replyToText } = input;
  const direct = replyToMessageId === undefined && replyToText === undefined;
  const answer = input.text.trim();
  if (direct && !/^\d+$/u.test(answer)) return input;
  const menus = openMenus(channel).filter(({ menu }) => menu.expiresAt > now);
  const pending = state.interactions.filter(
    (item) =>
      item.status === "pending" &&
      (item.expiresAt === null || item.expiresAt > now) &&
      state.tasks.some((task) => task.id === item.taskId && task.channelId === channel.id),
  );
  if (direct) {
    if (answer === "0" && menus.length) return exitMenu;
    if (!menus.length && !pending.length) return input;
    const only = menus[0];
    if (pending.length || menus.length !== 1 || !only || only.kind === "permissions")
      return "请引用对应消息回复。";
    return select(only, answer, false);
  }

  // Only fall back to a full quote when one side lacks a server ID.
  function matches(message: { messageId: MessageId; text: string }) {
    if (
      replyToMessageId !== undefined &&
      !String(message.messageId).startsWith(localMessageIdPrefix)
    )
      return replyToMessageId === message.messageId;
    return replyToText === message.text;
  }
  const requests = pending.flatMap((item) => item.messages.filter(matches));
  const targets = menus.filter(({ menu }) => menu.messages.some(matches));
  if (requests.length + targets.length !== 1) return expired;
  if (requests[0]) return { type: "text", text: answer, replyToMessageId: requests[0].messageId };
  return targets[0] ? select(targets[0], answer, false) : expired;
}
