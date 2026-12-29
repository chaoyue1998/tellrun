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

export function savedState(state: State): SavedState {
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
      .filter((item) => item.status !== "closed" && item.messages.length)
      .map((item) => ({ taskId: item.taskId, messageIds: item.messages.map((m) => m.messageId) })),
    // Open prompts expire on restart. Keep final edits and ordinary deliveries.
    outbox: state.outbox.flatMap(({ menuId, interactionId, questionIndex, promptEnd, ...reply }) =>
      menuId || (interactionId && reply.messageId === undefined) ? [] : [reply],
    ),
  };
}
