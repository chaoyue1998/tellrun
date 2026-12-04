import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentInteraction } from "../core/types.js";

export const fileChangesSchema = z.array(
  z.object({
    path: z.string(),
    kind: z.object({ type: z.enum(["add", "delete", "update"]), move_path: z.string().nullish() }),
    diff: z.string(),
  }),
);

const commandDecisionSchema = z.union([
  z.enum(["accept", "acceptForSession", "decline", "cancel"]),
  z.strictObject({
    acceptWithExecpolicyAmendment: z.strictObject({
      execpolicy_amendment: z.array(z.string()).min(1),
    }),
  }),
]);

export interface CodexApprovalResponse {
  result: Record<string, unknown>;
  approved: boolean;
}

export function parseCodexInteraction(
  method: string,
  value: unknown,
  cwd: string,
  fileChanges: ReadonlyMap<string, z.infer<typeof fileChangesSchema>>,
):
  | {
      request: AgentInteraction;
      approvals: Map<string, CodexApprovalResponse>;
      fileReview?: { itemId: string; changes: string };
    }
  | { error: string; unsupported?: true } {
  const interaction: AgentInteraction = {
    id: randomUUID(),
    kind: "approval",
    text: "",
    expiresAt: null,
    blocking: true,
    choices: [],
    questions: [],
  };
  const approvals = new Map<string, CodexApprovalResponse>();
  let fileReview: { itemId: string; changes: string } | undefined;
  function offer(id: string, label: string, result: Record<string, unknown>, approved: boolean) {
    if (approvals.has(id)) return;
    interaction.choices.push({ id, label });
    approvals.set(id, { result, approved });
  }
  function offerDecision(decision: z.infer<typeof commandDecisionSchema>, index: number) {
    if (typeof decision === "string") {
      const labels = {
        accept: "Allow once",
        acceptForSession: "Allow for session",
        decline: "Decline",
        cancel: "Cancel",
      };
      offer(decision, labels[decision], { decision }, decision.startsWith("accept"));
    } else {
      interaction.text += `\nCommand rule ${index + 1}: ${JSON.stringify(decision.acceptWithExecpolicyAmendment.execpolicy_amendment)}`;
      offer(`rule-${index}`, `Allow & remember rule ${index + 1}`, { decision }, true);
    }
  }
  if (method === "item/commandExecution/requestApproval") {
    const params = z
      .object({
        turnId: z.string(),
        kind: z.enum(["command", "writeStdin"]),
        command: z.string().nullish(),
        cwd: z.string().nullish(),
        reason: z.string().nullish(),
        networkApprovalContext: z.object({ host: z.string(), protocol: z.string() }).nullish(),
        additionalPermissions: z.unknown().optional(),
        proposedExecpolicyAmendment: z.array(z.string()).nullish(),
        availableDecisions: z.array(z.unknown()).nullish(),
      })
      .parse(value);
    interaction.text = `${params.kind === "writeStdin" ? "Terminal input" : "Command"}\nDirectory: ${params.cwd ?? cwd}\n${params.command ?? "Command unavailable."}${params.reason ? `\nReason: ${params.reason}` : ""}${params.networkApprovalContext ? `\nNetwork: ${params.networkApprovalContext.protocol}://${params.networkApprovalContext.host}` : ""}${params.additionalPermissions ? `\nPermissions: ${JSON.stringify(params.additionalPermissions, null, 2)}` : ""}`;
    const decisions =
      params.availableDecisions ??
      (params.networkApprovalContext
        ? ["accept", "acceptForSession", "cancel"]
        : [
            "accept",
            ...(params.additionalPermissions == null && params.proposedExecpolicyAmendment?.length
              ? [
                  {
                    acceptWithExecpolicyAmendment: {
                      execpolicy_amendment: params.proposedExecpolicyAmendment,
                    },
                  },
                ]
              : []),
            "cancel",
          ]);
    for (const [index, value] of decisions.entries()) {
      const parsed = commandDecisionSchema.safeParse(value);
      if (!parsed.success) continue;
      const decision = parsed.data;
      if (
        decision !== "decline" &&
        decision !== "cancel" &&
        !params.command &&
        !params.networkApprovalContext
      )
        continue;
      offerDecision(decision, index);
    }
  } else if (method === "item/fileChange/requestApproval") {
    const params = z
      .object({
        turnId: z.string(),
        itemId: z.string(),
        reason: z.string().nullish(),
        grantRoot: z.string().nullish(),
      })
      .parse(value);
    const changes = fileChanges.get(params.itemId);
    if (changes?.length) fileReview = { itemId: params.itemId, changes: JSON.stringify(changes) };
    interaction.text = `File changes\nDirectory: ${cwd}${params.reason ? `\nReason: ${params.reason}` : ""}${params.grantRoot ? `\nWrite access: ${params.grantRoot}` : ""}\n${changes?.length ? changes.map((change) => `${change.kind.type}: ${change.path}${change.kind.move_path ? ` → ${change.kind.move_path}` : ""}\n${change.diff}`).join("\n\n") : "Details unavailable. Decline or cancel."}`;
    for (const decision of ["accept", "acceptForSession", "decline", "cancel"] as const) {
      if (!changes?.length && decision.startsWith("accept")) continue;
      offerDecision(decision, interaction.choices.length);
    }
  } else if (method === "item/permissions/requestApproval") {
    const params = z
      .object({
        turnId: z.string(),
        cwd: z.string(),
        reason: z.string().nullish(),
        permissions: z.strictObject({
          network: z.strictObject({ enabled: z.boolean().nullable() }).nullish(),
          fileSystem: z
            .strictObject({
              read: z.array(z.string()).nullable(),
              write: z.array(z.string()).nullable(),
              globScanMaxDepth: z.number().int().nonnegative().optional(),
              entries: z.array(z.unknown()).optional(),
            })
            .nullish(),
        }),
      })
      .parse(value);
    const permissions = Object.fromEntries(
      Object.entries(params.permissions).filter(([, value]) => value != null),
    );
    interaction.text = `Permissions\nDirectory: ${params.cwd}${params.reason ? `\nReason: ${params.reason}` : ""}\n${JSON.stringify(permissions, null, 2)}`;
    offer("accept", "Allow this turn", { permissions, scope: "turn" }, true);
    offer("acceptForSession", "Allow for session", { permissions, scope: "session" }, true);
    offer("decline", "Decline", { permissions: {}, scope: "turn" }, false);
  } else if (method === "item/tool/requestUserInput" || method === "item/completed") {
    if (method === "item/completed")
      value = z
        .object({
          turnId: z.string(),
          item: z.object({
            type: z.literal("agentMessage"),
            id: z.string(),
            delivery: z.literal("async"),
            questions: z.array(
              z.object({ title: z.string(), options: z.array(z.string()).nullish() }),
            ),
          }),
        })
        .transform(({ turnId, item }) => ({
          turnId,
          isBlocking: false,
          questions: item.questions.map((question, index) => ({
            id: JSON.stringify(["request_user_input_async", item.id, index]),
            header: "",
            question: question.title,
            isOther: true,
            isSecret: false,
            options: question.options?.map((label) => ({ label, description: "" })) ?? null,
          })),
        }))
        .parse(value);
    const params = z
      .object({
        turnId: z.string(),
        isBlocking: z.boolean(),
        questions: z
          .array(
            z.object({
              id: z.string().min(1),
              header: z.string(),
              question: z.string(),
              isOther: z.boolean(),
              isSecret: z.boolean(),
              options: z
                .array(z.object({ label: z.string().min(1), description: z.string() }))
                .max(20)
                .nullable(),
            }),
          )
          .min(1)
          .max(20),
      })
      .parse(value);
    if (params.questions.some((question) => question.isSecret))
      return { error: "Secret input unsupported. Handle locally before sending a new message." };
    if (new Set(params.questions.map((question) => question.id)).size !== params.questions.length)
      throw new Error("Duplicate question IDs.");
    interaction.kind = "question";
    interaction.blocking = params.isBlocking;
    interaction.choices = [];
    interaction.expiresAt = Date.now() + 10 * 60_000;
    interaction.questions = params.questions.map((question) => ({
      id: question.id,
      header: question.header,
      question: question.question,
      options: question.options ?? [],
      allowText: question.isOther || !question.options?.length,
    }));
  } else {
    return {
      error: "Unsupported request. Handle locally before sending a new message.",
      unsupported: true,
    };
  }
  if (JSON.stringify(interaction).length > 64_000)
    return { error: "Request too large. Handle locally before sending a new message." };
  if (interaction.kind === "approval" && !interaction.choices.length)
    return { error: "No supported approval options. Handle locally before sending a new message." };
  return {
    request: interaction,
    approvals,
    ...(fileReview ? { fileReview } : {}),
  };
}
