import { maxAttachmentBytes } from "./attachments.js";
import { type Agent, type AgentOption, type ImCapabilities, listPageSize } from "./types.js";

interface ChatCommand {
  command: string;
  description: string;
  args?: string;
  textOnlyArgs?: string;
  requiresButtons?: boolean;
}

const commands: readonly ChatCommand[] = [
  { command: "agent", args: "[name]", textOnlyArgs: "<name>", description: "Switch coding agent" },
  { command: "new", args: "[name]", description: "Create and select a new session" },
  {
    command: "list",
    requiresButtons: true,
    description: `Browse sessions, ${listPageSize} per page. Tap to switch.`,
  },
  {
    command: "cwd",
    args: "[path]",
    textOnlyArgs: "<path>",
    description: "Show or change the project directory",
  },
  { command: "status", description: "Show status and check for updates" },
  { command: "usage", args: "[agent|all]", description: "Show quota and usage limits" },
  {
    command: "last",
    args: "[count]",
    description: "Show recent questions and replies in this session",
  },
  { command: "interrupt", description: "Interrupt the current task" },
  {
    command: "model",
    requiresButtons: true,
    description: "Select model and reasoning effort for future tasks",
  },
  {
    command: "permissions",
    requiresButtons: true,
    description: "Select the permission mode for future tasks",
  },
  { command: "cron", description: "List, create, enable, disable, or delete scheduled tasks" },
  { command: "restart", description: "Restart Tellrun and reload configuration" },
  { command: "update", description: "Check for and install Tellrun updates" },
  { command: "help", description: "Show available commands" },
  { command: "start", description: "Show usage instructions" },
];

export function isChatCommand(name: string | undefined) {
  return commands.some(({ command }) => command === name);
}

function availableCommands({ buttons }: Pick<ImCapabilities, "buttons">) {
  return commands.filter((command) => buttons || !command.requiresButtons);
}

export function commandMenu(capabilities: Pick<ImCapabilities, "buttons">) {
  return availableCommands(capabilities).map(({ command, description }) => ({
    command,
    description,
  }));
}

export function formatCommandHelp(
  capabilities: Pick<ImCapabilities, "attachments" | "buttons">,
  agent: Pick<Agent, "name" | "unavailableReason">,
  agents: readonly AgentOption[],
) {
  const { attachments, buttons } = capabilities;
  const input =
    attachments === "none"
      ? `Send text to ${agent.name}.`
      : `Send text, photos, or files to ${agent.name} (up to ${maxAttachmentBytes / 1024 ** 2} MB per attachment). ${attachments === "caption" ? "Add a caption to describe your task." : "Send instructions in a separate text message."}`;
  const lines = availableCommands(capabilities).map(
    ({ command, args, textOnlyArgs, description }) => {
      const usage = buttons ? args : (textOnlyArgs ?? args);
      const label =
        command === "agent"
          ? `${description} (${agents.map((agent) => agent.id).join(", ")})`
          : description;
      return `/${command}${usage ? ` ${usage}` : ""} — ${label}`;
    },
  );
  return [
    agent.unavailableReason ?? `Tellrun ready (${agent.name}).`,
    agent.unavailableReason
      ? "Use /agent to choose an available agent."
      : `${input} New messages add to the running task in the selected session.`,
    ...lines,
    "Changing directories starts a new session. Tasks run concurrently.",
  ].join("\n");
}
