import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { UpdateChecker } from "../updates.js";
import { AttachmentError, maxAttachmentBytes } from "./attachments.js";
import {
  formatSessionHeading,
  isPlaceholderSessionName,
  normalizeSessionName,
} from "./session-label.js";
import type { CoreState } from "./state.js";
import type {
  Agent,
  AgentAttachment,
  AgentModelSelection,
  AgentOption,
  AgentRegistry,
  AgentSessionHistory,
  AgentSessionPage,
  AgentUsage,
  AttachmentLoader,
  ChannelIdentity,
  IncomingMessage,
} from "./types.js";
import { AgentError, listPageSize } from "./types.js";

type DescribedModel = Awaited<ReturnType<Agent["describeModel"]>>;

async function describeModel(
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

function formatSessionSummary(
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

function formatResetTime(resetsAt: number, now = Date.now()) {
  const diffMins = Math.max(0, Math.round((resetsAt - now) / 60_000));
  let relative: string;
  if (diffMins < 1) relative = "soon";
  else if (diffMins < 60) relative = `in ${diffMins}m`;
  else if (diffMins < 1_440) {
    const hours = Math.floor(diffMins / 60);
    const mins = diffMins % 60;
    relative = mins ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  } else {
    const days = Math.floor(diffMins / 1_440);
    const hours = Math.floor((diffMins % 1_440) / 60);
    relative = hours ? `in ${days}d ${hours}h` : `in ${days}d`;
  }
  const timestamp = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(resetsAt);
  return `resets ${relative} · ${timestamp}`;
}

function formatUsageReport(agentName: string, usage: AgentUsage) {
  const header = [
    `Usage · ${agentName}`,
    usage.plan ? `Plan: ${usage.plan}` : undefined,
    usage.status ? `Status: ${usage.status}` : undefined,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
  const groups = usage.groups.map((group) =>
    [
      group.name,
      ...group.windows.map(
        (window) =>
          `- ${window.label}: ${window.remainingPercent}% left${window.resetsAt ? ` (${formatResetTime(window.resetsAt)})` : ""}`,
      ),
    ].join("\n"),
  );
  const details = usage.details?.length ? usage.details.join("\n") : undefined;
  const sections = [header, ...groups, details].filter((section): section is string =>
    Boolean(section),
  );
  return sections.length > 1 || usage.plan || usage.status
    ? sections.join("\n\n")
    : `${header}\nNo usage data reported.`;
}

export function createRelayService(options: {
  state: CoreState;
  agents: AgentRegistry;
  updates: UpdateChecker;
  prepareAttachments: AttachmentLoader;
  restart: (() => void) | undefined;
}) {
  let stopping = false;
  let updating = false;
  const runningTasks = new Map<
    number,
    { agent: Agent; preparation: AbortController; promise: Promise<void> }
  >();
  const modelLoading = new AbortController();
  const controlQueries = new Set<Promise<void>>();
  let controlFailure: { error: unknown } | undefined;
  const changingSessions = new Set<number>();
  const statuses = {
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
  options.state.recoverTasks();

  async function loadListPage(query: {
    channelId: number;
    kind: "session" | "cwd";
    agent: string;
    id: string;
    cwd: string;
    page: number;
    cursor: string | null;
  }) {
    const agent = options.agents.resolve(query.agent);
    if (query.kind === "cwd") {
      const directories = await agent
        .listDirectories(query.cwd, modelLoading.signal)
        .catch(() => undefined);
      if (!stopping)
        options.state.fillDirectories(
          query.channelId,
          query.id,
          directories,
          agent.unavailableReason,
        );
      return;
    }
    let result: AgentSessionPage | undefined;
    try {
      result = await agent.listSessions(query.cwd, modelLoading.signal, query.cursor);
    } catch {}
    if (!stopping)
      options.state.fillSessions(
        query.channelId,
        query.id,
        query.page,
        result,
        agent.unavailableReason,
      );
  }

  async function executeTask(
    task: NonNullable<ReturnType<CoreState["claimTask"]>>,
    taskAgent: Agent,
    preparing: AbortController,
  ) {
    try {
      if (realpathSync(task.cwd) !== task.cwd || !statSync(task.cwd).isDirectory())
        throw new Error("Directory changed.");
    } catch {
      options.state.finishTask(task.id, {
        status: "failed",
        text: "Directory missing, changed, or inaccessible. Task not started. Set /cwd and try again.",
      });
      return;
    }
    let attachments: AgentAttachment[] = [];
    if (task.status === "preparing") {
      try {
        attachments = await options.prepareAttachments(task.attachments, preparing.signal);
        if (stopping) return;
        if (preparing.signal.aborted || !options.state.markDispatching(task.id)) return;
      } catch (error) {
        if (stopping) return;
        options.state.finishTask(task.id, {
          status: preparing.signal.aborted ? "cancelled" : "failed",
          text: preparing.signal.aborted
            ? "Stopped before starting."
            : error instanceof AttachmentError
              ? error.message
              : "Cannot prepare attachments. Resend them to try again.",
        });
        return;
      }
    }
    let finished = false;
    let currentSessionId = task.sessionId;
    let currentSessionName = task.sessionName;
    async function refreshSessionName(sessionId: string, timeoutMs: number) {
      const signal = AbortSignal.any([modelLoading.signal, AbortSignal.timeout(timeoutMs)]);
      let label: string;
      try {
        ({ label } = await taskAgent.readSession(task.cwd, sessionId, signal));
      } catch {
        return;
      }
      if (signal.aborted || isPlaceholderSessionName(label)) return;
      currentSessionName = normalizeSessionName(label);
      options.state.recordSessionName(task.id, sessionId, label);
    }
    const running = taskAgent
      .run({
        taskId: task.id,
        cwd: task.cwd,
        prompt: task.prompt,
        attachments,
        sessionId: task.sessionId,
        runId: task.runId,
        permissionMode: task.permissionMode,
        model: task.model,
        reasoningEffort: task.reasoningEffort,
        onSession: (id) => {
          const existingSession = task.sessionId === id;
          currentSessionId = id;
          if (!existingSession) currentSessionName = undefined;
          options.state.recordSession(task.id, id);
          if (existingSession) void refreshSessionName(id, 5_000).catch(() => {});
        },
        onStarted: (runId) => {
          options.state.markRunning(task.id, runId);
          if (!stopping && currentSessionId && isPlaceholderSessionName(currentSessionName))
            void refreshSessionName(currentSessionId, 5_000).catch(() => {});
          if (
            options.state.activeTasks().find((item) => item.id === task.id)?.status === "cancelling"
          )
            taskAgent.interrupt(task.id);
        },
        onText: (messages) => options.state.setDraft(task.id, messages),
        onNotice: (text) => options.state.replyTask(task.id, text),
        onInteraction: (request) => options.state.addInteraction(task.id, request),
        onInteractionClosed: (id, reason) => options.state.closeInteraction(id, reason),
      })
      .finally(() => {
        finished = true;
        preparing.abort();
      });
    const steering = (async () => {
      while (!finished && !stopping) {
        const input = options.state.claimTaskInput(task.id);
        if (!input) {
          await setTimeout(50);
          continue;
        }
        let error: string | undefined;
        try {
          const attachments = await options.prepareAttachments(input.attachments, preparing.signal);
          if (finished || stopping) return;
          if (!options.state.markTaskInputSending(task.id, input.index)) continue;
          await taskAgent.steer(task.id, input.text, attachments);
        } catch (cause) {
          if (finished || stopping) return;
          error =
            cause instanceof AttachmentError || cause instanceof AgentError
              ? cause.message
              : "Submission unconfirmed. Not retried; check the session before resending.";
        }
        options.state.finishTaskInput(task.id, input.index, error);
      }
    })();
    const answering = (async () => {
      while (!finished && !stopping) {
        const interaction = options.state.claimInteraction(task.id);
        if (interaction) {
          const submitted = await taskAgent.respond(task.id, interaction.id, interaction.answer);
          options.state.closeInteraction(
            interaction.id,
            submitted
              ? "Submitted. Waiting for results."
              : "Request closed or delivery unconfirmed. Check /status.",
          );
        }
        await setTimeout(50);
      }
    })();
    try {
      const [result] = await Promise.all([running, steering, answering]);
      if (result) {
        if (!stopping && currentSessionId && isPlaceholderSessionName(currentSessionName))
          await refreshSessionName(currentSessionId, 3_000);
        options.state.finishTask(task.id, result);
      }
    } catch (error) {
      taskAgent.disconnect(task.id);
      await Promise.allSettled([running, steering, answering]);
      options.state.finishTask(task.id, {
        status: "interrupted",
        text: "Service error; shutting down. Check the directory and local processes before sending a new task.",
      });
      throw error;
    } finally {
      preparing.abort();
    }
  }

  return {
    async handleMessage(message: IncomingMessage) {
      if (stopping) throw new Error("Service stopping. Message not accepted.");
      let controlQuery: (() => Promise<void>) | undefined;
      let interruptedTask: { id: number; agentId: string } | undefined;
      const reply = options.state.accept(message, (channel) => {
        const currentAgent = options.agents.resolve(channel.agent);
        const tasks = options.state.activeTasks(message.channel);
        const task = options.state.sessionTask(channel.id);
        if (
          message.content.type === "permissions" ||
          message.content.type === "model" ||
          (message.content.type === "agent" && !changingSessions.has(channel.id))
        )
          return options.state.chooseOption(channel.id, message.content);
        if (
          message.content.type === "interaction" ||
          (message.content.type === "text" && message.content.replyToMessageId !== undefined)
        ) {
          const answer = options.state.answerInteraction(channel.id, message.content);
          if (answer !== undefined || message.content.type === "interaction") return answer;
        }
        if (
          updating &&
          (message.content.type === "text" ||
            message.content.type === "attachments" ||
            (message.content.type === "command" &&
              ["update", "restart"].includes(message.content.name)))
        )
          return "Tellrun update in progress. Wait for it to finish, then try again.";
        if (
          changingSessions.has(channel.id) &&
          (message.content.type === "text" ||
            message.content.type === "attachments" ||
            message.content.type === "agent" ||
            message.content.type === "session" ||
            message.content.type === "sessionPage" ||
            message.content.type === "cwd" ||
            message.content.type === "cwdPage" ||
            (message.content.type === "command" &&
              ["new", "list", "cwd", "update", "agent"].includes(message.content.name)))
        )
          return "Session change in progress. Wait for confirmation, then resend your message.";
        if (message.content.type === "sessionPage" || message.content.type === "cwdPage") {
          const query = options.state.turnListPage(channel.id, message.content);
          if (typeof query === "string" || !query) return query;
          controlQuery = () => loadListPage(query);
          return "Loading list.";
        }
        if (
          message.content.type === "cwd" ||
          (message.content.type === "command" &&
            message.content.name === "cwd" &&
            message.content.args)
        ) {
          const { content } = message;
          if (content.type === "cwd") {
            const menu = channel.cwdMenu;
            if (
              !menu ||
              menu.id !== content.id ||
              menu.loading ||
              menu.expiresAt <= Date.now() ||
              !menu.messages.some((item) => item.messageId === content.messageId)
            )
              return "List expired. Open /cwd again.";
            if (
              !Number.isInteger(content.optionIndex) ||
              Math.floor(content.optionIndex / listPageSize) !== menu.page
            )
              return "Invalid directory option. Open /cwd again.";
          }
          let cwd =
            content.type === "cwd"
              ? channel.cwdMenu?.options[content.optionIndex]?.id
              : content.args;
          if (!cwd) return "Invalid directory option. Open /cwd again.";
          if (!isAbsolute(cwd)) return "Use an absolute path: /cwd /path/to/project.";
          try {
            cwd = realpathSync(cwd);
            if (!statSync(cwd).isDirectory()) return "Path is not a directory.";
          } catch {
            return "Cannot access directory. Check the path and permissions.";
          }
          if (cwd !== channel.cwd || content.type === "cwd")
            options.state.setSession(
              channel.id,
              cwd,
              { id: cwd === channel.cwd ? channel.sessionId : null },
              content.type === "cwd"
                ? `Directory: ${cwd}\nSend a task to ${currentAgent.name}.`
                : undefined,
            );
          return content.type === "cwd"
            ? "Directory saved."
            : `Directory: ${cwd}\nSend a task to ${currentAgent.name}.`;
        }
        if (
          message.content.type === "session" ||
          (message.content.type === "command" && message.content.name === "new")
        ) {
          const { content } = message;
          const snapshot = structuredClone(channel);
          const queryAgent = options.agents.resolve(snapshot.agent);
          controlQuery = async () => {
            changingSessions.add(channel.id);
            let session: AgentOption | null;
            let model: DescribedModel | undefined;
            try {
              session =
                content.type === "command"
                  ? await queryAgent.createSession(
                      {
                        cwd: snapshot.cwd,
                        name: content.args,
                        model: snapshot.model,
                        permissionMode: snapshot.permissionMode,
                      },
                      modelLoading.signal,
                    )
                  : await queryAgent.readSession(snapshot.cwd, content.id, modelLoading.signal);
              if (content.type === "command" && !stopping)
                model = await describeModel(queryAgent, snapshot, modelLoading.signal);
            } catch (error) {
              if (!stopping)
                options.state.reply(
                  snapshot.id,
                  error instanceof AgentError
                    ? error.message
                    : "Cannot change sessions. Current session unchanged. Check /list before retrying.",
                );
              return;
            } finally {
              changingSessions.delete(channel.id);
            }
            if (stopping) return;
            const reply =
              content.type === "command"
                ? `✓ New session\n\n${formatSessionSummary(
                    queryAgent,
                    { ...snapshot, sessionId: session?.id ?? null },
                    session?.label ?? "Not started",
                    model,
                  )}`
                : `Switched session (${queryAgent.name}): ${session?.label ?? "Not started"}\nDirectory: ${snapshot.cwd}`;
            options.state.setSession(snapshot.id, snapshot.cwd, session, reply, snapshot.agent);
          };
          return;
        }
        if (message.content.type === "command") {
          switch (message.content.name) {
            case "start":
            case "help":
              return `Tellrun ready (${currentAgent.name}).\nSend text, photos, or files to ${currentAgent.name} (up to 20 MB per attachment). Add a caption to describe your task. New messages add to the running task in the selected session.\n/agent [name] — Switch coding agent (${options.agents
                .list()
                .map((item) => item.id)
                .join(
                  ", ",
                )})\n/new [name] — Create and select a new session\n/list — Browse sessions, 10 per page; tap to switch\n/cwd [path] — Browse project directories or set a path; changing directories starts a new session\n/status — Status and update check\n/usage [agent|all] — Check quota and usage limits\n/last [count] — Recent finished questions and replies in the selected session\n/interrupt — Interrupt the current task; send a new message after it ends\n/model — Select model and reasoning effort\n/permissions — Select permission mode\n/cron — Manage scheduled tasks\n/restart — Restart Tellrun and reload configuration\n/update — Check for and install Tellrun updates\nCreate or switch agents and sessions at any time. Tasks run concurrently.`;
            case "agent": {
              const target = message.content.args.trim().toLowerCase();
              if (!target) {
                options.state.openMenu(channel.id, "agent", options.agents.list());
                return;
              }
              const matched = options.agents
                .list()
                .find(
                  (item) =>
                    item.id.toLowerCase() === target ||
                    options.agents.get(item.id)?.name.toLowerCase() === target,
                );
              if (!matched) {
                return `Unknown or unconfigured agent: ${message.content.args}.\nAvailable agents: ${options.agents
                  .list()
                  .map((item) => `${item.id} (${item.label})`)
                  .join(", ")}\nUse /agent to choose with buttons.`;
              }
              const restored =
                matched.id === channel.agent ? channel : channel.agentStates[matched.id];
              const session =
                restored?.cwd === channel.cwd && restored.sessionId
                  ? (restored.sessionName ?? "Selected")
                  : "New session (send a message or use /list)";
              options.state.setAgent(channel.id, matched.id);
              return `Agent: ${matched.label}\nDirectory: ${channel.cwd}\nSession: ${session}`;
            }
            case "cron":
              return options.state.handleCron(channel.id, message.content.args);
            case "model": {
              if (message.content.args) return "Use /model to choose a model with the buttons.";
              const menu = options.state.openMenu(channel.id, "model");
              if (menu) {
                controlQuery = async () => {
                  const menuAgent = options.agents.resolve(menu.agent);
                  const [models, current] = await Promise.all([
                    menuAgent.listModels(menu.cwd, modelLoading.signal).catch(() => undefined),
                    menuAgent
                      .describeModel(menu.cwd, menu, modelLoading.signal)
                      .catch(() => undefined),
                  ]);
                  if (!stopping) options.state.fillModels(menu.channelId, menu.id, models, current);
                };
              }
              return;
            }
            case "permissions":
              options.state.openMenu(channel.id, "permissions", currentAgent.permissionModes);
              return;
            case "status": {
              const snapshot = structuredClone(channel);
              const statusAgent = options.agents.resolve(snapshot.agent);
              controlQuery = async () => {
                const describeSession = async (
                  targetAgent: Agent,
                  selection: Pick<typeof snapshot, "cwd" | "sessionId" | "sessionName">,
                  onResolved?: (sessionId: string, label: string) => void,
                ) => {
                  if (!selection.sessionId) return undefined;
                  try {
                    const session = await targetAgent.readSession(
                      selection.cwd,
                      selection.sessionId,
                      modelLoading.signal,
                    );
                    if (!stopping) onResolved?.(selection.sessionId, session.label);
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
                const [model, taskModel, update, resolvedSessionName, otherSessionNames] =
                  await Promise.all([
                    describeModel(statusAgent, snapshot, modelLoading.signal),
                    taskDiffers ? describeModel(statusAgent, task, modelLoading.signal) : undefined,
                    options.updates.check(modelLoading.signal),
                    describeSession(statusAgent, snapshot, (sessionId, label) =>
                      options.state.syncSessionName(snapshot.id, snapshot.agent, sessionId, label),
                    ),
                    Promise.all(
                      otherTasks.map((item) =>
                        describeSession(
                          options.agents.resolve(item.agent),
                          item,
                          (sessionId, label) =>
                            options.state.recordSessionName(item.id, sessionId, label),
                        ),
                      ),
                    ),
                  ]);
                if (stopping) return;
                const sessionName = snapshot.sessionId
                  ? (resolvedSessionName ?? "Unavailable")
                  : "Not started";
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
                      statuses[item.status],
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
                    "Service: connected",
                    `Tellrun: ${options.updates.version}${versionSuffix}`,
                    `Agent version: ${statusAgent.version}`,
                    configuredList.length > 1
                      ? `Available agents: ${configuredList.map((item) => item.label).join(", ")} (switch with /agent)`
                      : undefined,
                    statusAgent.unavailableReason,
                    "",
                    `Task: ${task ? `#${task.id} ${statuses[task.status]}${task.cron ? ` · Cron #${task.cron.id}` : ""}` : "idle"}`,
                    showTaskModel ? `Task model: ${formatModel(taskModel)}` : undefined,
                    task &&
                    (task.permissionMode !== snapshot.permissionMode ||
                      (task.permissionMode === null &&
                        Boolean(task.sessionId) !== Boolean(snapshot.sessionId)))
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
              };
              return;
            }
            case "usage": {
              const targetArg = message.content.args.trim().toLowerCase();
              let targets: readonly Agent[];
              if (!targetArg) {
                targets = [currentAgent];
              } else if (targetArg === "all") {
                targets = options.agents.all();
              } else {
                const matched = options.agents
                  .list()
                  .find(
                    (item) =>
                      item.id.toLowerCase() === targetArg ||
                      options.agents.get(item.id)?.name.toLowerCase() === targetArg,
                  );
                const resolved = matched ? options.agents.get(matched.id) : undefined;
                if (!resolved) {
                  return `Unknown or unconfigured agent: ${message.content.args}.\nUse /usage, /usage all, or /usage <${options.agents
                    .list()
                    .map((item) => item.id)
                    .join("|")}>.`;
                }
                targets = [resolved];
              }
              const snapshot = structuredClone(channel);
              controlQuery = async () => {
                const sections = await Promise.all(
                  targets.map(async (targetAgent) => {
                    if (!targetAgent.readUsage) {
                      return `Usage · ${targetAgent.name}\nUsage query is not supported by this agent.`;
                    }
                    try {
                      const usage = await targetAgent.readUsage(snapshot.cwd, modelLoading.signal);
                      return formatUsageReport(targetAgent.name, usage);
                    } catch (error) {
                      return `Usage · ${targetAgent.name}\n${
                        error instanceof AgentError
                          ? error.message
                          : (targetAgent.unavailableReason ??
                            "Cannot load usage. Try /usage again.")
                      }`;
                    }
                  }),
                );
                if (!stopping)
                  options.state.reply(snapshot.id, sections.join("\n\n──────────\n\n"));
              };
              return;
            }
            case "update": {
              if (message.content.args) return "Use /update without arguments.";
              if (updating) return "Tellrun update is already in progress.";
              if (tasks.length) return "Wait for all tasks to finish, then send /update.";
              const snapshot = structuredClone(channel);
              controlQuery = async () => {
                updating = true;
                try {
                  const outcome = await options.updates.upgrade(modelLoading.signal, {
                    onDownloading: (previous, latest) => {
                      if (!stopping) {
                        options.state.reply(
                          snapshot.id,
                          `Updating Tellrun (${previous} → ${latest})...`,
                        );
                      }
                    },
                  });
                  if (stopping) return;
                  if (outcome.status === "up-to-date") {
                    options.state.reply(
                      snapshot.id,
                      `Tellrun is already up to date (${outcome.current}).`,
                    );
                    return;
                  }
                  if (outcome.status === "failed") {
                    options.state.reply(snapshot.id, outcome.message);
                    return;
                  }
                  if (!options.restart) {
                    options.state.reply(
                      snapshot.id,
                      `Tellrun updated (${outcome.previous} → ${outcome.current}). Restart Tellrun from the terminal to load the new version.`,
                    );
                    return;
                  }
                  if (options.state.activeTasks().length) {
                    options.state.reply(
                      snapshot.id,
                      `Tellrun updated (${outcome.previous} → ${outcome.current}). Send /restart after active tasks finish.`,
                    );
                    return;
                  }
                  options.state.reply(
                    snapshot.id,
                    `Tellrun updated (${outcome.previous} → ${outcome.current}) and restarted. Session and task state preserved.`,
                  );
                  options.restart();
                } finally {
                  updating = false;
                }
              };
              return "Checking for Tellrun updates...";
            }
            case "restart":
              if (message.content.args) return "Use /restart without arguments.";
              if (!options.restart)
                return "Restart is unavailable on this platform. Restart Tellrun from the terminal.";
              controlQuery = async () => options.restart?.();
              return "Tellrun restarted. Configuration reloaded; session and task state preserved.";
            case "cwd": {
              const query = options.state.openList(channel.id, "cwd");
              if (query) controlQuery = () => loadListPage(query);
              return;
            }
            case "list": {
              if (message.content.args) return "Use /list without arguments.";
              const query = options.state.openList(channel.id, "session");
              if (query) controlQuery = () => loadListPage(query);
              return;
            }
            case "interrupt":
              if (message.content.args) return "Use /interrupt without arguments.";
              if (!task || task.channelId !== channel.id)
                return "No task running in the selected session.";
              options.state.cancelTask(task.id);
              interruptedTask = { id: task.id, agentId: task.agent };
              return `Interrupt requested for task #${task.id}. You can send another message when it ends.`;
            case "last": {
              const count = message.content.args ? Number(message.content.args) : 1;
              if (
                (message.content.args && !/^\d+$/u.test(message.content.args)) ||
                !Number.isSafeInteger(count) ||
                count < 1
              )
                return "Use /last [count], where count is a positive integer.";
              if (!channel.sessionId)
                return `No session selected yet.${task ? `\nCurrent task #${task.id}: ${statuses[task.status]}. Use /status to check progress.` : " Choose one with /list or create one with /new."}`;
              const snapshot = { ...channel, sessionId: channel.sessionId };
              const historyAgent = options.agents.resolve(snapshot.agent);
              controlQuery = async () => {
                let history: AgentSessionHistory;
                try {
                  history = await historyAgent.readLastResult(
                    snapshot.cwd,
                    snapshot.sessionId,
                    modelLoading.signal,
                    count,
                  );
                } catch {
                  if (!stopping)
                    options.state.reply(
                      snapshot.id,
                      `${formatSessionHeading("#last", historyAgent.name, snapshot.sessionName)}\n\n${historyAgent.unavailableReason ?? "Cannot load session history. Try /last again or choose a session from /list."}`,
                    );
                  return;
                }
                if (stopping) return;
                const { results, session } = history;
                options.state.syncSessionName(
                  snapshot.id,
                  snapshot.agent,
                  session.id,
                  session.label,
                );
                if (!results.length) {
                  options.state.reply(
                    snapshot.id,
                    `${formatSessionHeading("#last", historyAgent.name, session.label)}\n\nNo finished results in this session.${task ? `\nCurrent task #${task.id}: ${statuses[task.status]}. Use /status to check progress.` : history.running ? `\nA turn is still running in this session. Check /status or the local ${historyAgent.name} session.` : ""}`,
                  );
                  return;
                }
                const heading = formatSessionHeading(
                  "\\#last",
                  historyAgent.name,
                  session.label,
                  true,
                );
                for (const last of results.toReversed()) {
                  const status =
                    last.status === "completed" ? "" : `\n**Status:** ${statuses[last.status]}`;
                  options.state.reply(
                    snapshot.id,
                    `${heading}${status}\n\n**Question:**\n${last.prompt || "(No task description)"}\n\n**Reply:**\n${last.text}`,
                    { markdown: true },
                  );
                }
              };
              return;
            }
            default:
              return "Unknown command. See /help.";
          }
        }
        if (message.content.type !== "text" && message.content.type !== "attachments")
          return "Send text, a photo, or a file. See /help.";
        const attachments =
          message.content.type === "attachments" ? message.content.attachments : [];
        if (
          attachments.some(
            (attachment) => attachment.size !== null && attachment.size > maxAttachmentBytes,
          )
        )
          return "Attachment exceeds the 20 MB download limit. Send a smaller file.";
        if (!message.content.text.trim() && !attachments.length) return "Send a task description.";
        if (task) {
          if (task.channelId !== channel.id)
            return `Task #${task.id} is running in another chat. Message not sent.`;
          if (task.status === "cancelling") return "Task stopping. Wait for its result.";
          options.state.appendTaskInput(task.id, message.content.text, attachments);
          return;
        }
        options.state.createTask(channel, message.content.text, attachments);
      });
      if (controlQuery) {
        const query = controlQuery()
          .catch((error: unknown) => {
            controlFailure ??= { error };
          })
          .finally(() => {
            controlQueries.delete(query);
          });
        controlQueries.add(query);
      }
      if (interruptedTask !== undefined) {
        runningTasks.get(interruptedTask.id)?.preparation.abort();
        (
          runningTasks.get(interruptedTask.id)?.agent ?? options.agents.get(interruptedTask.agentId)
        )?.interrupt(interruptedTask.id);
      }
      return reply;
    },
    async schedule(source: Pick<ChannelIdentity, "platform" | "accountId" | "userId">) {
      if (stopping) return;
      options.state.recoverCrons(source);
      while (!stopping) {
        if (!updating) options.state.tickCrons(source);
        await setTimeout(1_000);
      }
    },
    async run(source: Pick<ChannelIdentity, "platform" | "accountId" | "userId">) {
      let failure: { error: unknown } | undefined;
      try {
        while (!stopping) {
          if (failure) throw failure.error;
          if (controlFailure) throw controlFailure.error;
          const task = options.state.claimTask(source, new Set(runningTasks.keys()));
          if (!task) {
            await setTimeout(50);
            continue;
          }
          const taskAgent = options.agents.get(task.agent);
          if (!taskAgent) {
            options.state.finishTask(task.id, {
              status: "failed",
              text: `Agent "${task.agent}" is not configured. Run tellrun setup or switch with /agent.`,
            });
            continue;
          }
          const preparation = new AbortController();
          const promise = executeTask(task, taskAgent, preparation)
            .catch((error: unknown) => {
              failure ??= { error };
            })
            .finally(() => {
              preparation.abort();
              runningTasks.delete(task.id);
            });
          runningTasks.set(task.id, { agent: taskAgent, preparation, promise });
        }
      } finally {
        modelLoading.abort();
        for (const task of runningTasks.values()) task.preparation.abort();
        for (const agent of options.agents.all()) agent.disconnect();
        await Promise.allSettled([
          ...[...runningTasks.values()].map((task) => task.promise),
          ...controlQueries,
        ]);
      }
      if (failure) throw failure.error;
      if (controlFailure) throw controlFailure.error;
    },
    stop() {
      stopping = true;
      modelLoading.abort();
      for (const task of runningTasks.values()) task.preparation.abort();
      for (const agent of options.agents.all()) agent.disconnect();
    },
  };
}
