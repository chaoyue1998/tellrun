import type { UpdateChecker } from "../updates.js";
import type { State } from "./schema.js";
import { normalizeSessionName } from "./session-label.js";
import type { CoreState } from "./state.js";
import type { Agent, AgentModelSelection, AgentRegistry, ImPluginStatus } from "./types.js";

export const taskStatusLabels = {
  queued: "Queued",
  preparing: "Downloading attachments",
  dispatching: "Connecting",
  running: "Running",
  cancelling: "Stopping",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Stopped",
  interrupted: "Unconfirmed",
};

export type DescribedModel = Awaited<ReturnType<Agent["describeModel"]>>;

export async function describeModel(
  agent: Agent,
  selection: AgentModelSelection & { cwd: string },
  signal: AbortSignal,
): Promise<DescribedModel | undefined> {
  try {
    return await agent.describeModel(selection.cwd, selection, signal);
  } catch {
    return selection.model
      ? {
          id: selection.model,
          label: selection.model,
          reasoningEffort: selection.reasoningEffort,
        }
      : undefined;
  }
}

function formatModel(model: DescribedModel | undefined) {
  if (!model) return "Unavailable (check /model)";
  return model.reasoningEffort ? `${model.label} · ${model.reasoningEffort}` : model.label;
}

function formatPermissions(agent: Agent, mode: string | null, sessionId: string | null) {
  return (
    agent.permissionModes.find((option) => option.id === mode)?.label ??
    mode ??
    (sessionId ? "Session default" : (agent.permissionModes[0]?.label ?? "Not set"))
  );
}

export function formatSessionSummary(
  agent: Agent,
  selection: { cwd: string; sessionId: string | null; permissionMode: string | null },
  sessionName: string,
  model: DescribedModel | undefined,
) {
  return [
    `Session name: ${normalizeSessionName(sessionName) ?? sessionName}`,
    `Directory: ${selection.cwd}`,
    `Agent: ${agent.name}`,
    `Model: ${formatModel(model)}`,
    `Permissions: ${formatPermissions(agent, selection.permissionMode, selection.sessionId)}`,
    `Session ID: ${selection.sessionId ?? "Not started"}`,
  ].join("\n");
}

type ActiveTask = ReturnType<CoreState["activeTasks"]>[number];

export async function sendStatusReply(
  options: {
    agents: AgentRegistry;
    state: Pick<CoreState, "reply" | "syncSessionName" | "recordSessionName">;
    updates: Pick<UpdateChecker, "check" | "version">;
    imStatuses: () => readonly ImPluginStatus[];
  },
  {
    snapshot,
    tasks,
    task,
    busyElsewhere,
  }: {
    snapshot: State["channels"][number];
    tasks: ActiveTask[];
    task: ActiveTask | undefined;
    busyElsewhere: boolean;
  },
  signal: AbortSignal,
) {
  const statusAgent = options.agents.resolve(snapshot.agent);
  const describeSession = async (
    targetAgent: Agent,
    selection: Pick<typeof snapshot, "cwd" | "sessionId" | "sessionName">,
    onResolved?: (sessionId: string, label: string) => void,
  ) => {
    if (!selection.sessionId) return undefined;
    try {
      const session = await targetAgent.readSession(selection.cwd, selection.sessionId, signal);
      if (!signal.aborted) onResolved?.(selection.sessionId, session.label);
      return session.label;
    } catch {
      return selection.sessionName;
    }
  };
  const taskDiffers =
    task &&
    (task.model !== snapshot.model ||
      task.reasoningEffort !== snapshot.reasoningEffort ||
      task.cwd !== snapshot.cwd);
  const otherTasks = tasks.filter((item) => item.id !== task?.id);
  const [model, taskModel, update, resolvedSessionName, otherSessionNames] = await Promise.all([
    describeModel(statusAgent, snapshot, signal),
    taskDiffers ? describeModel(statusAgent, task, signal) : undefined,
    options.updates.check(signal),
    describeSession(statusAgent, snapshot, (sessionId, label) =>
      options.state.syncSessionName(snapshot.id, snapshot.agent, sessionId, label),
    ),
    Promise.all(
      otherTasks.map((item) =>
        describeSession(options.agents.resolve(item.agent), item, (sessionId, label) =>
          options.state.recordSessionName(item.id, sessionId, label),
        ),
      ),
    ),
  ]);
  if (signal.aborted) return;
  const sessionName = snapshot.sessionId ? (resolvedSessionName ?? "Unavailable") : "Not started";
  const showTaskModel =
    taskDiffers &&
    (!model ||
      !taskModel ||
      model.id !== taskModel.id ||
      model.reasoningEffort !== taskModel.reasoningEffort);
  const versionSuffix = !update
    ? " (update check unavailable; check network or proxy)"
    : update.available
      ? ` (update available: ${update.latest})`
      : "";
  const upgradeHint = update?.available ? "\n\nSend /update to upgrade Tellrun." : "";
  const otherTaskDetails = otherTasks
    .map((item, index) => {
      const itemAgent = options.agents.resolve(item.agent);
      const heading = [
        `Other task: #${item.id}`,
        itemAgent.name,
        taskStatusLabels[item.status],
        otherSessionNames[index],
        item.cron ? `Cron #${item.cron.id}` : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
      return [
        heading,
        `Other task directory: ${item.cwd}`,
        item.channelId !== snapshot.id ? "Other task is in another chat." : undefined,
        item.interactions.length
          ? `Other task pending: ${item.interactions.map((interaction) => (interaction.kind === "approval" ? "Approval" : "Question")).join(", ")}`
          : undefined,
      ]
        .filter((line) => line !== undefined)
        .join("\n");
    })
    .join("\n\n");
  const configuredList = options.agents.list();
  options.state.reply(
    snapshot.id,
    [
      formatSessionSummary(statusAgent, snapshot, sessionName, model),
      "",
      ...options
        .imStatuses()
        .map(({ label, state, detail }) => `${label}: ${state}${detail ? ` (${detail})` : ""}`),
      `Tellrun: ${options.updates.version}${versionSuffix}`,
      `Agent version: ${statusAgent.version}`,
      configuredList.length > 1
        ? `Configured agents: ${configuredList.map((item) => item.label).join(", ")} (switch with /agent)`
        : undefined,
      statusAgent.unavailableReason,
      "",
      `Task: ${task ? `#${task.id} ${taskStatusLabels[task.status]}${task.cron ? ` · Cron #${task.cron.id}` : ""}` : busyElsewhere ? "busy in another chat" : "idle"}`,
      showTaskModel ? `Task model: ${formatModel(taskModel)}` : undefined,
      task &&
      (task.permissionMode !== snapshot.permissionMode ||
        (task.permissionMode === null && Boolean(task.sessionId) !== Boolean(snapshot.sessionId)))
        ? `Task permissions: ${formatPermissions(statusAgent, task.permissionMode, task.sessionId)}`
        : undefined,
      task?.interactions.length
        ? `Task pending: ${task.interactions.map((item) => `${item.kind === "approval" ? "Approval" : "Question"}${item.blocking ? " (waiting)" : " (task running)"}`).join(", ")}`
        : undefined,
      otherTaskDetails ? `\n${otherTaskDetails}` : undefined,
    ]
      .filter((line) => line !== undefined)
      .join("\n") + upgradeHint,
  );
}
