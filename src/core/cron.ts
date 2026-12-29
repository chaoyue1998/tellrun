import { Cron } from "croner";
import { truncateText } from "../utils/text.js";
import type { CronConfig, SavedState, State } from "./schema.js";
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

export function loadSchedules(
  config: CronConfig,
  channels: SavedState["channels"],
  queues: SavedState["cronStates"] | Schedule[],
  now = Date.now(),
  deletingId?: number,
) {
  const previous = new Map(queues.map((row) => [row.id, row] as const));
  const channelIds = new Set(channels.map((channel) => channel.id));
  const crons = config.crons.map((cron) => {
    if (!channelIds.has(cron.channelId))
      throw new Error(`Invalid cron.json: unknown channel for schedule #${cron.id}.`);
    const prior = previous.get(cron.id);
    // Keep due triggers. Deleting an unchanged schedule needs no future run.
    if (
      prior &&
      "expression" in prior &&
      prior.expression === cron.expression &&
      prior.timezone === cron.timezone &&
      (prior.enabled === cron.enabled || cron.id === deletingId)
    )
      return { ...cron, nextRunAt: prior.nextRunAt, pendingRuns: prior.pendingRuns };
    const next = nextRun(cron.expression, cron.timezone, now);
    if (next === null)
      throw new Error(`Invalid cron.json: check expression and timezone for schedule #${cron.id}.`);
    return {
      ...cron,
      nextRunAt: cron.enabled ? next : null,
      pendingRuns: cron.enabled ? (prior?.pendingRuns ?? []) : [],
    };
  });
  return { nextCronId: config.nextCronId, crons };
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
  readCrons: () => CronConfig;
  applySchedules: (
    schedules: Pick<State, "crons" | "nextCronId">,
    writeConfig: boolean,
  ) => string | undefined;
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
    return context.read().tasks.find((task) => task.cron?.id === cronId);
  }

  function advance(cron: Schedule, after: number) {
    cron.nextRunAt = nextRun(cron.expression, cron.timezone, after);
    if (cron.nextRunAt !== null) return;
    cron.enabled = false;
    cron.pendingRuns = [];
    context.enqueueReply(
      cron.channelId,
      `Cron #${cron.id} paused: no future run could be calculated. Delete it with /cron del ${cron.id} or fix cron.json.`,
    );
  }

  function readSchedules(now: number, previous: Schedule[], deletingId?: number) {
    const state = context.read();
    try {
      const config = context.readCrons();
      if (config.nextCronId < state.nextCronId)
        return "Invalid cron.json: nextCronId cannot decrease.";
      return loadSchedules(config, state.channels, previous, now, deletingId);
    } catch (error) {
      return error instanceof Error ? error.message : "Cannot read cron.json.";
    }
  }

  return {
    checkCronConfig() {
      // Recalculate every schedule just as a fresh service would.
      const loaded = readSchedules(Date.now(), []);
      return typeof loaded === "string" ? loaded : undefined;
    },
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
        const loaded = readSchedules(now, state.crons);
        if (typeof loaded === "string") return loaded;
        const id = loaded.nextCronId++;
        loaded.crons.push({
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
        const error = context.applySchedules(loaded, true);
        if (error) return error;
        return `Cron #${id} created (enabled).\n${expression}\nAgent: ${context.agentLabel(channel.agent)}\nModel: ${formatModel(channel.model, channel.reasoningEffort)}\nPermissions: ${context.permissionLabel(channel.agent, channel.permissionMode)}\nTimezone: ${timezone}\nDirectory: ${cwd}\nTask: ${prompt}\nNext: ${formatTime(nextRunAt, timezone)}`;
      }
      const action = input.match(/^(del|enable|disable)\s+([1-9]\d*)$/);
      const id = Number(action?.[2]);
      if (!action || !Number.isSafeInteger(id)) return usage;
      const deleting = action[1] === "del";
      const enable = action[1] === "enable";
      const loaded = readSchedules(now, state.crons, deleting ? id : undefined);
      if (typeof loaded === "string") return loaded;
      const cron = loaded.crons.find((item) => item.id === id);
      if (!cron) return "Schedule not found. Send /cron to see task IDs.";

      const writeConfig = deleting || cron.enabled !== enable;
      const already =
        !writeConfig && state.crons.find((item) => item.id === id)?.enabled === enable;
      if (deleting) {
        loaded.crons = loaded.crons.filter((item) => item.id !== id);
      } else if (writeConfig) {
        cron.enabled = enable;
        cron.nextRunAt = enable ? nextRun(cron.expression, cron.timezone, now) : null;
        if (enable && cron.nextRunAt === null)
          return "No future run could be calculated. Delete and recreate the schedule.";
        cron.pendingRuns = [];
      }

      const error = context.applySchedules(loaded, writeConfig);
      if (error) return error;
      const status = deleting ? "deleted" : enable ? "enabled" : "disabled";
      const reply = `Cron #${id} ${already ? "is already " : ""}${status}.`;
      if (enable)
        return `${reply}\nNext: ${formatTime(cron.nextRunAt, cron.timezone)} (${cron.timezone})`;
      return activeTask(id) ? `${reply} The active task will continue.` : reply;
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
