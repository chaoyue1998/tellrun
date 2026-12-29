import { z } from "zod";
import type { AgentInteraction, AgentModel, AgentOption, MessageId } from "./types.js";

const id = z.number().int().positive();
const messageId = z.union([id, z.string().min(1)]);
const nonnegativeInteger = z.number().int().nonnegative();

const attachmentsSchema = z.array(
  z.strictObject({
    id: z.uuid(),
    fileId: z.string().min(1),
    sourceMessageId: z.string().min(1).optional(),
    name: z.string(),
    kind: z.enum(["image", "file"]),
    size: nonnegativeInteger.nullable(),
  }),
);

const resultAttachmentSchema = z.strictObject({
  name: z.string().min(1),
  path: z.string().min(1),
  kind: z.enum(["image", "file"]),
});

const agentSelectionSchema = z.strictObject({
  cwd: z.string().min(1),
  sessionId: z.string().nullable(),
  sessionName: z.string().min(1).optional(),
  permissionMode: z.string().min(1).nullable(),
  model: z.string().min(1).nullable(),
  reasoningEffort: z.string().min(1).nullable(),
});

export const stateSchema = z
  .strictObject({
    channels: z.array(
      z.strictObject({
        id,
        platform: z.string(),
        accountId: z.string(),
        chatId: z.string(),
        userId: z.string(),
        pollCursor: z.string().optional(),
        replyContext: z.string().optional(),
        cwd: z.string().min(1),
        agent: z.string().min(1),
        agentStates: z.record(z.string().min(1), agentSelectionSchema),
        sessionId: z.string().nullable(),
        sessionName: z.string().min(1).optional(),
        sessionGeneration: nonnegativeInteger,
        menuMessageIds: z.array(messageId).optional(),
        fileReceipts: z.array(
          z.strictObject({
            taskId: id,
            sessionId: z.string().nullable(),
            runId: z.string().nullable(),
            agent: z.string(),
            outboxId: id,
            name: z.string(),
            status: z.enum(["pending", "sending", "sent", "failed", "unconfirmed"]),
            messageId: messageId.optional(),
            detail: z.string().optional(),
          }),
        ),
        replyRetryAt: nonnegativeInteger,
        permissionMode: z.string().min(1).nullable(),
        model: z.string().min(1).nullable(),
        reasoningEffort: z.string().min(1).nullable(),
      }),
    ),
    inboundUpdates: z.array(
      z.strictObject({
        channelId: id,
        eventId: z.string(),
        expiresAt: nonnegativeInteger.optional(),
      }),
    ),
    nextTaskId: id,
    cronStates: z.array(z.strictObject({ id, pendingRuns: z.array(nonnegativeInteger).min(1) })),
    tasks: z.array(
      z.strictObject({
        id,
        channelId: id,
        cron: z.strictObject({ id, scheduledAt: nonnegativeInteger }).nullable(),
        cwd: z.string(),
        agent: z.string().min(1),
        sessionId: z.string().nullable(),
        sessionName: z.string().min(1).optional(),
        sessionGeneration: nonnegativeInteger,
        runId: z.string().min(1).nullable(),
        previewMessages: z.array(z.strictObject({ segmentId: z.string().min(1), messageId })),
        prompt: z.string(),
        attachments: attachmentsSchema,
        permissionMode: z.string().min(1).nullable(),
        model: z.string().min(1).nullable(),
        reasoningEffort: z.string().min(1).nullable(),
        inputs: z.array(
          z.strictObject({
            text: z.string(),
            attachments: attachmentsSchema,
            status: z.enum(["pending", "preparing", "sending", "accepted", "failed"]),
          }),
        ),
        status: z.enum(["queued", "preparing", "dispatching", "running", "cancelling"]),
      }),
    ),
    interactions: z.array(
      z.strictObject({
        taskId: id,
        messageIds: z.array(messageId).min(1),
      }),
    ),
    outbox: z.array(
      z.strictObject({
        id,
        channelId: id,
        text: z.string(),
        taskId: id.optional(),
        segmentId: z.string().min(1).optional(),
        markdown: z.boolean().optional(),
        resendOnMissingEdit: z.boolean().optional(),
        attachment: resultAttachmentSchema.optional(),
        priority: z.boolean(),
        afterId: id.optional(),
        failureTarget: z.strictObject({ messageId, text: z.string() }).optional(),
        attempts: nonnegativeInteger,
        retryAt: nonnegativeInteger,
        messageId: messageId.optional(),
      }),
    ),
  })
  .refine((state) => {
    const channels = new Set(state.channels.map((row) => row.id));
    const sessionKeys = state.tasks.map((row) =>
      JSON.stringify(
        row.sessionId !== null
          ? ["session", row.agent, row.sessionId]
          : row.cron
            ? ["cron", row.id]
            : ["selection", row.agent, row.channelId, row.cwd, row.sessionGeneration],
      ),
    );
    return (
      [state.channels, state.tasks, state.outbox, state.cronStates].every(
        (rows) => new Set(rows.map((row) => row.id)).size === rows.length,
      ) &&
      new Set(
        state.channels.map((row) => JSON.stringify([row.platform, row.accountId, row.chatId])),
      ).size === state.channels.length &&
      new Set(state.inboundUpdates.map((row) => JSON.stringify([row.channelId, row.eventId])))
        .size === state.inboundUpdates.length &&
      state.inboundUpdates.every((row) => channels.has(row.channelId)) &&
      state.tasks.every((row) => channels.has(row.channelId) && row.id < state.nextTaskId) &&
      state.channels.every((row) =>
        row.fileReceipts.every((file) => file.taskId < state.nextTaskId),
      ) &&
      state.outbox.every(
        (row) =>
          channels.has(row.channelId) &&
          (row.taskId === undefined || row.taskId < state.nextTaskId) &&
          (row.afterId === undefined || row.afterId < row.id),
      ) &&
      state.interactions.every((row) => state.tasks.some((task) => task.id === row.taskId)) &&
      new Set(sessionKeys).size === state.tasks.length
    );
  }, "Invalid state IDs, references, or duplicate active sessions.");

export type SavedState = z.infer<typeof stateSchema>;

export const cronConfigSchema = z
  .strictObject({
    nextCronId: id,
    crons: z.array(
      z.strictObject({
        id,
        channelId: id,
        expression: z.string().min(1),
        timezone: z.string().min(1),
        prompt: z.string().refine((value) => value.trim().length > 0),
        cwd: z.string().min(1),
        agent: z.string().min(1),
        model: z.string().min(1).nullable(),
        reasoningEffort: z.string().min(1).nullable(),
        permissionMode: z.string().min(1).nullable(),
        enabled: z.boolean(),
      }),
    ),
  })
  .refine(
    ({ nextCronId, crons }) =>
      new Set(crons.map((row) => row.id)).size === crons.length &&
      crons.every((row) => row.id < nextCronId),
  );

export type CronConfig = z.infer<typeof cronConfigSchema>;

type Menu = {
  id: string;
  expiresAt: number;
  options: AgentOption[];
  messages: { messageId: MessageId; text: string }[];
};
type ListMenu = Menu & { page: number; loading: boolean };
type ChannelMenus = {
  commandMenu: Menu | null;
  agentMenu: Menu | null;
  sessionMenu: (ListMenu & { cursors: (string | null)[] }) | null;
  cwdMenu: ListMenu | null;
  permissionMenu: Menu | null;
  modelMenu:
    | (Menu &
        (
          | { stage: "loading"; options: [] }
          | { stage: "model"; options: AgentModel[] }
          | { stage: "reasoning"; model: AgentOption }
        ))
    | null;
};

type Interaction = Omit<AgentInteraction, "questions"> & {
  taskId: number;
  questions: (AgentInteraction["questions"][number] & { answer: string | null })[];
  decision: string | null;
  status: "pending" | "ready" | "sending" | "closed";
  resolution: string | null;
  messages: { messageId: MessageId; questionIndex?: number | undefined; text: string }[];
};

// Menus, questions and the calculated schedule exist only while the service is running.
export type State = Pick<SavedState, "inboundUpdates" | "nextTaskId" | "tasks"> & {
  channels: (Omit<SavedState["channels"][number], "menuMessageIds"> & ChannelMenus)[];
  crons: (CronConfig["crons"][number] & { nextRunAt: number | null; pendingRuns: number[] })[];
  nextCronId: number;
  interactions: Interaction[];
  outbox: (SavedState["outbox"][number] & {
    interactionId?: string | undefined;
    questionIndex?: number | undefined;
    promptEnd?: boolean | undefined;
    menuId?: string | undefined;
  })[];
};
