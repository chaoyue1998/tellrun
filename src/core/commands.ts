import { maxAttachmentBytes } from "./attachments.js";
import {
  type Agent,
  type AgentOption,
  type ImCapabilities,
  type IncomingMessage,
  listPageSize,
  type MessageId,
} from "./types.js";

interface CommandOptions {
  args?: string;
  textOnlyArgs?: string;
  requiresMenu?: boolean;
}

function group(
  id: string,
  zh: string,
  en: string,
  entries: [
    command: string,
    zh: string,
    en: string,
    description: string,
    options?: CommandOptions,
  ][],
) {
  const commands = entries.map(([command, zh, en, description, options]) => ({
    command,
    zh,
    en,
    description,
    ...options,
  }));
  return { id, zh, en, commands };
}

export const commandGroups = [
  group("sessions", "会话", "Sessions", [
    ["new", "新建会话", "New session", "Create a new session", { args: "[name]" }],
    [
      "list",
      "切换会话",
      "Switch session",
      `Browse sessions, ${listPageSize} per page`,
      { requiresMenu: true },
    ],
    [
      "cwd",
      "项目目录",
      "Projects",
      "Show or change project directory",
      { args: "[path]", textOnlyArgs: "<path>" },
    ],
    ["last", "最近问答", "History", "Show recent questions and replies", { args: "[count]" }],
    [
      "agent",
      "切换 Agent",
      "Switch agent",
      "Switch coding agent",
      { args: "[name]", textOnlyArgs: "<name>" },
    ],
  ]),
  group("tasks", "任务", "Tasks", [
    ["status", "运行状态", "Status", "Show status and check for updates"],
    ["usage", "查看用量", "Usage", "Show quota and usage limits", { args: "[agent|all]" }],
    ["cron", "定时任务", "Schedules", "List and manage scheduled tasks"],
    ["interrupt", "中断任务", "Interrupt", "Interrupt the current task"],
  ]),
  group("settings", "设置", "Settings", [
    ["model", "选择模型", "Model", "Choose model and reasoning effort", { requiresMenu: true }],
    ["permissions", "权限模式", "Permissions", "Set task permissions", { requiresMenu: true }],
    ["update", "更新服务", "Update", "Check for and install updates"],
    ["restart", "重启服务", "Restart", "Restart and reload configuration"],
    ["help", "命令帮助", "Help", "Show available commands"],
  ]),
];

export const commands = commandGroups.flatMap((group) => group.commands);

export function numberedCommands() {
  const options: AgentOption[] = [];
  const lines = ["TellRun 命令菜单"];
  for (const group of commandGroups) {
    lines.push("", `【${group.zh}】`);
    for (const { command, zh } of group.commands) {
      options.push({ id: command, label: zh });
      lines.push(`${options.length}. /${command}  ${zh}`);
    }
  }
  lines.push(
    "",
    "回复数字选择，0 退出，10 分钟内有效。",
    "有待处理请求时，请引用本条消息回复序号。",
  );
  return { options, text: lines.join("\n") };
}

export function isChatCommand(name: string | undefined) {
  return name === "start" || commands.some(({ command }) => command === name);
}

export function parseChatText(
  text: string,
  replyToMessageId: MessageId | undefined,
  choices: ImCapabilities["choices"],
  replyToText?: string,
): IncomingMessage["content"] {
  const direct = replyToMessageId === undefined && replyToText === undefined;
  if (direct && choices === "numbered" && text === "/")
    return { type: "command", name: "menu", args: "" };
  const command = text.match(/^\/(\w+)(?:\s+([\s\S]*))?$/u);
  const name = command?.[1];
  if (name && (direct || isChatCommand(name) || (choices === "numbered" && name === "menu")))
    return { type: "command", name, args: command?.[2]?.trim() ?? "" };
  return {
    type: "text",
    text,
    ...(replyToMessageId !== undefined && { replyToMessageId }),
    ...(replyToText !== undefined && { replyToText }),
  };
}

function availableCommands({ choices }: Pick<ImCapabilities, "choices">) {
  return commands.filter((command) => choices !== "none" || !command.requiresMenu);
}

export function commandMenu(capabilities: Pick<ImCapabilities, "choices">) {
  return availableCommands(capabilities).map(({ command, description }) => ({
    command,
    description,
  }));
}

export function formatCommandHelp(
  capabilities: Pick<ImCapabilities, "attachments" | "choices">,
  agent: Pick<Agent, "name" | "unavailableReason">,
  agents: readonly AgentOption[],
) {
  const { attachments, choices } = capabilities;
  const lines = availableCommands(capabilities).map(
    ({ command, args, textOnlyArgs, description, zh }) => {
      const usage = choices !== "none" ? args : (textOnlyArgs ?? args);
      const label = choices === "numbered" ? zh : description;
      const names = command === "agent" ? ` (${agents.map((agent) => agent.id).join(", ")})` : "";
      return `/${command}${usage ? ` ${usage}` : ""} — ${label}${names}`;
    },
  );
  if (choices === "numbered")
    return [
      agent.unavailableReason ?? `TellRun · ${agent.name}`,
      "发送 /、/menu 或 /start 打开命令菜单。",
      "",
      ...lines,
      "",
      "回复 0 退出菜单。审批或回答问题时，请引用对应消息回复。",
      "切换目录会新建会话，其他任务继续运行。",
    ].join("\n");
  const input =
    attachments === "none"
      ? `Send text to ${agent.name}.`
      : `Send text, photos, or files to ${agent.name} (up to ${maxAttachmentBytes / 1024 ** 2} MB per attachment). ${attachments === "caption" ? "Add a caption to describe your task." : "Send instructions in a separate text message."}`;
  return [
    agent.unavailableReason ?? `Tellrun ready (${agent.name}).`,
    agent.unavailableReason
      ? "Use /agent to choose an available agent."
      : `${input} New messages add to the running task in the selected session.`,
    ...lines,
    "Changing directories starts a new session. Tasks run concurrently.",
  ].join("\n");
}
