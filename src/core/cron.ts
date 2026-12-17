import { Cron } from "croner";
import { truncateText } from "../utils/text.js";
import { activeTaskStatuses, type State } from "./schema.js";
import type { ChannelIdentity } from "./types.js";

type Source = Omit<ChannelIdentity, "chatId">;
type Schedule = State["crons"][number];

function nextRun(expression: string, timezone: string, after: number) {
  let cron: Cron | undefined;
  try {
    if (expression.trim().split(/\s+/).length !== 5) return null;
    cron = new Cron(expression, { timezone, mode: "5-part", paused: true });
    return cron.nextRun(new Date(after))?.getTime() ?? null;
  } catch {
    return null;
  } finally {
    cron?.stop();
  }
}

function formatTime(timestamp: number | null, timezone: string) {
  if (timestamp === null) return "—";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(timestamp);
}

function formatModel(model: string | null, reasoningEffort: string | null) {
  const base = model ?? "Default";
  return reasoningEffort ? `${base} · ${reasoningEffort}` : base;
}

export function createCrons(context: {
  read: () => State;
  update: <T>(action: () => T) => T;
  platformLabel: (platform: string) => string;
  agentLabel: (agentId: string) => string;
  permissionLabel: (agentId: string, mode: string | null) => string;
  enqueueReply: (channelId: number, text: string) => void;
  createTask: (
    channel: State["channels"][number],
    cron: Schedule,
    scheduledAt: number,
  ) => State["tasks"][number];
}) {
  function channelsFor(sources: readonly Source[]) {
    return new Set(
      context
        .read()
        .channels.filter((channel) =>
          sources.some(
            (source) =>
              channel.platform === source.platform &&
              channel.accountId === source.accountId &&
              channel.userId === source.userId,
          ),
        )
        .map((channel) => channel.id),
    );
  }

  function activeTask(cronId: number) {
    return context
      .read()
      .tasks.find((task) => task.cron?.id === cronId && activeTaskStatuses.has(task.status));
  }

  function advance(cron: Schedule, after: number) {
    cron.nextRunAt = nextRun(cron.expression, cron.timezone, after);
    if (cron.nextRunAt !== null) return;
    cron.enabled = false;
    cron.pendingRuns = [];
    context.enqueueReply(
      cron.channelId,
      `Cron #${cron.id} disabled: invalid expression or timezone, or no future run. Delete and recreate the schedule.`,
    );
  }

  return {
    handleCron(channelId: number, args: string, now = Date.now()) {
      const state = context.read();
      const channel = state.channels.find((item) => item.id === channelId);
      if (!channel?.cwd) return "Set a working directory with /cwd first.";
      const cwd = channel.cwd;
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const usage = [
        "/cron — List all scheduled tasks",
        "/cron add <minute> <hour> <day> <month> <weekday> <task>",
        "/cron del <id> — Delete a schedule",
        "/cron enable <id> — Enable a schedule",
        "/cron disable <id> — Disable a schedule",
        `New schedule timezone: ${timezone} (server timezone)`,
        "Example: /cron add 0 9 * * 1-5 Check the project and report issues",
      ].join("\n");
      const input = args.trim();
      if (!input) {
        const { crons } = state;
        if (!crons.length) return `No scheduled tasks.\n\n${usage}`;
        const platformByChannel = new Map(
          state.channels.map(({ id, platform }) => [id, context.platformLabel(platform)]),
        );
        return [
          `Scheduled tasks: ${crons.length}`,
          ...crons.map((cron) => {
            const running = activeTask(cron.id);
            const heading = [
              `#${cron.id}`,
              cron.enabled ? "Enabled" : "Disabled",
              running ? `Active task: #${running.id}` : "",
              cron.pendingRuns.length ? `Pending: ${cron.pendingRuns.length}` : "",
            ]
              .filter(Boolean)
              .join(" · ");
            return [
              heading,
              cron.expression,
              `Platform: ${platformByChannel.get(cron.channelId) ?? "Unknown"}`,
              `Agent: ${context.agentLabel(cron.agent)}`,
              `Model: ${formatModel(cron.model, cron.reasoningEffort)}`,
              `Permissions: ${context.permissionLabel(cron.agent, cron.permissionMode)}`,
              `Timezone: ${cron.timezone}`,
              `Directory: ${cron.cwd}`,
              `Task: ${cron.prompt}`,
              `Next: ${formatTime(cron.nextRunAt, cron.timezone)}`,
            ].join("\n");
          }),
        ].join("\n\n");
      }
      const add = input.match(/^add\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+([\s\S]+)$/);
      if (add) {
        const expression = add.slice(1, 6).join(" ");
        const prompt = add[6]?.trim();
        const nextRunAt = nextRun(expression, timezone, now);
        if (!prompt || nextRunAt === null)
          return `Invalid cron expression or no future run. Use five fields.\n\n${usage}`;
        return context.update(() => {
          const state = context.read();
          const id = state.nextCronId++;
          state.crons.push({
            id,
            channelId,
            expression,
            timezone,
            prompt,
            cwd,
            agent: channel.agent,
            model: channel.model,
            reasoningEffort: channel.reasoningEffort,
            permissionMode: channel.permissionMode,
            enabled: true,
            nextRunAt,
            pendingRuns: [],
          });
          return `Cron #${id} created (enabled).\n${expression}\nAgent: ${context.agentLabel(channel.agent)}\nModel: ${formatModel(channel.model, channel.reasoningEffort)}\nPermissions: ${context.permissionLabel(channel.agent, channel.permissionMode)}\nTimezone: ${timezone}\nDirectory: ${cwd}\nTask: ${prompt}\nNext: ${formatTime(nextRunAt, timezone)}`;
        });
      }
      const action = input.match(/^(del|enable|disable)\s+([1-9]\d*)$/);
      const id = Number(action?.[2]);
      if (!action || !Number.isSafeInteger(id)) return usage;
      const cron = state.crons.find((item) => item.id === id);
      if (!cron) return "Schedule not found. Send /cron to see task IDs.";
      if (action[1] === "enable" && cron.enabled)
        return `Cron #${cron.id} is already enabled.\nNext: ${formatTime(cron.nextRunAt, cron.timezone)} (${cron.timezone})`;
      const nextRunAt =
        action[1] === "enable" ? nextRun(cron.expression, cron.timezone, now) : null;
      if (action[1] === "enable" && nextRunAt === null)
        return "No future run could be calculated. Delete and recreate the schedule.";
      return context.update(() => {
        const state = context.read();
        const current = state.crons.find((item) => item.id === cron.id);
        if (!current) return "Schedule not found.";
        const active = activeTask(current.id);
        if (action[1] === "del") state.crons = state.crons.filter((item) => item.id !== current.id);
        else {
          current.enabled = action[1] === "enable";
          current.nextRunAt = nextRunAt;
          current.pendingRuns = [];
        }
        return `Cron #${current.id} ${action[1] === "del" ? "deleted" : current.enabled ? "enabled" : "disabled"}.${action[1] === "enable" ? `\nNext: ${formatTime(nextRunAt, current.timezone)} (${current.timezone})` : active ? "\nThe active task will continue." : ""}`;
      });
    },
    recoverCrons(source: Source, now = Date.now()) {
      const channels = channelsFor([source]);
      const missed = (cron: Schedule) =>
        cron.enabled &&
        channels.has(cron.channelId) &&
        cron.nextRunAt !== null &&
        cron.nextRunAt <= now;
      if (!context.read().crons.some(missed)) return;
      context.update(() => {
        for (const cron of context.read().crons) if (missed(cron)) advance(cron, now);
      });
    },
    tickCrons(sources: readonly Source[], now = Date.now()) {
      const channels = channelsFor(sources);
      const needsTick = (cron: Schedule) =>
        cron.enabled &&
        channels.has(cron.channelId) &&
        ((cron.nextRunAt !== null && cron.nextRunAt <= now) ||
          (cron.pendingRuns.length > 0 && !activeTask(cron.id)));
      if (!context.read().crons.some(needsTick)) return;

      context.update(() => {
        const state = context.read();
        for (const cron of state.crons) {
          if (!needsTick(cron)) continue;
          while (cron.nextRunAt !== null && cron.nextRunAt <= now) {
            cron.pendingRuns.push(cron.nextRunAt);
            advance(cron, cron.nextRunAt);
          }
          if (activeTask(cron.id)) continue;
          const channel = state.channels.find((item) => item.id === cron.channelId);
          if (!channel) continue;
          const scheduledAt = cron.pendingRuns.shift();
          if (scheduledAt === undefined) continue;
          const task = context.createTask(channel, cron, scheduledAt);
          context.enqueueReply(
            channel.id,
            `Cron #${cron.id} queued task #${task.id}.\nScheduled: ${formatTime(scheduledAt, cron.timezone)} (${cron.timezone})\nDirectory: ${cron.cwd}\nTask: ${truncateText(cron.prompt, 100)}`,
          );
        }
      });
    },
  };
}
