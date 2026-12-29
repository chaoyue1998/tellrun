import { openMenus } from "./choices.js";
import type { CronConfig, SavedState, State } from "./schema.js";

export const emptyMenus = {
  commandMenu: null,
  agentMenu: null,
  sessionMenu: null,
  cwdMenu: null,
  permissionMenu: null,
  modelMenu: null,
};

export function scheduleConfig(state: Pick<State, "crons" | "nextCronId">): CronConfig {
  return {
    nextCronId: state.nextCronId,
    crons: state.crons.map(({ nextRunAt, pendingRuns, ...config }) => config),
  };
}

export function savedState(
  state: State,
  delivering: Iterable<State["outbox"][number]>,
): SavedState {
  const inFlight = new Set<string>();
  for (const reply of delivering)
    if (reply.interactionId && reply.promptEnd) inFlight.add(reply.interactionId);
  return {
    channels: state.channels.map((channel) => {
      const { commandMenu, agentMenu, sessionMenu, cwdMenu, permissionMenu, modelMenu, ...saved } =
        channel;
      const menuMessageIds = openMenus(channel).flatMap(({ menu }) =>
        menu.messages.map((m) => m.messageId),
      );
      return menuMessageIds.length ? { ...saved, menuMessageIds } : saved;
    }),
    inboundUpdates: state.inboundUpdates,
    nextTaskId: state.nextTaskId,
    tasks: state.tasks,
    cronStates: state.crons
      .filter((cron) => cron.pendingRuns.length)
      .map(({ id, pendingRuns }) => ({ id, pendingRuns })),
    interactions: state.interactions
      .filter((item) => item.status !== "closed" && (item.messages.length || inFlight.has(item.id)))
      .map(({ taskId, messages }) =>
        messages.length
          ? { taskId, messageIds: messages.map((m) => m.messageId) }
          : { taskId, awaitingReceipt: true },
      ),
    outbox: state.outbox.flatMap(({ menuId, interactionId, questionIndex, promptEnd, ...reply }) =>
      menuId || (interactionId && reply.messageId === undefined) ? [] : [reply],
    ),
  };
}
