import { z } from "zod";
import { listPageSize } from "./types.js";

export const activeTaskStatuses = new Set<string>([
  "queued",
  "preparing",
  "dispatching",
  "running",
  "cancelling",
]);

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

const optionSchema = z.strictObject({ id: z.string().min(1), label: z.string() });

const menuSchema = z.strictObject({
  id: z.uuid(),
  expiresAt: nonnegativeInteger,
  options: z.array(optionSchema),
  messages: z.array(z.strictObject({ messageId, text: z.string() })),
});

const listMenuSchema = menuSchema.extend({
  page: nonnegativeInteger,
  loading: z.boolean(),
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
        agentMenu: menuSchema.nullable(),
        sessionId: z.string().nullable(),
        sessionName: z.string().min(1).optional(),
        sessionGeneration: nonnegativeInteger,
        sessionMenu: listMenuSchema
          .extend({
            options: z.array(optionSchema).max(listPageSize),
            cursors: z.array(z.string().min(1).nullable()).min(1),
          })
          .refine((menu) => menu.cursors[0] === null && menu.page < menu.cursors.length)
          .nullable(),
        cwdMenu: listMenuSchema
          .refine((menu) => menu.page < Math.max(1, Math.ceil(menu.options.length / listPageSize)))
          .nullable(),
        fileReceipts: z
          .array(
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
          )
          .default([]),
        replyRetryAt: nonnegativeInteger,
        permissionMode: z.string().min(1).nullable(),
        permissionMenu: menuSchema.nullable(),
        model: z.string().min(1).nullable(),
        reasoningEffort: z.string().min(1).nullable(),
        modelMenu: z
          .discriminatedUnion("stage", [
            menuSchema.extend({ stage: z.literal("loading"), options: z.tuple([]) }),
            menuSchema.extend({
              stage: z.literal("model"),
              options: z
                .array(
                  optionSchema.extend({
                    reasoningEfforts: z.array(optionSchema),
                    defaultReasoningEffort: z.string(),
                  }),
                )
                .min(1),
            }),
            menuSchema.extend({
              stage: z.literal("reasoning"),
              model: optionSchema,
              options: z.array(optionSchema).min(1),
            }),
          ])
          .nullable(),
      }),
    ),
    inboundUpdates: z.array(
      z.strictObject({
        channelId: id,
        eventId: z.string(),
        expiresAt: nonnegativeInteger.optional(),
      }),
    ),
    nextCronId: id,
    crons: z.array(
      z.strictObject({
        id,
        channelId: id,
        expression: z.string().min(1),
        timezone: z.string().min(1),
        prompt: z.string().min(1),
        cwd: z.string().min(1),
        agent: z.string().min(1),
        model: z.string().min(1).nullable(),
        reasoningEffort: z.string().min(1).nullable(),
        permissionMode: z.string().min(1).nullable(),
        enabled: z.boolean(),
        nextRunAt: nonnegativeInteger.nullable(),
        pendingAt: nonnegativeInteger.nullable(),
      }),
    ),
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
        status: z.enum([
          "queued",
          "preparing",
          "dispatching",
          "running",
          "cancelling",
          "completed",
          "failed",
          "cancelled",
          "interrupted",
        ]),
        result: z.string().nullable(),
      }),
    ),
    interactions: z.array(
      z.strictObject({
        id: z.uuid(),
        taskId: id,
        kind: z.enum(["approval", "question"]),
        text: z.string(),
        expiresAt: nonnegativeInteger.nullable(),
        blocking: z.boolean(),
        choices: z.array(optionSchema),
        questions: z.array(
          z.strictObject({
            id: z.string(),
            header: z.string(),
            question: z.string(),
            options: z.array(z.strictObject({ label: z.string(), description: z.string() })),
            allowText: z.boolean(),
            answer: z.string().nullable(),
          }),
        ),
        decision: z.string().min(1).nullable(),
        status: z.enum(["pending", "ready", "sending", "closed"]),
        resolution: z.string().nullable(),
        messages: z.array(
          z.strictObject({
            messageId,
            questionIndex: nonnegativeInteger.optional(),
            text: z.string(),
          }),
        ),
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
        interactionId: z.uuid().optional(),
        questionIndex: nonnegativeInteger.optional(),
        promptEnd: z.boolean().optional(),
        messageId: messageId.optional(),
        permissionMenuId: z.uuid().optional(),
        modelMenuId: z.uuid().optional(),
        agentMenuId: z.uuid().optional(),
        sessionMenuId: z.uuid().optional(),
        cwdMenuId: z.uuid().optional(),
      }),
    ),
  })
  .refine((state) => {
    const channels = new Set(state.channels.map((row) => row.id));
    const active = state.tasks.filter((row) => activeTaskStatuses.has(row.status));
    const sessionKeys = active.map((row) =>
      JSON.stringify(
        row.sessionId !== null
          ? ["session", row.agent, row.sessionId]
          : row.cron
            ? ["cron", row.id]
            : ["selection", row.agent, row.channelId, row.cwd, row.sessionGeneration],
      ),
    );
    return (
      [state.channels, state.tasks, state.outbox, state.crons].every(
        (rows) => new Set(rows.map((row) => row.id)).size === rows.length,
      ) &&
      new Set(
        state.channels.map((row) => JSON.stringify([row.platform, row.accountId, row.chatId])),
      ).size === state.channels.length &&
      new Set(state.inboundUpdates.map((row) => JSON.stringify([row.channelId, row.eventId])))
        .size === state.inboundUpdates.length &&
      state.inboundUpdates.every((row) => channels.has(row.channelId)) &&
      state.tasks.every((row) => channels.has(row.channelId)) &&
      state.crons.every(
        (row) =>
          channels.has(row.channelId) &&
          row.id < state.nextCronId &&
          (row.enabled ? row.nextRunAt !== null : row.nextRunAt === null && row.pendingAt === null),
      ) &&
      state.tasks.every((row) => !row.cron || row.cron.id < state.nextCronId) &&
      state.outbox.every(
        (row) => channels.has(row.channelId) && (row.afterId === undefined || row.afterId < row.id),
      ) &&
      new Set(state.interactions.map((row) => row.id)).size === state.interactions.length &&
      state.interactions.every(
        (row) =>
          state.tasks.some((task) => task.id === row.taskId) &&
          new Set(row.questions.map((question) => question.id)).size === row.questions.length,
      ) &&
      state.outbox.every(
        (row) =>
          !row.interactionId || state.interactions.some((item) => item.id === row.interactionId),
      ) &&
      new Set(sessionKeys).size === active.length
    );
  }, "Invalid state IDs, references, or duplicate active sessions.");

export type State = z.infer<typeof stateSchema>;
