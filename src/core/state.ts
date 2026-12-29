import { type Action, type Channel, findMenu, openMenus, resolveChoice } from "./choices.js";
import { createCrons, loadSchedules } from "./cron.js";
import { createMenus } from "./menus.js";
import { emptyMenus, savedState, scheduleConfig } from "./persistence.js";
import { splitReply } from "./reply-text.js";
import type { CronConfig, SavedState, State } from "./schema.js";
import {
  formatSessionHeading,
  isPlaceholderSessionName,
  normalizeSessionName,
} from "./session-label.js";
import type {
  AgentAttachment,
  AgentInteraction,
  AgentMessage,
  AgentResult,
  Attachment,
  ChannelIdentity,
  ImCapabilities,
  IncomingMessage,
  InteractionAnswer,
  MessageId,
} from "./types.js";

const settledReceiptLimit = 100;

function matchesSession(task: State["tasks"][number], channel: State["channels"][number]) {
  if (task.agent !== channel.agent) return false;
  return channel.sessionId !== null
    ? task.sessionId === channel.sessionId
    : !task.cron &&
        task.sessionId === null &&
        task.channelId === channel.id &&
        task.cwd === channel.cwd &&
        task.sessionGeneration === channel.sessionGeneration;
}

function taskHeading(
  task: State["tasks"][number],
  agentLabel: (agentId: string) => string,
  markdown = false,
) {
  const heading = formatSessionHeading(
    `Task #${task.id}`,
    agentLabel(task.agent),
    task.sessionName,
    markdown,
  );
  return task.cron ? `${heading} · Cron #${task.cron.id}` : heading;
}

export function createState(options: {
  initialState: SavedState | undefined;
  readCrons: () => CronConfig;
  capabilitiesFor: (platform: string) => ImCapabilities;
  platformLabel: (platform: string) => string;
  save: (state: SavedState) => void;
  saveCrons: (config: CronConfig) => string | undefined;
  cwd: string;
  defaultAgent: string;
  availableAgents: readonly string[];
  agentLabel: (agentId: string) => string;
  permissionLabel: (agentId: string, mode: string | null) => string;
}) {
  const saved = options.initialState;
  const schedules = loadSchedules(
    options.readCrons(),
    saved?.channels ?? [],
    saved?.cronStates ?? [],
  );
  if (saved?.tasks.some((task) => task.cron && task.cron.id >= schedules.nextCronId))
    throw new Error("Invalid cron.json: nextCronId conflicts with an active task.");
  let state: State = {
    ...schedules,
    channels:
      saved?.channels.map(({ menuMessageIds, ...channel }) => ({ ...channel, ...emptyMenus })) ??
      [],
    inboundUpdates: saved?.inboundUpdates ?? [],
    nextTaskId: saved?.nextTaskId ?? 1,
    tasks: saved?.tasks ?? [],
    interactions: [],
    outbox: saved?.outbox ?? [],
  };
  const { defaultAgent, agentLabel, permissionLabel, capabilitiesFor } = options;
  const availableAgents = new Set(options.availableAgents);
  let updating = false;
  const drafts = new Map<number, AgentMessage[]>();
  const delivering = new Map<number, State["outbox"][number]>();

  let replyId = state.outbox.reduce((max, item) => Math.max(max, item.id), 0);

  function update<T>(action: () => T): T {
    if (updating) return action();
    const previous = state;
    state = structuredClone(state);
    updating = true;
    try {
      const result = action();
      state.interactions = state.interactions.filter(
        (item) =>
          item.status !== "closed" ||
          [...delivering.values()].some((reply) => reply.interactionId === item.id) ||
          state.outbox.some((reply) => reply.interactionId === item.id),
      );
      options.save(savedState(state));
      return structuredClone(result);
    } catch (error) {
      state = previous;
      throw error;
    } finally {
      updating = false;
    }
  }

  function findFileReceipt(reply: State["outbox"][number]) {
    return state.channels
      .find((channel) => channel.id === reply.channelId)
      ?.fileReceipts.findLast((row) => row.taskId === reply.taskId && row.outboxId === reply.id);
  }

  function settleReply(
    id: number,
    messageId?: MessageId,
    failureNotice?: string,
    unconfirmed = false,
  ) {
    const reply = delivering.get(id) ?? state.outbox.find((row) => row.id === id);
    if (!reply) return;
    const channelId = reply.channelId;
    const file = reply.attachment && findFileReceipt(reply);
    if (file) {
      file.status = messageId !== undefined ? "sent" : unconfirmed ? "unconfirmed" : "failed";
      if (messageId !== undefined) file.messageId = messageId;
      if (failureNotice) file.detail = failureNotice;
      const channel = state.channels.find((row) => row.id === channelId);
      if (channel && channel.fileReceipts.length > settledReceiptLimit) {
        let remaining = settledReceiptLimit;
        channel.fileReceipts = channel.fileReceipts
          .toReversed()
          .filter((row) => row.status === "pending" || row.status === "sending" || remaining-- > 0)
          .reverse();
      }
    }
    delivering.delete(id);
    state.outbox = state.outbox.filter((reply) => reply.id !== id);
    let target = reply.failureTarget;
    if (!reply.attachment && messageId !== undefined) target = { messageId, text: reply.text };
    if (failureNotice) {
      const notice = reply.attachment
        ? `${unconfirmed ? "附件发送结果未确认" : "附件发送失败"}：${reply.attachment.name}\n${failureNotice}`
        : failureNotice;
      const channel = state.channels.find((row) => row.id === channelId);
      const edited = target ? `${target.text}\n\n${notice}` : "";
      if (
        target &&
        channel &&
        capabilitiesFor(channel.platform).editMessages &&
        edited.length <= capabilitiesFor(channel.platform).markdownLimit
      ) {
        target = { ...target, text: edited };
        enqueueReply(channelId, edited, {
          messageId: target.messageId,
          markdown: true,
          resendOnMissingEdit: true,
        });
      } else enqueueReply(channelId, [reply.text, notice].filter(Boolean).join("\n\n"));
    }
    const next = state.outbox.find(
      (row) => row.attachment && row.afterId === id && row.taskId === reply.taskId,
    );
    if (next && target) next.failureTarget = target;
    return reply;
  }

  function replyRetryAt(source: Pick<ChannelIdentity, "platform" | "accountId">) {
    return state.channels.reduce(
      (at, channel) =>
        channel.platform === source.platform && channel.accountId === source.accountId
          ? Math.max(at, channel.replyRetryAt)
          : at,
      0,
    );
  }

  function enqueueReply(
    channelId: number,
    text: string | undefined,
    {
      attachments = [],
      priority = true,
      ...delivery
    }: Partial<
      Pick<
        State["outbox"][number],
        | "interactionId"
        | "questionIndex"
        | "messageId"
        | "menuId"
        | "markdown"
        | "resendOnMissingEdit"
        | "priority"
        | "taskId"
        | "segmentId"
      >
    > & { attachments?: AgentAttachment[] } = {},
  ) {
    if (text === undefined) return;
    const channel = state.channels.find((item) => item.id === channelId);
    if (!channel) return;
    const capabilities = capabilitiesFor(channel.platform);
    const task = state.tasks.find((item) => item.id === delivery.taskId);
    const heading = task ? `${taskHeading(task, agentLabel, delivery.markdown)}\n\n` : "";
    if (delivery.messageId !== undefined && !capabilities.editMessages) {
      delete delivery.messageId;
      delete delivery.interactionId;
    }
    if (attachments.length && capabilities.attachments === "none") {
      text += `\n\nThis channel cannot deliver attachments: ${attachments.map((file) => file.name).join(", ")}`;
      attachments = [];
    }
    const body = text || "(No text reply)";
    const limit = delivery.markdown
      ? capabilities.markdownLimit
      : Math.min(2000, capabilities.markdownLimit);
    const parts =
      !text && attachments.length
        ? []
        : delivery.messageId !== undefined && !task
          ? [heading + text]
          : splitReply(body, heading, limit, Boolean(delivery.markdown));
    const firstId = replyId;
    for (const [index, part] of parts.entries()) {
      state.outbox.push({
        ...(index ? { afterId: replyId } : {}),
        id: ++replyId,
        channelId,
        priority,
        text: part,
        attempts: 0,
        retryAt: Date.now(),
        ...delivery,
        ...(index && delivery.taskId ? { messageId: undefined } : {}),
        ...(delivery.menuId || (delivery.interactionId && delivery.messageId === undefined)
          ? { promptEnd: index === parts.length - 1 }
          : {}),
      });
    }
    const preview = !parts.length && task ? task.previewMessages.at(-1) : undefined;
    for (const attachment of attachments) {
      state.outbox.push({
        ...(replyId === firstId && preview && task
          ? {
              failureTarget: {
                messageId: preview.messageId,
                text:
                  heading +
                  (drafts.get(task.id)?.find((row) => row.id === preview.segmentId)?.text ?? ""),
              },
            }
          : {}),
        ...(replyId > firstId ? { afterId: replyId } : {}),
        id: ++replyId,
        channelId,
        priority: false,
        text: task ? taskHeading(task, agentLabel) : "",
        ...(task ? { taskId: task.id } : {}),
        attachment,
        attempts: 0,
        retryAt: Date.now(),
      });
      if (task)
        channel.fileReceipts.push({
          taskId: task.id,
          sessionId: task.sessionId,
          runId: task.runId,
          agent: task.agent,
          name: attachment.name,
          outboxId: replyId,
          status: "pending",
        });
    }
  }

  function taskInSource(
    task: State["tasks"][number],
    source: Pick<ChannelIdentity, "platform" | "accountId" | "userId">,
  ) {
    return state.channels.some(
      (channel) =>
        channel.id === task.channelId &&
        channel.platform === source.platform &&
        channel.accountId === source.accountId &&
        channel.userId === source.userId,
    );
  }

  function activeTasks(source?: Pick<ChannelIdentity, "platform" | "accountId" | "userId">) {
    return state.tasks
      .filter((task) => !source || taskInSource(task, source))
      .map((task) =>
        structuredClone({
          ...task,
          interactions: state.interactions.filter(
            (item) => item.taskId === task.id && item.status !== "closed",
          ),
        }),
      );
  }

  function createTask(
    channel: State["channels"][number],
    prompt: string,
    attachments: Attachment[] = [],
    cron: State["tasks"][number]["cron"] = null,
  ) {
    return update(() => {
      if (!cron && activeTasks().some((task) => matchesSession(task, channel)))
        throw new Error("A task is already running in this session.");
      const task: State["tasks"][number] = {
        id: state.nextTaskId++,
        channelId: channel.id,
        cron,
        cwd: channel.cwd,
        agent: channel.agent,
        sessionId: channel.sessionId,
        sessionName: channel.sessionName,
        sessionGeneration: channel.sessionGeneration,
        runId: null,
        previewMessages: [],
        prompt,
        attachments,
        permissionMode: channel.permissionMode,
        model: channel.model,
        reasoningEffort: channel.reasoningEffort,
        inputs: [],
        status: "queued",
      };
      state.tasks.push(task);
      return task;
    });
  }

  // Only message references survive a restart. Never recreate actionable stale choices.
  for (const channel of saved?.channels ?? []) {
    if (channel.menuMessageIds && capabilitiesFor(channel.platform).editMessages)
      for (const messageId of channel.menuMessageIds)
        enqueueReply(channel.id, "Menu expired. Reopen it and try again.", { messageId });
  }
  for (const interaction of saved?.interactions ?? []) {
    const task = state.tasks.find((item) => item.id === interaction.taskId);
    const channel = state.channels.find((item) => item.id === task?.channelId);
    if (!task || !channel) continue;
    const text = `${taskHeading(task, agentLabel)}\n\nService restarted. Request closed.`;
    if (capabilitiesFor(channel.platform).editMessages) {
      for (const messageId of interaction.messageIds) enqueueReply(channel.id, text, { messageId });
    } else enqueueReply(channel.id, text);
  }
  options.save(savedState(state));

  const crons = createCrons({
    readCrons: options.readCrons,
    changeSchedule(action) {
      // Persist the channel before a new schedule can reference it. The outer
      // accept() saves the reply and queue changes only after the config write.
      options.save(savedState(state));
      const previous = structuredClone({ crons: state.crons, nextCronId: state.nextCronId });
      const reply = action();
      const error = options.saveCrons(scheduleConfig(state));
      if (error) Object.assign(state, previous);
      return error ?? reply;
    },
    read: () => state,
    update,
    platformLabel: options.platformLabel,
    agentLabel,
    permissionLabel,
    enqueueReply,
    createTask: (channel, cron, scheduledAt) =>
      createTask(
        {
          ...channel,
          cwd: cron.cwd,
          agent: cron.agent,
          sessionId: null,
          sessionName: undefined,
          model: cron.model,
          reasoningEffort: cron.reasoningEffort,
          permissionMode: cron.permissionMode,
        },
        cron.prompt,
        [],
        { id: cron.id, scheduledAt },
      ),
  });

  function setAgent(channelId: number, nextAgent: string, label?: string, messageId?: MessageId) {
    return update(() => {
      const channel = state.channels.find((item) => item.id === channelId);
      if (!channel) return;
      const previousAgent = channel.agent;
      closeMenus(channel, messageId);
      if (previousAgent !== nextAgent) {
        channel.agentStates[previousAgent] = {
          cwd: channel.cwd,
          sessionId: channel.sessionId,
          sessionName: channel.sessionName,
          permissionMode: channel.permissionMode,
          model: channel.model,
          reasoningEffort: channel.reasoningEffort,
        };
        const restored = channel.agentStates[nextAgent];
        const sameCwd = Boolean(restored && restored.cwd === channel.cwd);
        channel.agent = nextAgent;
        channel.sessionGeneration += 1;
        channel.sessionId = sameCwd ? (restored?.sessionId ?? null) : null;
        channel.sessionName = sameCwd ? restored?.sessionName : undefined;
        channel.permissionMode = sameCwd ? (restored?.permissionMode ?? null) : null;
        channel.model = sameCwd ? (restored?.model ?? null) : null;
        channel.reasoningEffort = sameCwd ? (restored?.reasoningEffort ?? null) : null;
      }
      if (!label) return;
      const session = channel.sessionId
        ? (channel.sessionName ?? "Selected")
        : "New session (send a message or use /list)";
      const summary = `Agent: ${label}\nDirectory: ${channel.cwd}\nSession: ${session}`;
      if (messageId === undefined) return summary;
      enqueueReply(channelId, `✓ ${summary}`, { messageId });
    });
  }

  const { closeMenu, closeMenus, ...menus } = createMenus({
    read: () => state,
    update,
    enqueueReply,
    capabilitiesFor,
  });

  function formatInteractionMessage(
    interaction: State["interactions"][number],
    message: State["interactions"][number]["messages"][number],
    reason: string,
  ) {
    const answer = interaction.questions[message.questionIndex ?? -1]?.answer;
    let text = message.text;
    if (answer) {
      const preview = [...answer].slice(0, 1000).join("");
      text += `\n\nSelected: ${preview}${preview.length < answer.length ? "…" : ""}`;
    }
    return `${text}\n\n${reason}`;
  }

  function closeInteraction(id: string, reason: string, questionIndex?: number) {
    const interaction = state.interactions.find((item) => item.id === id);
    if (!interaction || interaction.status === "closed") return;
    update(() => {
      const interaction = state.interactions.find((item) => item.id === id);
      const task = state.tasks.find((task) => task.id === interaction?.taskId);
      if (!interaction || !task) return;
      if (questionIndex === undefined) {
        interaction.status = "closed";
        interaction.resolution = reason;
      }
      state.outbox = state.outbox.filter(
        (reply) =>
          reply.interactionId !== id ||
          (questionIndex !== undefined && reply.questionIndex !== questionIndex),
      );
      const channel = state.channels.find((row) => row.id === task.channelId);
      if (channel && !capabilitiesFor(channel.platform).editMessages) {
        if (questionIndex === undefined && interaction.messages.length)
          enqueueReply(task.channelId, `${taskHeading(task, agentLabel)}\n\n${reason}`);
        return;
      }
      for (const message of interaction.messages) {
        if (questionIndex !== undefined && message.questionIndex !== questionIndex) continue;
        enqueueReply(task.channelId, formatInteractionMessage(interaction, message, reason), {
          interactionId: id,
          messageId: message.messageId,
          ...(message.questionIndex !== undefined ? { questionIndex: message.questionIndex } : {}),
        });
      }
    });
  }

  function finishTask(id: number, result: AgentResult) {
    if (!state.tasks.some((task) => task.id === id)) return;
    update(() => {
      const task = state.tasks.find((task) => task.id === id);
      if (!task) throw new Error("Task not found.");
      for (const interaction of state.interactions.filter((item) => item.taskId === id))
        closeInteraction(interaction.id, "Task ended. Request closed.");
      const messages = result.messages?.length ? result.messages : [{ text: result.text }];
      for (const [index, message] of messages.entries())
        enqueueReply(
          task.channelId,
          `${
            result.status !== "completed" && index === messages.length - 1
              ? `Task #${id} ${
                  {
                    failed: "Failed",
                    cancelled: "Stopped",
                    interrupted: "Unconfirmed",
                  }[result.status]
                }\n`
              : ""
          }${message.text}`,
          {
            taskId: id,
            segmentId: message.id,
            messageId: task.previewMessages.find((preview) => preview.segmentId === message.id)
              ?.messageId,
            markdown: true,
            priority: false,
            attachments: index === messages.length - 1 ? (result.attachments ?? []) : [],
          },
        );
      for (const [index, input] of task.inputs.entries()) {
        if (!["pending", "preparing", "sending"].includes(input.status)) continue;
        enqueueReply(
          task.channelId,
          `Task #${id}, message ${index + 1}: ${input.status === "sending" ? "delivery unconfirmed" : "not sent"}. Task ended; not retried. Check the session before resending.`,
        );
      }
      state.tasks = state.tasks.filter((item) => item.id !== id);
    });
    drafts.delete(id);
  }

  function cancelTask(id: number) {
    if (
      ["queued", "preparing"].includes(state.tasks.find((task) => task.id === id)?.status ?? "")
    ) {
      finishTask(id, { status: "cancelled", text: "Cancelled before starting." });
    } else
      update(() => {
        const task = state.tasks.find((task) => task.id === id);
        if (task) task.status = "cancelling";
        for (const interaction of state.interactions.filter((item) => item.taskId === id))
          closeInteraction(interaction.id, "Stopping. Request closed.");
      });
  }

  function findChannel(identity: ChannelIdentity) {
    return state.channels.find(
      (channel) =>
        channel.platform === identity.platform &&
        channel.accountId === identity.accountId &&
        channel.userId === identity.userId &&
        channel.chatId === identity.chatId,
    );
  }

  return {
    capabilitiesFor,
    fileDeliverySummary(channelId: number, agent: string, sessionId: string | null, runId: string) {
      if (!sessionId) return "";
      const receipts =
        state.channels
          .find((row) => row.id === channelId)
          ?.fileReceipts.filter(
            (row) => row.agent === agent && row.sessionId === sessionId && row.runId === runId,
          ) ?? [];
      return receipts
        .map((row) => {
          const status = {
            pending: "待发送",
            sending: "发送中",
            sent: "已发送",
            failed: "发送失败",
            unconfirmed: "发送结果未确认",
          }[row.status];
          return `Task #${row.taskId} · ${row.name} · ${status}${row.messageId ? `（消息 ${row.messageId}）` : ""}${row.detail ? ` · ${row.detail}` : ""}`;
        })
        .join("\n");
    },
    channelId(identity: ChannelIdentity) {
      return findChannel(identity)?.id;
    },
    pollingState(identity: ChannelIdentity) {
      const channel = findChannel(identity);
      return { cursor: channel?.pollCursor, replyContext: channel?.replyContext };
    },
    savePollCursor(identity: ChannelIdentity, cursor: string) {
      const channel = findChannel(identity);
      if (!channel || channel.pollCursor === cursor) return;
      update(() => {
        const current = findChannel(identity);
        if (current) current.pollCursor = cursor;
      });
    },
    accept(
      message: IncomingMessage,
      handle: (channel: Channel, content: Action) => string | undefined,
    ) {
      const callback = message.content.type === "menu" || message.content.type === "interaction";
      const existing = state.channels.find(
        (channel) =>
          channel.platform === message.channel.platform &&
          channel.accountId === message.channel.accountId &&
          channel.chatId === message.channel.chatId,
      );
      const now = Date.now();
      if (
        existing &&
        state.inboundUpdates.some(
          (item) =>
            item.channelId === existing.id &&
            item.eventId === message.eventId &&
            (item.expiresAt === undefined || item.expiresAt > now),
        )
      )
        return callback ? "Already handled." : undefined;
      return update(() => {
        let channel = state.channels.find((channel) => channel.id === existing?.id);
        if (!channel) {
          channel = {
            ...message.channel,
            id: state.channels.reduce((max, item) => Math.max(max, item.id), 0) + 1,
            cwd: options.cwd,
            agent: defaultAgent,
            agentStates: {},
            ...emptyMenus,
            sessionId: null,
            sessionGeneration: 0,
            fileReceipts: [],
            replyRetryAt: 0,
            permissionMode: null,
            model: null,
            reasoningEffort: null,
          };
          state.channels.push(channel);
        }
        channel.userId = message.channel.userId;
        if (message.replyContext) channel.replyContext = message.replyContext;
        const { deduplicationTtlMs: ttl, choices } = capabilitiesFor(channel.platform);
        if (ttl !== undefined)
          state.inboundUpdates = state.inboundUpdates.filter(
            (row) => row.expiresAt === undefined || row.expiresAt > now,
          );
        state.inboundUpdates.push({
          channelId: channel.id,
          eventId: message.eventId,
          ...(ttl !== undefined ? { expiresAt: now + ttl } : {}),
        });
        const content = resolveChoice(state, channel, message.content, choices);
        if (typeof content !== "string" && content.type === "command" && channel.commandMenu)
          closeMenu(channel, "command");
        const reply = typeof content === "string" ? content : handle(channel, content);
        if (!callback) enqueueReply(channel.id, reply);
        return reply;
      });
    },
    reply(
      channelId: number,
      text: string,
      delivery: Pick<State["outbox"][number], "markdown"> = {},
    ) {
      update(() => {
        if (state.channels.some((channel) => channel.id === channelId))
          enqueueReply(channelId, text, delivery);
      });
    },
    replyTask(id: number, text: string) {
      update(() => {
        const task = state.tasks.find((item) => item.id === id);
        if (task) enqueueReply(task.channelId, `${taskHeading(task, agentLabel)}\n\n${text}`);
      });
    },
    confirmUpdates(
      source: Pick<ChannelIdentity, "platform" | "accountId">,
      confirmed: (eventId: string) => boolean,
    ) {
      const pending = state.inboundUpdates.filter((item) => {
        const channel = state.channels.find((channel) => channel.id === item.channelId);
        return (
          channel?.platform !== source.platform ||
          channel.accountId !== source.accountId ||
          !confirmed(item.eventId)
        );
      });
      if (pending.length !== state.inboundUpdates.length)
        update(() => {
          state.inboundUpdates = pending;
        });
    },
    setAgent,
    setSession(
      channelId: number,
      cwd: string,
      session: { id: string | null; label?: string } | null,
      reply?: string,
      expectedAgent?: string,
    ) {
      update(() => {
        const channel = state.channels.find((channel) => channel.id === channelId);
        if (channel && (expectedAgent === undefined || channel.agent === expectedAgent)) {
          const nextSessionId = session?.id ?? null;
          if (cwd !== channel.cwd || !session || nextSessionId !== channel.sessionId) {
            channel.sessionGeneration += 1;
            channel.sessionName = undefined;
          }
          if (session?.id && session.label !== undefined)
            channel.sessionName = normalizeSessionName(session.label);
          closeMenus(channel);
          if (cwd !== channel.cwd) {
            channel.permissionMode = null;
            channel.model = null;
            channel.reasoningEffort = null;
          }
          Object.assign(channel, { cwd, sessionId: nextSessionId });
          if (reply) enqueueReply(channelId, reply);
        }
      });
    },
    ...menus,
    ...crons,
    activeTasks,
    hasWorkingTask(source: Pick<ChannelIdentity, "platform" | "accountId" | "userId">) {
      return state.tasks.some(
        (task) =>
          (task.status === "dispatching" || task.status === "running") &&
          taskInSource(task, source) &&
          !state.interactions.some(
            (item) => item.taskId === task.id && item.blocking && item.status !== "closed",
          ),
      );
    },
    sessionTask(channelId: number) {
      const channel = state.channels.find((item) => item.id === channelId);
      return channel && activeTasks().find((task) => matchesSession(task, channel));
    },
    setDraft(id: number, messages: AgentMessage[]) {
      if (state.tasks.some((task) => task.id === id && task.status === "running"))
        drafts.set(id, messages);
    },
    pendingDrafts(source: Pick<ChannelIdentity, "platform" | "accountId" | "userId">) {
      if (!capabilitiesFor(source.platform).editMessages) return [];
      return activeTasks(source).flatMap((task) => {
        const messages = drafts.get(task.id);
        if (task.status !== "running" || !messages?.length) return [];
        if (
          task.interactions.some(
            (item) => item.kind === "approval" && item.blocking && item.status !== "closed",
          )
        )
          return [];
        const channel = state.channels.find((channel) => channel.id === task.channelId);
        if (!channel) return [];
        return [
          {
            taskId: task.id,
            chatId: channel.chatId,
            messages: messages.map((message) => ({
              ...message,
              text: message.text.trim()
                ? `${taskHeading(task, agentLabel, true)}\n\n${message.text}`
                : "",
              messageId: task.previewMessages.find((preview) => preview.segmentId === message.id)
                ?.messageId,
            })),
          },
        ];
      });
    },
    recordPreview(id: number, messageId: MessageId, segmentId?: string) {
      if (!segmentId) return;
      update(() => {
        const task = state.tasks.find((item) => item.id === id);
        if (task && !task.previewMessages.some((preview) => preview.segmentId === segmentId))
          task.previewMessages.push({ segmentId, messageId });
        const reply = state.outbox.find(
          (item) => item.taskId === id && item.segmentId === segmentId && !item.attachment,
        );
        if (reply) reply.messageId = messageId;
      });
    },
    createTask,
    appendTaskInput(id: number, text: string, attachments: Attachment[] = []) {
      update(() => {
        const task = state.tasks.find((task) => task.id === id);
        if (!task || !["queued", "preparing", "dispatching", "running"].includes(task.status))
          throw new Error("Task cannot accept more input.");
        if (task.status === "queued") {
          task.prompt += `\n\n${text}`;
          task.attachments.push(...attachments);
        } else task.inputs.push({ text, attachments, status: "pending" });
      });
    },
    claimTaskInput(id: number) {
      const task = state.tasks.find((task) => task.id === id && task.status === "running");
      const index = task?.inputs.findIndex((input) => input.status === "pending") ?? -1;
      if (!task || index < 0) return;
      return update(() => {
        const input = state.tasks.find((task) => task.id === id)?.inputs[index];
        if (!input) throw new Error("Input not found.");
        input.status = "preparing";
        return { index, text: input.text, attachments: input.attachments };
      });
    },
    markTaskInputSending(id: number, index: number) {
      const task = state.tasks.find((task) => task.id === id && task.status === "running");
      if (task?.inputs[index]?.status !== "preparing") return false;
      return update(() => {
        const input = state.tasks.find((task) => task.id === id)?.inputs[index];
        if (!input) return false;
        input.status = "sending";
        return true;
      });
    },
    finishTaskInput(id: number, index: number, error?: string) {
      update(() => {
        const task = state.tasks.find((task) => task.id === id);
        const input = task?.inputs[index];
        if (!task || !input || !["preparing", "sending"].includes(input.status)) return;
        input.status = error === undefined ? "accepted" : "failed";
        if (error !== undefined)
          enqueueReply(task.channelId, `Task #${id}, message ${index + 1}: ${error}`);
      });
    },
    claimTask(
      source: Pick<ChannelIdentity, "platform" | "accountId" | "userId">,
      claimedIds: ReadonlySet<number>,
    ) {
      const index = state.tasks.findIndex(
        (task) =>
          !claimedIds.has(task.id) &&
          state.channels.some(
            (channel) =>
              channel.id === task.channelId &&
              channel.platform === source.platform &&
              channel.accountId === source.accountId &&
              channel.userId === source.userId,
          ),
      );
      const task = state.tasks[index];
      if (!task) return;
      return update(() => {
        const claimed = {
          ...task,
          status:
            task.status === "cancelling"
              ? ("cancelling" as const)
              : !task.runId && task.attachments.length
                ? ("preparing" as const)
                : ("dispatching" as const),
        };
        state.tasks[index] = claimed;
        return claimed;
      });
    },
    markDispatching(id: number) {
      if (!state.tasks.some((task) => task.id === id && task.status === "preparing")) return false;
      return update(() => {
        const task = state.tasks.find((task) => task.id === id);
        if (!task) return false;
        task.status = "dispatching";
        return true;
      });
    },
    recordSession(id: number, sessionId: string) {
      const current = state.tasks.find((task) => task.id === id);
      if (!current || current.sessionId === sessionId) return;
      update(() => {
        const task = state.tasks.find((task) => task.id === id);
        if (!task || task.sessionId === sessionId) return;
        const channel = state.channels.find((channel) => channel.id === task.channelId);
        if (channel && !task.cron && matchesSession(task, channel)) {
          channel.sessionId = sessionId;
          channel.sessionName = undefined;
        }
        task.sessionId = sessionId;
        task.sessionName = undefined;
      });
    },
    recordSessionName(id: number, sessionId: string, label: string) {
      const sessionName = normalizeSessionName(label);
      if (!sessionName || isPlaceholderSessionName(sessionName)) return;
      const task = state.tasks.find((task) => task.id === id && task.sessionId === sessionId);
      if (!task) return;
      const channel = state.channels.find((channel) => channel.id === task.channelId);
      const savedAgentState = !task.cron ? channel?.agentStates[task.agent] : undefined;
      if (
        task.sessionName === sessionName &&
        (!channel ||
          task.cron ||
          !matchesSession(task, channel) ||
          channel.sessionName === sessionName) &&
        (!savedAgentState ||
          savedAgentState.sessionId !== sessionId ||
          savedAgentState.sessionName === sessionName)
      )
        return;
      update(() => {
        const currentTask = state.tasks.find(
          (item) => item.id === id && item.sessionId === sessionId,
        );
        if (!currentTask) return;
        currentTask.sessionName = sessionName;
        const currentChannel = state.channels.find((item) => item.id === currentTask.channelId);
        if (currentChannel && !currentTask.cron) {
          if (matchesSession(currentTask, currentChannel)) currentChannel.sessionName = sessionName;
          const saved = currentChannel.agentStates[currentTask.agent];
          if (saved && saved.sessionId === sessionId) saved.sessionName = sessionName;
        }
      });
    },
    syncSessionName(channelId: number, agent: string, sessionId: string, label: string) {
      const sessionName = normalizeSessionName(label);
      if (!sessionName || isPlaceholderSessionName(sessionName)) return;
      const channel = state.channels.find((item) => item.id === channelId);
      if (!channel) return;
      const updateChannel =
        channel.agent === agent &&
        channel.sessionId === sessionId &&
        channel.sessionName !== sessionName;
      const savedAgentState = channel.agentStates[agent];
      const updateSavedAgent = Boolean(
        savedAgentState &&
          savedAgentState.sessionId === sessionId &&
          savedAgentState.sessionName !== sessionName,
      );
      const updateTasks = state.tasks.some(
        (task) =>
          task.channelId === channelId &&
          task.agent === agent &&
          task.sessionId === sessionId &&
          task.sessionName !== sessionName,
      );
      if (!updateChannel && !updateSavedAgent && !updateTasks) return;
      update(() => {
        const currentChannel = state.channels.find((item) => item.id === channelId);
        if (!currentChannel) return;
        if (currentChannel.agent === agent && currentChannel.sessionId === sessionId)
          currentChannel.sessionName = sessionName;
        const saved = currentChannel.agentStates[agent];
        if (saved && saved.sessionId === sessionId) saved.sessionName = sessionName;
        for (const task of state.tasks) {
          if (task.channelId === channelId && task.agent === agent && task.sessionId === sessionId)
            task.sessionName = sessionName;
        }
      });
    },
    markRunning(id: number, runId: string) {
      update(() => {
        const task = state.tasks.find((task) => task.id === id);
        if (!task) return;
        if (task.runId && task.runId !== runId) throw new Error("Task turn changed.");
        task.runId = runId;
        if (task.status === "dispatching") task.status = "running";
      });
    },
    cancelTask,
    finishTask,
    addInteraction(taskId: number, request: AgentInteraction) {
      update(() => {
        const task = state.tasks.find((task) => task.id === taskId && task.status === "running");
        if (!task || state.interactions.some((item) => item.id === request.id)) return;
        state.interactions.push({
          ...request,
          taskId,
          questions: request.questions.map((question) => ({ ...question, answer: null })),
          decision: null,
          status: "pending",
          resolution: null,
          messages: [],
        });
        const channel = state.channels.find((item) => item.id === task.channelId);
        if (!channel) return;
        const { choices } = capabilitiesFor(channel.platform);
        if (request.kind === "approval") {
          const prompt =
            choices === "buttons"
              ? "Choose below."
              : `${request.choices.map((choice, i) => `${i + 1}. ${choice.label}`).join("\n")}\n${choices === "numbered" ? "请引用本条消息回复选项序号。" : "Reply to this message with the option number."}`;
          enqueueReply(
            task.channelId,
            `${taskHeading(task, agentLabel)}\n\nApproval\n${request.text}\n\n${prompt}`,
            { interactionId: request.id },
          );
        } else {
          for (const [index, question] of request.questions.entries()) {
            const instruction =
              choices === "numbered"
                ? question.allowText
                  ? "请引用本条消息回复答案。"
                  : "请引用本条消息回复选项序号。"
                : `${choices === "buttons" && question.options.length ? "Choose an option or reply" : "Reply"}${question.allowText ? " to this message." : " with the option number or label."}`;
            enqueueReply(
              task.channelId,
              `${taskHeading(task, agentLabel)}\n\nQuestion ${index + 1}/${request.questions.length}\n${question.header}\n${question.question}${question.options.map((option, i) => `\n\n${i + 1}. ${option.label}\n${option.description}`).join("")}\n\n${instruction}\nAnswer all questions to submit.`,
              { interactionId: request.id, questionIndex: index },
            );
          }
        }
      });
    },
    answerInteraction(
      channelId: number,
      content: Extract<IncomingMessage["content"], { type: "interaction" | "text" }>,
    ) {
      const interaction = state.interactions.find(
        (item) =>
          (content.type === "interaction"
            ? item.id === content.id
            : item.messages.some((message) => message.messageId === content.replyToMessageId)) &&
          state.tasks.some((task) => task.id === item.taskId && task.channelId === channelId),
      );
      if (!interaction)
        return content.type === "interaction"
          ? "Request expired."
          : content.replyToMessageId !== undefined
            ? "Send a new message to continue."
            : undefined;
      const task = state.tasks.find((task) => task.id === interaction.taskId);
      const message = interaction.messages.find(
        (item) =>
          item.messageId ===
          (content.type === "interaction" ? content.messageId : content.replyToMessageId),
      );
      if (
        task?.status !== "running" ||
        !message ||
        interaction.status !== "pending" ||
        (interaction.expiresAt !== null && interaction.expiresAt <= Date.now())
      )
        return "Request closed. Check /status.";
      if (interaction.kind === "approval") {
        let choice: AgentInteraction["choices"][number] | undefined;
        if (content.type === "text") {
          const channel = state.channels.find((item) => item.id === channelId);
          if (!channel || capabilitiesFor(channel.platform).choices === "buttons")
            return "Use the approval buttons.";
          choice = interaction.choices.find(
            (_, index) => String(index + 1) === content.text.trim(),
          );
        } else if (content.action === "approval" && Number.isInteger(content.optionIndex))
          choice = interaction.choices[content.optionIndex ?? -1];
        if (!choice) return "Invalid approval option.";
        const decision = choice.id;
        update(() => {
          const current = state.interactions.find((item) => item.id === interaction.id);
          if (!current) return;
          current.decision = decision;
          current.status = "ready";
        });
        return "Saved. Submitting...";
      }
      const question =
        message.questionIndex === undefined
          ? undefined
          : interaction.questions[message.questionIndex];
      if (!question || question.answer !== null) return "Question closed.";
      let answer: string | undefined;
      if (content.type === "interaction") {
        if (
          content.action !== "option" ||
          content.questionIndex !== message.questionIndex ||
          content.optionIndex === undefined
        )
          return "Invalid option.";
        answer = question.options[content.optionIndex]?.label;
      } else {
        answer = content.text.trim();
        answer =
          question.options.find(
            (option, index) => String(index + 1) === answer || option.label === answer,
          )?.label ?? (question.allowText ? answer : undefined);
      }
      if (!answer) return "Invalid answer. Try again.";
      update(() => {
        const current = state.interactions.find((item) => item.id === interaction.id);
        const question = current?.questions[message.questionIndex ?? -1];
        if (!current || !question) return;
        question.answer = answer;
        closeInteraction(interaction.id, "Answer saved.", message.questionIndex);
        if (current.questions.every((question) => question.answer !== null))
          current.status = "ready";
      });
      return "Answer saved.";
    },
    claimInteraction(taskId: number) {
      const interaction = state.interactions.find(
        (item) =>
          item.taskId === taskId &&
          item.status === "ready" &&
          (item.expiresAt === null || item.expiresAt > Date.now()),
      );
      if (
        !interaction ||
        !state.tasks.some((task) => task.id === taskId && task.status === "running")
      )
        return;
      return update(() => {
        const current = state.interactions.find((item) => item.id === interaction.id);
        if (!current) return;
        current.status = "sending";
        const answer: InteractionAnswer =
          current.kind === "approval" && current.decision
            ? { decision: current.decision }
            : {
                answers: Object.fromEntries(
                  current.questions.map((question) => [
                    question.id,
                    { answers: [question.answer ?? ""] },
                  ]),
                ),
              };
        return { id: current.id, answer };
      });
    },
    closeInteraction,
    recoverTasks() {
      for (const channel of state.channels) {
        for (const file of channel.fileReceipts) {
          if (file.status === "sending")
            update(() =>
              settleReply(file.outboxId, undefined, "服务重启，未取得附件发送回执。", true),
            );
        }
      }
      for (const channel of [...state.channels]) {
        if (!availableAgents.has(channel.agent)) {
          setAgent(channel.id, defaultAgent);
        }
      }
      for (const task of state.tasks.filter((task) => task.status !== "queued")) {
        if (
          task.status === "preparing" ||
          task.inputs.some((input) => input.status === "preparing")
        )
          update(() => {
            const current = state.tasks.find((item) => item.id === task.id);
            if (!current) return;
            if (current.status === "preparing") current.status = "queued";
            for (const input of current.inputs)
              if (input.status === "preparing") input.status = "pending";
          });
        if (task.status === "preparing") continue;
        if (task.sessionId && task.runId) {
          for (const [index, input] of task.inputs.entries()) {
            if (input.status !== "sending") continue;
            update(() => {
              const current = state.tasks.find((item) => item.id === task.id)?.inputs[index];
              if (current) current.status = "failed";
              enqueueReply(
                task.channelId,
                `Task #${task.id}, message ${index + 1}: delivery unconfirmed after restart. Not retried; check the session before resending.`,
              );
            });
          }
          continue;
        }
        finishTask(task.id, {
          status: "interrupted",
          text: "Service restarted; task result unknown. Check the project before sending a new task.",
        });
      }
    },
    replyRetryAt,
    claimReply(
      source: Pick<ChannelIdentity, "platform" | "accountId" | "userId">,
      kind: "priority" | "text" | "attachment" = "text",
    ) {
      const matches = (channel: Channel) =>
        channel.platform === source.platform &&
        channel.accountId === source.accountId &&
        channel.userId === source.userId;
      const channels = state.channels.filter(matches);
      if (
        !channels.length ||
        replyRetryAt(source) > Date.now() ||
        [...delivering.values()].some(
          (reply) =>
            Boolean(reply.attachment) === (kind === "attachment") &&
            reply.priority === (kind === "priority") &&
            channels.some((channel) => channel.id === reply.channelId),
        )
      )
        return;
      const now = Date.now();
      if (channels.some((channel) => openMenus(channel).some(({ menu }) => menu.expiresAt <= now)))
        update(() => {
          for (const channel of state.channels.filter(matches))
            for (const { kind, menu } of openMenus(channel))
              if (menu.expiresAt <= now) closeMenu(channel, kind);
        });
      for (const reply of state.outbox) {
        if (
          reply.priority !== (kind === "priority") ||
          Boolean(reply.attachment) !== (kind === "attachment")
        )
          continue;
        const interaction = state.interactions.find((item) => item.id === reply.interactionId);
        if (
          reply.interactionId &&
          reply.messageId === undefined &&
          (interaction?.status !== "pending" ||
            (interaction.expiresAt !== null && interaction.expiresAt <= Date.now()) ||
            (reply.questionIndex !== undefined &&
              interaction.questions[reply.questionIndex]?.answer !== null))
        )
          continue;
        const channel = state.channels.find((channel) => channel.id === reply.channelId);
        if (channel && matches(channel)) {
          if (
            reply.retryAt > Date.now() ||
            (reply.afterId !== undefined &&
              (delivering.has(reply.afterId) ||
                state.outbox.some((item) => item.id === reply.afterId))) ||
            (reply.messageId !== undefined &&
              state.outbox.some(
                (item) =>
                  item.id < reply.id &&
                  item.channelId === reply.channelId &&
                  item.messageId === reply.messageId,
              ))
          ) {
            if (kind !== "priority") return;
            continue;
          }
          if (reply.attachment)
            update(() => {
              const file = findFileReceipt(reply);
              if (file) file.status = "sending";
            });
          delivering.set(reply.id, structuredClone(reply));
          return structuredClone({
            ...reply,
            chatId: channel.chatId,
            supportsButtons: capabilitiesFor(channel.platform).choices === "buttons",
            interaction,
            menu: findMenu(channel, reply.menuId)?.menu,
          });
        }
      }
    },
    removeReply(id: number, messageId?: MessageId, failureNotice?: string, unconfirmed = false) {
      update(() => {
        const reply = settleReply(id, messageId, failureNotice, unconfirmed);
        if (!reply || (!reply.menuId && !reply.interactionId)) return;
        const { channelId, menuId, interactionId, questionIndex, text } = reply;
        const channel = state.channels.find((item) => item.id === channelId);
        if (!channel) return;
        if (menuId) {
          const active = findMenu(channel, menuId);
          if (messageId === undefined) {
            if (active) closeMenu(channel, active.kind);
            return;
          }
          if (!reply.promptEnd) return;
          if (active && active.menu.expiresAt > Date.now()) {
            active.menu.messages = [{ messageId, text }];
          } else if (
            capabilitiesFor(channel.platform).editMessages &&
            !state.outbox.some(
              (item) => item.channelId === channelId && item.messageId === messageId,
            )
          )
            enqueueReply(channelId, text, { messageId });
          return;
        }
        // Only the last part contains the options and can accept an answer.
        if (messageId === undefined || !reply.promptEnd) return;
        const interaction = state.interactions.find((item) => item.id === interactionId);
        if (!interaction) return;
        const message = { messageId, text, questionIndex };
        interaction.messages.push(message);
        if (!capabilitiesFor(channel.platform).editMessages) return;
        if (
          interaction.status !== "pending" ||
          (interaction.expiresAt !== null && interaction.expiresAt <= Date.now()) ||
          (questionIndex !== undefined && interaction.questions[questionIndex]?.answer !== null)
        )
          enqueueReply(
            channelId,
            formatInteractionMessage(
              interaction,
              message,
              interaction.resolution ?? "Request closed.",
            ),
            { interactionId, messageId, questionIndex },
          );
      });
    },
    retryReply(id: number, seconds: number, retryAll = false) {
      update(() => {
        const reply = state.outbox.find((reply) => reply.id === id);
        const channel = retryAll
          ? state.channels.find(
              (channel) => channel.id === (reply?.channelId ?? delivering.get(id)?.channelId),
            )
          : undefined;
        delivering.delete(id);
        if (reply?.attachment) {
          const file = findFileReceipt(reply);
          if (file) file.status = "pending";
        }
        if (reply)
          Object.assign(reply, {
            attempts: reply.attempts + 1,
            retryAt: Date.now() + seconds * 1000,
          });
        if (channel)
          channel.replyRetryAt = Math.max(channel.replyRetryAt, Date.now() + seconds * 1_000);
      });
    },
  };
}

export type CoreState = ReturnType<typeof createState>;
