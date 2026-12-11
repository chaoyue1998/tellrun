import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { JSONRPCErrorException } from "json-rpc-2.0";
import WebSocket from "ws";
import { z } from "zod";
import { normalizeSessionName } from "../core/session-label.js";
import type {
  Agent,
  AgentAttachment,
  AgentInteraction,
  AgentMessage,
  AgentModel,
  AgentOption,
  AgentResult,
  AgentSessionHistory,
  AgentUsage,
  AgentUsageGroup,
  AgentUsageWindow,
  InteractionAnswer,
} from "../core/types.js";
import { AgentError, listPageSize } from "../core/types.js";
import { createCodexInput } from "./codex-input.js";
import {
  type CodexApprovalResponse,
  fileChangesSchema,
  parseCodexInteraction,
} from "./codex-interaction.js";
import {
  codexOutputSchema,
  exportedFiles,
  exportPrefix,
  parseCodexOutput,
  visibleCodexText,
} from "./codex-output.js";
import { type CodexMessage, createCodexRpc } from "./codex-rpc.js";
import { loadAgentEnv } from "./env.js";

interface TaskRuntime {
  controller: AbortController;
  steer?: (prompt: string, attachments?: AgentAttachment[]) => Promise<void>;
  respond?: (id: string, answer: InteractionAnswer) => Promise<boolean>;
}

const turnSchema = z.object({
  id: z.string().min(1),
  status: z.enum(["inProgress", "completed", "failed", "interrupted"]),
  error: z.object({ message: z.string() }).nullish(),
});

const textItemSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  review: z.string().optional(),
  phase: z.string().nullish(),
});

const textDeltaMethods = new Set(["item/agentMessage/delta", "item/plan/delta"]);

function readItemText(item: z.infer<typeof textItemSchema>) {
  if (item.type === "agentMessage" || item.type === "plan") return item.text;
  if (item.type === "exitedReviewMode") return item.review;
  return undefined;
}

const sessionSchema = z
  .object({
    id: z.string().min(1),
    cwd: z.string(),
    name: z.string().nullish(),
    preview: z.string(),
    status: z.object({ type: z.string() }),
  })
  .transform((thread) => {
    const name = thread.name?.trim();
    const label = name && name !== "New session" ? name : thread.preview.trim() || name;
    return {
      id: thread.id,
      cwd: thread.cwd,
      label: normalizeSessionName(label) ?? "Untitled session",
      status: thread.status.type,
    };
  });

const modelCatalogPageSchema = z.object({
  data: z.array(
    z.object({
      model: z.string().min(1),
      displayName: z.string(),
      hidden: z.boolean(),
      isDefault: z.boolean(),
      supportedReasoningEfforts: z.array(
        z.object({
          reasoningEffort: z.string().min(1),
          description: z.string(),
        }),
      ),
      defaultReasoningEffort: z.string().min(1),
    }),
  ),
  nextCursor: z.string().nullable(),
});

const modelConfigResponseSchema = z.object({
  config: z.object({
    model: z.string().min(1).nullish(),
    model_reasoning_effort: z.string().min(1).nullish(),
  }),
});

type ModelCatalog = {
  models: AgentModel[];
  allModels: AgentModel[];
  defaultModel: string | undefined;
};

type PendingModelQuery<T> = { promise: Promise<T>; controller: AbortController };

const rateLimitWindowSchema = z.object({
  usedPercent: z.number(),
  windowDurationMins: z.number().nullable(),
  resetsAt: z.number().nullable(),
});

const rateLimitSnapshotSchema = z.object({
  limitId: z.string().nullable(),
  limitName: z.string().nullable(),
  primary: rateLimitWindowSchema.nullable(),
  secondary: rateLimitWindowSchema.nullable(),
  credits: z
    .object({
      hasCredits: z.boolean(),
      unlimited: z.boolean(),
      balance: z.string().nullable(),
    })
    .nullable(),
  planType: z.string().nullable(),
  rateLimitReachedType: z.string().nullable().optional(),
});

const accountRateLimitsSchema = z.object({
  ordinaryUsageAllowed: z.boolean().nullable().optional(),
  rateLimits: rateLimitSnapshotSchema,
  rateLimitsByLimitId: z
    .record(z.string(), rateLimitSnapshotSchema.optional())
    .nullable()
    .optional(),
  rateLimitResetCredits: z
    .object({
      availableCount: z.number(),
    })
    .nullable()
    .optional(),
});

const accountTokenUsageSchema = z.object({
  summary: z.object({
    lifetimeTokens: z.number().nullable(),
    peakDailyTokens: z.number().nullable(),
    currentStreakDays: z.number().nullable(),
  }),
  dailyUsageBuckets: z
    .array(z.object({ startDate: z.string(), tokens: z.number() }))
    .nullable()
    .optional(),
});

function formatWindowLabel(minutes: number | null, fallback: string) {
  if (!minutes || minutes <= 0) return fallback;
  if (minutes === 300) return "5-hour limit";
  if (minutes === 1440) return "Daily limit";
  if (minutes === 10080) return "Weekly limit";
  if (minutes % 1440 === 0) return `${minutes / 1440}-day limit`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour limit`;
  return `${minutes}-minute limit`;
}

function formatCompactTokens(tokens: number) {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

function toUsageWindow(
  window: z.infer<typeof rateLimitWindowSchema>,
  fallback: string,
): AgentUsageWindow {
  const usedPercent = Math.max(0, Math.min(100, Math.round(window.usedPercent)));
  return {
    label: formatWindowLabel(window.windowDurationMins, fallback),
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt: window.resetsAt && window.resetsAt > 0 ? window.resetsAt * 1_000 : null,
  };
}

function formatFileChanges(changes: z.infer<typeof fileChangesSchema>) {
  return changes
    .map((change) => {
      const fence = "`".repeat(
        (change.diff.match(/`+/g) ?? []).reduce(
          (length, marker) => Math.max(length, marker.length + 1),
          3,
        ),
      );
      return `${fence}diff\n${change.kind.type}: ${change.path}${change.kind.move_path ? ` → ${change.kind.move_path}` : ""}\n${change.diff}${change.diff.endsWith("\n") ? "" : "\n"}${fence}`;
    })
    .join("\n\n");
}

const permissionModes = [
  {
    id: "default",
    label: "Ask for approval",
    config: { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user" },
  },
  {
    id: "auto-review",
    label: "Approve for me",
    config: {
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
    },
  },
  {
    id: "full-access",
    label: "Full Access",
    config: { sandbox: "danger-full-access", approvalPolicy: "never", approvalsReviewer: "user" },
  },
  {
    id: "read-only",
    label: "Read Only",
    config: { sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" },
  },
] as const;

type CodexPermissionMode = (typeof permissionModes)[number];

const configRequirementsSchema = z.object({
  requirements: z
    .object({
      allowedApprovalPolicies: z.array(z.unknown()).nullish(),
      allowedSandboxModes: z.array(z.string()).nullish(),
      autoReview: z
        .object({
          requiredOnModels: z.array(z.string()).nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

const workspaceWriteConfigSchema = z.object({
  config: z.object({
    sandbox_workspace_write: z
      .object({
        writable_roots: z.array(z.string()).optional(),
        network_access: z.boolean().optional(),
        exclude_tmpdir_env_var: z.boolean().optional(),
        exclude_slash_tmp: z.boolean().optional(),
      })
      .nullish(),
  }),
});

function matchesPermissionMode(
  response: {
    approvalPolicy: unknown;
    approvalsReviewer: string;
    sandbox: { type: string };
  },
  mode: CodexPermissionMode,
) {
  return (
    response.approvalPolicy === mode.config.approvalPolicy &&
    response.approvalsReviewer === mode.config.approvalsReviewer &&
    response.sandbox.type.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`) ===
      mode.config.sandbox
  );
}

function buildTurnSandboxPolicy(
  sandbox: CodexPermissionMode["config"]["sandbox"],
  cwd: string,
  workspaceWrite?: z.infer<typeof workspaceWriteConfigSchema>["config"]["sandbox_workspace_write"],
) {
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" as const };
  if (sandbox === "read-only") return { type: "readOnly" as const };
  return {
    type: "workspaceWrite" as const,
    ...(workspaceWrite?.writable_roots
      ? { writableRoots: workspaceWrite.writable_roots.map((root) => resolve(cwd, root)) }
      : {}),
    ...(workspaceWrite?.network_access !== undefined
      ? { networkAccess: workspaceWrite.network_access }
      : {}),
    ...(workspaceWrite?.exclude_tmpdir_env_var !== undefined
      ? { excludeTmpdirEnvVar: workspaceWrite.exclude_tmpdir_env_var }
      : {}),
    ...(workspaceWrite?.exclude_slash_tmp !== undefined
      ? { excludeSlashTmp: workspaceWrite.exclude_slash_tmp }
      : {}),
  };
}

export async function createCodexAgent(command = "codex"): Promise<Agent> {
  const { env, unavailableReason } = await loadAgentEnv("Codex");
  const { stdout } = unavailableReason
    ? { stdout: "" }
    : await promisify(execFile)(command, ["--version"], {
        timeout: 5_000,
        maxBuffer: 4_096,
        env,
      });
  if (!unavailableReason && !/^codex-cli \S+$/.test(stdout.trim()))
    throw new Error("Unrecognized Codex CLI version.");
  const tasks = new Map<number, TaskRuntime>();
  const pendingModelCatalogs = new Map<string, PendingModelQuery<ModelCatalog>>();
  const pendingModelConfigs = new Map<
    string,
    PendingModelQuery<z.infer<typeof modelConfigResponseSchema>["config"]>
  >();

  function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  async function connectServer(cwd: string, signal: AbortSignal): Promise<WebSocket> {
    signal.throwIfAborted();
    if (unavailableReason) throw new Error(unavailableReason);
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const socket = await new Promise<WebSocket | undefined>((resolve) => {
        const connection = new WebSocket("ws://localhost", {
          createConnection: () =>
            connect(
              join(
                env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex"),
                "app-server-control",
                "app-server-control.sock",
              ),
            ),
          handshakeTimeout: 5_000,
          maxPayload: 8_000_000,
        });
        const abort = () => connection.terminate();
        signal.addEventListener("abort", abort, { once: true });
        connection.once("open", () => {
          signal.removeEventListener("abort", abort);
          resolve(connection);
        });
        connection.once("error", () => {
          signal.removeEventListener("abort", abort);
          connection.terminate();
          resolve(undefined);
        });
      });
      if (socket) {
        if (signal.aborted) {
          socket.terminate();
          signal.throwIfAborted();
        }
        return socket;
      }
      signal.throwIfAborted();
      if (attempt === 0) {
        await promisify(execFile)(command, ["app-server", "daemon", "bootstrap"], {
          cwd,
          env,
          timeout: 30_000,
          maxBuffer: 1_048_576,
          signal,
        });
      }
    }
    throw new Error("Codex daemon unavailable.");
  }

  async function withSessionConnection<T>(
    cwd: string,
    signal: AbortSignal,
    action: (rpc: ReturnType<typeof createCodexRpc>, signal: AbortSignal) => Promise<T>,
    timeoutMs = 45_000,
  ): Promise<T> {
    signal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const rpc = createCodexRpc(await connectServer(cwd, signal));
    const abort = () => rpc.close("Codex session request cancelled.");
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      await rpc.initialize();
      return await action(rpc, signal);
    } finally {
      signal.removeEventListener("abort", abort);
      rpc.close();
    }
  }

  async function queryModel<T>(
    pending: Map<string, PendingModelQuery<T>>,
    cwd: string,
    signal: AbortSignal,
    action: (rpc: ReturnType<typeof createCodexRpc>, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    let entry = pending.get(cwd);
    if (!entry) {
      const controller = new AbortController();
      const promise = withSessionConnection(cwd, controller.signal, action, 15_000)
        .catch(() => {
          throw new Error(
            "Codex model query failed. Check the local configuration and connection.",
          );
        })
        .finally(() => {
          if (pending.get(cwd)?.promise === promise) pending.delete(cwd);
        });
      void promise.catch(() => {});
      entry = { promise, controller };
      pending.set(cwd, entry);
    }
    return raceWithSignal(entry.promise, signal);
  }

  function readModelCatalog(cwd: string, signal: AbortSignal) {
    return queryModel(pendingModelCatalogs, cwd, signal, async (rpc, requestSignal) => {
      const models: AgentModel[] = [];
      const allModels: AgentModel[] = [];
      let defaultModel: string | undefined;
      let cursor: string | null = null;
      do {
        requestSignal.throwIfAborted();
        const page = modelCatalogPageSchema.parse(
          await rpc.request("model/list", { limit: 100, includeHidden: true, cursor }),
        );
        for (const model of page.data) {
          if (model.isDefault) defaultModel = model.model;
          if (!allModels.some((option) => option.id === model.model)) {
            const option: AgentModel = {
              id: model.model,
              label: model.displayName || model.model,
              reasoningEfforts: model.supportedReasoningEfforts.map((effort) => ({
                id: effort.reasoningEffort,
                label: effort.description,
              })),
              defaultReasoningEffort: model.defaultReasoningEffort,
            };
            allModels.push(option);
            if (!model.hidden) models.push(option);
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
      return { models, allModels, defaultModel };
    });
  }

  return {
    name: "Codex",
    version: unavailableReason ? "Unavailable" : stdout.trim().replace(/^codex-cli /, ""),
    ...(unavailableReason ? { unavailableReason } : {}),
    permissionModes: permissionModes.map(({ id, label }) => ({ id, label })),
    async listSessions(cwd, signal, cursor = null) {
      return withSessionConnection(cwd, signal, async (rpc) => {
        const sessions: AgentOption[] = [];
        do {
          const page = z
            .object({ data: z.array(sessionSchema), nextCursor: z.string().nullable() })
            .parse(
              await rpc.request("thread/list", {
                cwd,
                cursor,
                limit: listPageSize - sessions.length,
                sortKey: "updated_at",
                modelProviders: [],
                sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
                archived: false,
              }),
            );
          for (const session of page.data) {
            if (session.cwd === cwd && !sessions.some((item) => item.id === session.id))
              sessions.push({ id: session.id, label: session.label });
          }
          cursor = page.nextCursor;
        } while (cursor && sessions.length < listPageSize);
        return { sessions, nextCursor: cursor };
      }).catch(() => {
        throw new Error(unavailableReason ?? "Codex session list unavailable. Try /list again.");
      });
    },
    async listDirectories(cwd, signal) {
      return withSessionConnection(cwd, signal, async (rpc) => {
        const directories = new Set<string>();
        let cursor: string | null = null;
        do {
          const page = z
            .object({
              data: z.array(z.object({ cwd: z.string() })),
              nextCursor: z.string().nullable(),
            })
            .parse(
              await rpc.request("thread/list", {
                cursor,
                limit: 100,
                sortKey: "updated_at",
                modelProviders: [],
                sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
                archived: false,
              }),
            );
          for (const session of page.data)
            if (isAbsolute(session.cwd)) directories.add(session.cwd);
          cursor = page.nextCursor;
        } while (cursor);
        return [...directories];
      }).catch(() => {
        throw new Error(unavailableReason ?? "Codex directory list unavailable. Try /cwd again.");
      });
    },
    async createSession(input, signal) {
      signal.throwIfAborted();
      const name = normalizeSessionName(input.name);
      if (!name) {
        if (unavailableReason) throw new AgentError(unavailableReason);
        return null;
      }
      return withSessionConnection(input.cwd, signal, async (rpc) => {
        const permissionMode = permissionModes.find(
          (mode) => mode.id === (input.permissionMode ?? "default"),
        );
        if (!permissionMode) throw new Error("Unknown permission mode.");
        const { thread } = z.object({ thread: sessionSchema }).parse(
          await rpc.request("thread/start", {
            cwd: input.cwd,
            ...permissionMode.config,
            ...(input.model ? { model: input.model } : {}),
            ephemeral: false,
          }),
        );
        if (thread.cwd !== input.cwd || thread.status !== "idle")
          throw new Error("Unexpected new session.");
        await rpc.request("thread/name/set", {
          threadId: thread.id,
          name,
        });
        return { id: thread.id, label: name };
      }).catch(() => {
        throw new AgentError(
          unavailableReason ??
            "Codex session creation unconfirmed. Current session unchanged. Check /list before retrying /new.",
        );
      });
    },
    async readSession(cwd, sessionId, signal) {
      const { thread } = await withSessionConnection(cwd, signal, async (rpc) =>
        z
          .object({ thread: sessionSchema })
          .parse(await rpc.request("thread/read", { threadId: sessionId })),
      ).catch(() => {
        throw new AgentError(
          unavailableReason ?? "Codex session unavailable. Open /list and choose a session again.",
        );
      });
      if (thread.id !== sessionId || thread.cwd !== cwd)
        throw new AgentError(
          "Codex session is not in the current directory. Choose one from /list.",
        );
      if (!["idle", "notLoaded", "active"].includes(thread.status))
        throw new AgentError("Codex session unavailable. Choose another session from /list.");
      return { id: thread.id, label: thread.label };
    },
    async readLastResult(cwd, sessionId, signal, count) {
      return withSessionConnection<AgentSessionHistory>(cwd, signal, async (rpc) => {
        const { thread } = z
          .object({ thread: sessionSchema })
          .parse(await rpc.request("thread/read", { threadId: sessionId }));
        if (thread.id !== sessionId || thread.cwd !== cwd)
          throw new Error("Session does not match the current selection.");
        const session = { id: thread.id, label: thread.label };
        const results: AgentSessionHistory["results"] = [];
        let running = thread.status === "active";
        let cursor: string | null = null;
        do {
          signal.throwIfAborted();
          const page = z
            .object({
              data: z.array(turnSchema.extend({ items: z.array(z.unknown()) })),
              nextCursor: z.string().nullable(),
            })
            .parse(
              await rpc.request("thread/turns/list", {
                threadId: sessionId,
                limit: Math.min(count - results.length, 100),
                sortDirection: "desc",
                itemsView: "full",
                ...(cursor ? { cursor } : {}),
              }),
            );
          for (const turn of page.data) {
            if (turn.status === "inProgress") {
              running = true;
              continue;
            }
            let prompt: string | undefined;
            let fileOnly = false;
            const output: string[] = [];
            for (const value of turn.items) {
              const item = textItemSchema
                .extend({
                  status: z.string().optional(),
                  changes: fileChangesSchema.optional(),
                  content: z.unknown().optional(),
                })
                .parse(value);
              const text = readItemText(item);
              if (item.type === "userMessage") {
                const content = z
                  .array(z.object({ type: z.string(), text: z.string().optional() }))
                  .parse(item.content);
                prompt = [
                  prompt,
                  content
                    .filter((part) => part.type === "text")
                    .map((part) => part.text ?? "")
                    .join("\n") || (content.length ? "(Attachment input)" : ""),
                ]
                  .filter(Boolean)
                  .join("\n\n");
              } else if (text) {
                const answer =
                  item.type === "agentMessage" && item.phase !== "commentary"
                    ? parseCodexOutput(text)
                    : undefined;
                if (answer?.deliverFiles.length) fileOnly = true;
                output.push(answer?.reply ?? text);
              } else if (item.type === "fileChange")
                output.push(
                  `File changes${item.status ? ` (${item.status})` : ""}${item.changes?.length ? `\n\n${formatFileChanges(item.changes)}` : ""}`,
                );
              else if (item.type === "imageGeneration" && item.status === "completed")
                output.push("图片已生成。");
            }
            const status = turn.status === "interrupted" ? "cancelled" : turn.status;
            const notice =
              status === "failed"
                ? "Codex 执行失败。请检查本机会话中的错误详情。"
                : status === "cancelled"
                  ? "Codex 会话已中断，已有文件改动未回滚。"
                  : "";
            results.push({
              id: turn.id,
              status,
              prompt: prompt ?? "",
              text:
                [notice, ...output].filter(Boolean).join("\n\n") ||
                (fileOnly ? "" : "Codex finished with no text output."),
            });
            if (results.length >= count) return { session, running, results };
          }
          cursor = page.nextCursor;
        } while (cursor);
        return { session, running, results };
      }).catch(() => {
        throw new Error(
          unavailableReason ??
            "Codex session history unavailable. Try /last again or choose a session from /list.",
        );
      });
    },
    async listModels(cwd, signal) {
      return (await readModelCatalog(cwd, signal)).models;
    },
    async describeModel(cwd, selection, signal) {
      const [{ allModels, defaultModel }, config] = await Promise.all([
        readModelCatalog(cwd, signal),
        queryModel(pendingModelConfigs, cwd, signal, async (rpc) => {
          return modelConfigResponseSchema.parse(
            await rpc.request("config/read", { cwd, includeLayers: false }),
          ).config;
        }),
      ]);
      const id = selection.model ?? config.model ?? defaultModel;
      const model = allModels.find((option) => option.id === id);
      const reasoningEffort =
        selection.reasoningEffort ?? config.model_reasoning_effort ?? model?.defaultReasoningEffort;
      if (!id || !reasoningEffort) throw new Error("Codex model settings unavailable.");
      return { id, label: model?.label ?? id, reasoningEffort };
    },
    async readUsage(cwd, signal): Promise<AgentUsage> {
      return withSessionConnection(cwd, signal, async (rpc) => {
        const [rateResult, tokenResult] = await Promise.allSettled([
          rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true }),
          rpc.request("account/usage/read", {}),
        ]);
        const parsedRateLimits =
          rateResult.status === "fulfilled"
            ? accountRateLimitsSchema.safeParse(rateResult.value)
            : undefined;
        const rateLimits = parsedRateLimits?.success ? parsedRateLimits.data : undefined;
        const parsedTokenUsage =
          tokenResult.status === "fulfilled"
            ? accountTokenUsageSchema.safeParse(tokenResult.value)
            : undefined;
        const tokenUsage = parsedTokenUsage?.success ? parsedTokenUsage.data : undefined;
        if (!rateLimits && !tokenUsage) throw new Error("No usage data available.");

        const groups: AgentUsageGroup[] = [];
        const details: string[] = [];
        let plan: string | undefined;
        let status: string | undefined;

        if (rateLimits) {
          const byLimitId = rateLimits.rateLimitsByLimitId
            ? Object.values(rateLimits.rateLimitsByLimitId).filter(
                (item): item is z.infer<typeof rateLimitSnapshotSchema> => item !== undefined,
              )
            : [];
          const snapshots = byLimitId.length ? byLimitId : [rateLimits.rateLimits];
          const primarySnapshot = snapshots[0] ?? rateLimits.rateLimits;
          if (primarySnapshot.planType) {
            plan =
              primarySnapshot.planType.charAt(0).toUpperCase() + primarySnapshot.planType.slice(1);
          }
          if (rateLimits.ordinaryUsageAllowed === false) {
            status = "Limit reached";
          } else if (rateLimits.ordinaryUsageAllowed === true) {
            status = "Available";
          }

          for (const snapshot of snapshots) {
            const windows: AgentUsageWindow[] = [];
            if (snapshot.primary) windows.push(toUsageWindow(snapshot.primary, "Primary limit"));
            if (snapshot.secondary)
              windows.push(toUsageWindow(snapshot.secondary, "Secondary limit"));
            if (!windows.length) continue;
            groups.push({
              name:
                snapshot.limitName?.trim() ||
                (snapshot.limitId === "codex" || !snapshot.limitId ? "Codex" : snapshot.limitId),
              windows,
            });
          }

          const credits = primarySnapshot.credits;
          if (credits?.unlimited) {
            details.push("Credits: Unlimited");
          } else if (credits?.hasCredits && credits.balance !== null) {
            const numeric = Number(credits.balance);
            const formatted = Number.isFinite(numeric)
              ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(numeric)
              : credits.balance;
            details.push(`Credits: ${formatted}`);
          }
          if (
            rateLimits.rateLimitResetCredits &&
            rateLimits.rateLimitResetCredits.availableCount > 0
          ) {
            details.push(
              `Reset credits: ${rateLimits.rateLimitResetCredits.availableCount} available`,
            );
          }
        }

        if (tokenUsage) {
          const parts: string[] = [];
          const now = Date.now();
          const localTodayKey = new Intl.DateTimeFormat("en-CA").format(now);
          const utcTodayKey = new Date(now).toISOString().slice(0, 10);
          const todayBucket =
            tokenUsage.dailyUsageBuckets?.find((bucket) => bucket.startDate === localTodayKey) ??
            tokenUsage.dailyUsageBuckets?.find((bucket) => bucket.startDate === utcTodayKey);
          if (todayBucket) parts.push(`Today: ${formatCompactTokens(todayBucket.tokens)} tokens`);
          if (tokenUsage.summary.lifetimeTokens !== null) {
            parts.push(
              `Lifetime: ${formatCompactTokens(tokenUsage.summary.lifetimeTokens)} tokens`,
            );
          }
          if (parts.length) details.push(parts.join(" · "));
          if (tokenUsage.summary.currentStreakDays && tokenUsage.summary.currentStreakDays > 0) {
            details.push(`Streak: ${tokenUsage.summary.currentStreakDays} days`);
          }
        }

        return {
          ...(plan ? { plan } : {}),
          ...(status ? { status } : {}),
          groups,
          ...(details.length ? { details } : {}),
        };
      }).catch(() => {
        throw new AgentError(
          unavailableReason ?? "Codex usage unavailable. Check login and connection, then retry.",
        );
      });
    },
    async run(input) {
      if (tasks.has(input.taskId)) throw new Error("Codex task is already running.");
      const controller = new AbortController();
      const runtime: TaskRuntime = { controller };
      tasks.set(input.taskId, runtime);
      let socket: WebSocket | undefined;
      try {
        socket = await connectServer(input.cwd, controller.signal);
      } catch {
        tasks.delete(input.taskId);
        if (controller.signal.aborted)
          return controller.signal.reason === "disconnect"
            ? undefined
            : input.runId
              ? {
                  status: "interrupted",
                  text: "Codex stop unconfirmed. Could not reconnect to the task.",
                }
              : { status: "cancelled", text: "Stopped before connecting." };
        return {
          status: input.runId ? "interrupted" : "failed",
          text:
            unavailableReason ??
            "Codex daemon unavailable. Run codex app-server daemon bootstrap on the host, then retry. Existing work was not stopped or resubmitted.",
        };
      }
      const completed = Promise.withResolvers<AgentResult | undefined>();
      const messages = new Map<string, string | null>();
      let declaredOutput: ReturnType<typeof parseCodexOutput>;
      const structuredMessages = new Set<string>();
      const generatedImages = new Map<string, AgentAttachment>();
      const interactions = new Map<
        string,
        {
          requestId: string | number | null;
          request: AgentInteraction;
          timer: ReturnType<typeof setTimeout> | undefined;
          approvals: Map<string, CodexApprovalResponse>;
          fileReview?: { itemId: string; changes: string };
        }
      >();
      const seenRequests = new Set<string | number>();
      const seenQuestions = new Set<string>();
      const fileChanges = new Map<string, z.infer<typeof fileChangesSchema>>();
      const formattedChanges = new WeakMap<z.infer<typeof fileChangesSchema>, string>();
      let previewTimer: ReturnType<typeof setTimeout> | undefined;
      let nextPreviewAt = 0;
      const earlyMessages: CodexMessage[] = [];
      let earlyMessageSize = 0;
      let sessionId = input.sessionId ?? undefined;
      let runId: string | undefined;
      let dispatched = Boolean(input.runId);
      let settled = false;
      let cancelledByApproval = false;
      let interruptTimer: ReturnType<typeof setTimeout> | undefined;
      let retryNotified = false;
      let errorTimer: ReturnType<typeof setTimeout> | undefined;

      function finish(result?: AgentResult) {
        if (settled) return;
        settled = true;
        clearTimeout(previewTimer);
        for (const interaction of interactions.values()) clearTimeout(interaction.timer);
        interactions.clear();
        if (!result) {
          completed.resolve(undefined);
          return;
        }
        let output = formatOutput();
        let attachments = [...generatedImages.values()];
        if (result.status === "completed" && declaredOutput?.deliverFiles.length && sessionId) {
          try {
            attachments = exportedFiles(
              declaredOutput.deliverFiles,
              exportPrefix(sessionId, input.taskId),
            );
            if (!declaredOutput.reply.trim()) output = [];
          } catch {
            attachments = [];
            result = { status: "failed", text: "附件发送失败：Codex 提供了无效的文件名。" };
          }
        }
        const notice = [
          result.text,
          result.status === "interrupted"
            ? "建议先用 /status 和 /last 查看状态及输出，并在本机确认任务是否已经停止。确认后直接发送新消息说明如何继续；原任务不会自动重跑。"
            : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        completed.resolve({
          ...result,
          ...(attachments.length ? { attachments } : {}),
          text:
            [notice, ...output.map((message) => message.text)].filter(Boolean).join("\n\n") ||
            (attachments.length ? "" : "Codex finished with no text output."),
          messages: output.map((message, index) =>
            notice && index === output.length - 1
              ? { ...message, text: `${notice}\n\n${message.text}` }
              : message,
          ),
        });
      }

      function formatOutput() {
        return [...messages]
          .reduce<AgentMessage[]>((output, [id, text]) => {
            if (text === null) {
              if (!output.length || output.at(-1)?.text.trim()) output.push({ id, text: "" });
              return output;
            }
            const changes = fileChanges.get(id);
            if (changes && !formattedChanges.has(changes))
              formattedChanges.set(changes, formatFileChanges(changes));
            if (!output.length) output.push({ id, text: "" });
            const message = output.at(-1);
            if (message)
              message.text = [
                message.text,
                structuredMessages.has(id) && text ? visibleCodexText(text) : text,
                changes ? formattedChanges.get(changes) : undefined,
              ]
                .filter(Boolean)
                .join("\n\n");
            return output;
          }, [])
          .filter((message) => message.text.trim());
      }

      function publishPreview() {
        if (settled || controller.signal.aborted || previewTimer) return;
        if (Date.now() < nextPreviewAt) {
          previewTimer = setTimeout(() => {
            previewTimer = undefined;
            try {
              publishPreview();
            } catch {
              fail("Cannot update Codex preview. Task status unknown.");
            }
          }, nextPreviewAt - Date.now());
          return;
        }
        const output = formatOutput();
        if (!nextPreviewAt && !output.length) return;
        nextPreviewAt = Date.now() + 1_000;
        input.onText(output);
      }

      function fail(text: string) {
        if (settled) return;
        finish({ status: "interrupted", text });
        rpc.close(text);
        controller.abort();
      }

      async function request(method: string, params?: unknown): Promise<unknown> {
        if (controller.signal.aborted && method !== "turn/interrupt")
          throw new Error("Task stopped.");
        try {
          return await (method === "initialize" ? rpc.initialize() : rpc.request(method, params));
        } catch (error) {
          if (error instanceof JSONRPCErrorException && error.data === "codex")
            throw new AgentError(
              method === "thread/resume" &&
                error.code === -32600 &&
                error.message.includes("already has an active writer")
                ? "Codex session locked by another process. Task not started; check local Codex connections."
                : method === "turn/steer"
                  ? `Codex rejected input (${error.code}). The turn may have ended; resend to continue.`
                  : `Codex ${method} rejected (${error.code}). Check config and sign-in.`,
            );
          if (method === "turn/steer")
            throw new AgentError(
              "Codex input delivery unconfirmed. Not retried; check the session before resending.",
            );
          throw error;
        }
      }

      function recordRun(id: string) {
        if (runId && runId !== id) return false;
        if (!runId) {
          runId = id;
          input.onStarted(id);
        }
        return true;
      }

      controller.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(previewTimer);
          for (const interaction of interactions.values()) clearTimeout(interaction.timer);
          interactions.clear();
          if (settled) return;
          if (controller.signal.reason === "disconnect") {
            finish();
            rpc.close("Tellrun disconnected. Task continues in Codex.");
            return;
          }
          interruptTimer = setTimeout(
            () =>
              fail(
                "Interruption unconfirmed; Codex disconnected. Check the project before sending a new message.",
              ),
            5_000,
          );
          if (sessionId && runId) {
            void request("turn/interrupt", { threadId: sessionId, turnId: runId }).catch(() =>
              rpc.close(),
            );
          } else rpc.close();
        },
        { once: true },
      );
      function onClose() {
        if (controller.signal.aborted && !dispatched)
          finish({ status: "cancelled", text: "Stopped before starting." });
        if (!settled)
          fail("Codex disconnected. Task may still be running; check the local session.");
        else rpc.close();
      }

      function openInteraction(message: CodexMessage) {
        const parsed = parseCodexInteraction(
          message.method ?? "",
          message.params,
          input.cwd,
          fileChanges,
        );
        if ("error" in parsed) {
          if (parsed.unsupported && message.id !== undefined)
            rpc.write({
              id: message.id,
              error: { code: -32601, message: "Unsupported interactive request" },
            });
          fail(parsed.error);
          return;
        }
        for (const interaction of message.id === undefined
          ? parsed.request.questions.map((question) => ({
              ...parsed.request,
              id: randomUUID(),
              questions: [question],
            }))
          : [parsed.request]) {
          if (message.id === undefined) {
            if (interaction.questions.some((question) => seenQuestions.has(question.id))) continue;
            for (const question of interaction.questions) seenQuestions.add(question.id);
          }
          interactions.set(interaction.id, {
            ...parsed,
            request: interaction,
            requestId: message.id ?? null,
            timer:
              interaction.expiresAt === null
                ? undefined
                : setTimeout(
                    () => {
                      const pending = interactions.get(interaction.id);
                      if (!pending) return;
                      if (interaction.blocking) {
                        fail("Request timed out. Check /last before sending a new message.");
                      } else {
                        interactions.delete(interaction.id);
                        try {
                          input.onInteractionClosed(
                            interaction.id,
                            "Question expired. Task continues.",
                          );
                          if (pending.requestId !== null)
                            rpc.write({ id: pending.requestId, result: { answers: {} } });
                        } catch {
                          fail("Cannot save expired question state. Task interrupted.");
                        }
                      }
                    },
                    Math.max(0, interaction.expiresAt - Date.now()),
                  ),
          });
          input.onInteraction(interaction);
        }
      }

      function onMessage(message: CodexMessage) {
        if (settled) return;
        try {
          if (message.method && !runId) {
            if (dispatched) {
              earlyMessages.push(message);
              earlyMessageSize += JSON.stringify(message).length;
              if (earlyMessageSize > 8_000_000)
                return fail("Codex event limit exceeded. Task interrupted.");
            }
            return;
          }
          if (message.id !== undefined && message.method) {
            const context = z
              .object({ threadId: z.string(), turnId: z.string().optional() })
              .safeParse(message.params);
            if (
              !context.success ||
              context.data.threadId !== sessionId ||
              (context.data.turnId !== undefined && context.data.turnId !== runId)
            )
              return;
            if (controller.signal.aborted || seenRequests.has(message.id)) return;
            seenRequests.add(message.id);
            openInteraction(message);
          } else if (message.method === "error") {
            const event = z
              .object({ threadId: z.string(), turnId: z.string(), willRetry: z.boolean() })
              .parse(message.params);
            if (event.threadId !== sessionId || event.turnId !== runId) return;
            if (event.willRetry) {
              clearTimeout(errorTimer);
              errorTimer = undefined;
              if (!retryNotified) {
                retryNotified = true;
                input.onNotice(
                  "Codex 执行遇到异常，正在自动重试。建议暂时等待，无需重复提交任务；可用 /status 查看状态，持续无进展时可用 /interrupt 中断。",
                );
              }
            } else if (!errorTimer) {
              input.onNotice(
                "Codex 执行遇到异常，正在确认任务是否结束。建议暂勿重复提交任务；可用 /status 查看状态，并检查本机 Codex 的登录、模型权限和网络。",
              );
              errorTimer = setTimeout(
                () => fail("Codex 报告错误后未确认任务终态，后台任务可能仍在运行。"),
                5_000,
              );
            }
          } else if (message.method === "serverRequest/resolved") {
            const event = z
              .object({ threadId: z.string(), requestId: z.union([z.string(), z.number()]) })
              .parse(message.params);
            if (event.threadId !== sessionId) return;
            seenRequests.add(event.requestId);
            for (const [id, interaction] of interactions) {
              if (interaction.requestId !== event.requestId) continue;
              clearTimeout(interaction.timer);
              interactions.delete(id);
              input.onInteractionClosed(id, "Request closed.");
            }
          } else if (message.method === "item/fileChange/patchUpdated") {
            const event = z
              .object({
                threadId: z.string(),
                turnId: z.string(),
                itemId: z.string(),
                changes: fileChangesSchema,
              })
              .parse(message.params);
            if (event.threadId === sessionId && event.turnId === runId) {
              fileChanges.set(event.itemId, event.changes);
              if (!messages.has(event.itemId)) messages.set(event.itemId, "File changes");
              publishPreview();
            }
          } else if (textDeltaMethods.has(message.method ?? "")) {
            const event = z
              .object({
                threadId: z.string(),
                turnId: z.string(),
                itemId: z.string(),
                delta: z.string(),
              })
              .parse(message.params);
            if (event.threadId !== sessionId || !recordRun(event.turnId)) return;
            messages.set(event.itemId, (messages.get(event.itemId) ?? "") + event.delta);
            publishPreview();
          } else if (message.method === "item/started" || message.method === "item/completed") {
            const event = z
              .object({
                threadId: z.string(),
                turnId: z.string(),
                item: textItemSchema.extend({
                  id: z.string(),
                  status: z.string().optional(),
                  changes: fileChangesSchema.optional(),
                  delivery: z.string().nullish(),
                  questions: z.array(z.unknown()).nullish(),
                  content: z.unknown().optional(),
                  savedPath: z.string().nullish(),
                }),
              })
              .parse(message.params);
            if (event.threadId !== sessionId || !recordRun(event.turnId)) return;
            let text = readItemText(event.item);
            if (
              input.fileDelivery &&
              event.item.type === "agentMessage" &&
              event.item.phase !== "commentary"
            ) {
              if (message.method === "item/started") structuredMessages.add(event.item.id);
              else {
                structuredMessages.delete(event.item.id);
                const answer = parseCodexOutput(text ?? "");
                if (answer) {
                  declaredOutput = answer;
                  text = answer.reply;
                }
              }
            }
            if (
              message.method === "item/completed" &&
              event.item.type === "imageGeneration" &&
              event.item.status === "completed"
            ) {
              const path = event.item.savedPath;
              if (path && isAbsolute(path) && !path.includes("\0")) {
                generatedImages.set(path, { path, name: basename(path), kind: "image" });
                messages.delete(event.item.id);
              } else {
                messages.set(event.item.id, "图片已生成，但 Codex 未提供可发送的本地文件路径。");
                publishPreview();
              }
            }
            if (event.item.type === "fileChange") {
              if (event.item.changes) fileChanges.set(event.item.id, event.item.changes);
              messages.set(
                event.item.id,
                `File changes${event.item.status ? ` (${event.item.status})` : ""}`,
              );
              publishPreview();
            }
            if (
              text !== undefined &&
              (message.method === "item/completed" || !messages.has(event.item.id))
            ) {
              messages.set(event.item.id, text);
              publishPreview();
            }
            if (
              message.method === "item/completed" &&
              event.item.type === "agentMessage" &&
              event.item.delivery === "async" &&
              event.item.questions?.length &&
              !controller.signal.aborted
            )
              openInteraction(message);
            if (event.item.type === "userMessage") {
              if (message.method === "item/completed") messages.set(event.item.id, null);
              for (const content of z
                .array(z.object({ type: z.string(), text: z.string().optional() }))
                .parse(event.item.content)) {
                if (content.type !== "text") continue;
                const reply = content.text
                  ?.trim()
                  .match(
                    /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/,
                  );
                if (!reply?.[1]) continue;
                let answers: { questionItemId: string }[];
                try {
                  answers = z
                    .array(z.object({ questionItemId: z.string(), answer: z.string().min(1) }))
                    .parse(JSON.parse(reply[1]));
                } catch {
                  continue;
                }
                for (const answer of answers) {
                  seenQuestions.add(answer.questionItemId);
                  for (const [id, interaction] of interactions) {
                    if (
                      interaction.requestId !== null ||
                      !interaction.request.questions.some(
                        (question) => question.id === answer.questionItemId,
                      )
                    )
                      continue;
                    clearTimeout(interaction.timer);
                    interactions.delete(id);
                    input.onInteractionClosed(id, "Answered in another client.");
                  }
                }
              }
            }
          } else if (message.method === "turn/started" || message.method === "turn/completed") {
            const event = z
              .object({ threadId: z.string(), turn: turnSchema })
              .parse(message.params);
            if (event.threadId !== sessionId || !recordRun(event.turn.id)) return;
            if (message.method === "turn/completed") {
              finish({
                status:
                  event.turn.status === "completed"
                    ? "completed"
                    : event.turn.status === "failed"
                      ? "failed"
                      : controller.signal.aborted || cancelledByApproval
                        ? "cancelled"
                        : "interrupted",
                text:
                  event.turn.status === "completed"
                    ? ""
                    : event.turn.status === "failed"
                      ? event.turn.error?.message.includes("workspace routing discovery timed out")
                        ? "Codex 工作区路由发现超时，请检查主机网络和代理。已有 Codex 后台不会自动继承新环境；确认所有 Codex 任务结束后，在代理正常的终端执行 codex app-server daemon restart，再发送 /restart 和继续要求。"
                        : "Codex 执行失败。建议用 /last 查看最后输出；检查本机 Codex 的登录、模型权限和网络，排除问题后再发送继续要求。"
                      : "Codex 会话已中断，已有文件改动未回滚。",
              });
            }
          }
        } catch {
          fail(
            "Codex response or state save failed. Task interrupted; check CLI version and storage.",
          );
        }
      }

      const rpc = createCodexRpc(socket, { onMessage, onFailure: fail, onClose });

      runtime.steer = async (prompt, attachments) => {
        if (!sessionId || !runId || settled || controller.signal.aborted)
          throw new AgentError("Codex turn is not running. Input not sent; try again later.");
        const response = z.object({ turnId: z.string() }).parse(
          await request("turn/steer", {
            threadId: sessionId,
            expectedTurnId: runId,
            input: createCodexInput(prompt, attachments),
          }),
        );
        if (response.turnId !== runId) {
          fail("Codex input returned a different turn. Task status unknown.");
          throw new AgentError("Codex input turn unconfirmed. Not retried; check the session.");
        }
      };

      runtime.respond = async (id, answer) => {
        const interaction = interactions.get(id);
        if (
          !interaction ||
          settled ||
          controller.signal.aborted ||
          (interaction.request.expiresAt !== null && interaction.request.expiresAt <= Date.now())
        )
          return false;
        const approval =
          "decision" in answer ? interaction.approvals.get(answer.decision) : undefined;
        if (interaction.request.kind === "approval") {
          if (!("decision" in answer) || !approval) return false;
          if (
            approval.approved &&
            interaction.fileReview &&
            JSON.stringify(fileChanges.get(interaction.fileReview.itemId)) !==
              interaction.fileReview.changes
          ) {
            fail("Changes updated. Review locally before sending a new message.");
            return false;
          }
        } else if (
          !("answers" in answer) ||
          Object.keys(answer.answers).length !== interaction.request.questions.length ||
          interaction.request.questions.some((question) => {
            const values = answer.answers[question.id]?.answers;
            return (
              values?.length !== 1 ||
              !values[0]?.trim() ||
              (!question.allowText &&
                !question.options.some((option) => option.label === values[0]))
            );
          })
        )
          return false;
        interactions.delete(id);
        clearTimeout(interaction.timer);
        if (interaction.requestId === null) {
          if (!("answers" in answer) || !runtime.steer) return false;
          try {
            await runtime.steer(
              `<send_user_message_question_reply>\n${JSON.stringify(
                interaction.request.questions.map((question) => ({
                  questionItemId: question.id,
                  question: question.question,
                  answer: answer.answers[question.id]?.answers[0],
                })),
              )}\n</send_user_message_question_reply>`,
            );
            return true;
          } catch {
            return false;
          }
        }
        if (approval?.result.decision === "cancel") cancelledByApproval = true;
        rpc.write({
          id: interaction.requestId,
          result: approval ? approval.result : answer,
        });
        return !settled;
      };

      try {
        if (controller.signal.aborted)
          return controller.signal.reason === "disconnect"
            ? undefined
            : input.runId
              ? {
                  status: "interrupted",
                  text: "Codex stop unconfirmed. Could not reconnect to the task.",
                }
              : { status: "cancelled", text: "Stopped before starting." };
        const requestedPermissionMode =
          input.permissionMode ?? (input.sessionId ? undefined : "default");
        const permissionMode = requestedPermissionMode
          ? permissionModes.find((mode) => mode.id === requestedPermissionMode)
          : undefined;
        if (requestedPermissionMode && !permissionMode)
          throw new Error(
            "Codex permission mode unavailable. Choose another mode with /permissions.",
          );
        await request("initialize");
        if (input.runId) {
          if (!sessionId) throw new Error("Codex task session missing. Task not resubmitted.");
          const resumed = z
            .object({
              thread: z.object({ id: z.string(), status: z.object({ type: z.string() }) }),
            })
            .parse(await request("thread/resume", { threadId: sessionId, excludeTurns: true }));
          if (resumed.thread.id !== sessionId)
            throw new Error("Codex resumed a different session. Check the local session.");
          let cursor: string | null = null;
          do {
            const page = z
              .object({
                data: z.array(turnSchema.extend({ items: z.array(z.unknown()) })),
                nextCursor: z.string().nullable(),
              })
              .parse(
                await request("thread/turns/list", {
                  threadId: sessionId,
                  limit: 1,
                  sortDirection: "desc",
                  itemsView: "full",
                  ...(cursor ? { cursor } : {}),
                }),
              );
            const turn = page.data.find((turn) => turn.id === input.runId);
            if (turn) {
              if (turn.status === "inProgress" && resumed.thread.status.type !== "active")
                throw new Error("Codex task is no longer active. Check the local session.");
              recordRun(turn.id);
              for (const item of turn.items)
                onMessage({
                  method: "item/completed",
                  params: { threadId: sessionId, turnId: turn.id, item },
                });
              for (const message of earlyMessages)
                if (!textDeltaMethods.has(message.method ?? "")) onMessage(message);
              earlyMessages.length = 0;
              earlyMessageSize = 0;
              if (turn.status !== "inProgress")
                onMessage({ method: "turn/completed", params: { threadId: sessionId, turn } });
              return await completed.promise;
            }
            cursor = page.nextCursor;
          } while (cursor && !controller.signal.aborted);
          throw new Error(
            "Codex task turn missing. Task not resubmitted; check the local session.",
          );
        }
        let existingStatus: string | undefined;
        if (input.sessionId) {
          const current = z
            .object({ thread: z.object({ status: z.object({ type: z.string() }) }) })
            .parse(await request("thread/read", { threadId: input.sessionId }));
          existingStatus = current.thread.status.type;
          if (!["idle", "notLoaded"].includes(existingStatus))
            throw new Error(
              "Codex session busy or unavailable. Message not sent; wait until it is idle.",
            );
        }
        const response = z
          .object({
            thread: z.object({
              id: z.string().min(1),
              status: z.object({ type: z.string() }),
            }),
            approvalPolicy: z.unknown(),
            approvalsReviewer: z.string(),
            sandbox: z.object({
              type: z.enum(["dangerFullAccess", "readOnly", "externalSandbox", "workspaceWrite"]),
            }),
            model: z.string(),
          })
          .parse(
            await request(input.sessionId ? "thread/resume" : "thread/start", {
              ...(input.sessionId ? { threadId: input.sessionId, excludeTurns: true } : {}),
              cwd: input.cwd,
              ...(permissionMode ? permissionMode.config : {}),
              ...(input.model ? { model: input.model } : {}),
            }),
          );
        if (response.thread.status.type !== "idle")
          throw new Error("Codex session busy. Message not sent; wait until it is idle.");
        const resumedLoadedThread = Boolean(input.sessionId && existingStatus === "idle");
        if (input.model && response.model !== input.model && !resumedLoadedThread)
          throw new Error("Codex did not apply the selected model. Open /model and choose again.");
        let turnPermissionOverride:
          | {
              approvalPolicy: CodexPermissionMode["config"]["approvalPolicy"];
              approvalsReviewer: CodexPermissionMode["config"]["approvalsReviewer"];
              sandboxPolicy: ReturnType<typeof buildTurnSandboxPolicy>;
            }
          | undefined;
        if (permissionMode && !matchesPermissionMode(response, permissionMode)) {
          if (!resumedLoadedThread)
            throw new Error(
              "Codex did not apply the selected permission mode. Task not started; check config and choose a mode with /permissions.",
            );
          const { requirements } = configRequirementsSchema.parse(
            await request("configRequirements/read", undefined),
          );
          const effectiveModel = input.model ?? response.model;
          if (
            (requirements?.allowedApprovalPolicies &&
              !requirements.allowedApprovalPolicies.includes(
                permissionMode.config.approvalPolicy,
              )) ||
            (requirements?.allowedSandboxModes &&
              !requirements.allowedSandboxModes.includes(permissionMode.config.sandbox)) ||
            (requirements?.autoReview?.requiredOnModels?.includes(effectiveModel) &&
              permissionMode.config.approvalsReviewer !== "auto_review")
          )
            throw new Error(
              "Codex did not apply the selected permission mode. Task not started; check config and choose a mode with /permissions.",
            );
          const workspaceWrite =
            permissionMode.config.sandbox === "workspace-write"
              ? workspaceWriteConfigSchema.parse(
                  await request("config/read", { cwd: input.cwd, includeLayers: false }),
                ).config.sandbox_workspace_write
              : undefined;
          turnPermissionOverride = {
            approvalPolicy: permissionMode.config.approvalPolicy,
            approvalsReviewer: permissionMode.config.approvalsReviewer,
            sandboxPolicy: buildTurnSandboxPolicy(
              permissionMode.config.sandbox,
              input.cwd,
              workspaceWrite,
            ),
          };
        }
        sessionId = response.thread.id;
        input.onSession(sessionId);
        if (controller.signal.aborted)
          return controller.signal.reason === "disconnect"
            ? undefined
            : { status: "cancelled", text: "Stopped before starting." };
        dispatched = true;
        const started = await Promise.race([
          request("turn/start", {
            threadId: sessionId,
            input: createCodexInput(input.prompt, input.attachments),
            ...(input.fileDelivery
              ? {
                  outputSchema: codexOutputSchema(
                    exportPrefix(sessionId, input.taskId),
                    input.fileDelivery.receipt,
                  ),
                }
              : {}),
            ...(turnPermissionOverride ?? {}),
            ...(input.model ? { model: input.model } : {}),
            ...(input.reasoningEffort ? { effort: input.reasoningEffort } : {}),
          }),
          completed.promise.then(() => null),
        ]);
        if (started !== null && !settled) {
          recordRun(z.object({ turn: turnSchema }).parse(started).turn.id);
          for (const message of earlyMessages) onMessage(message);
          earlyMessages.length = 0;
          earlyMessageSize = 0;
        }
        return await completed.promise;
      } catch (error) {
        if (!settled)
          finish({
            status: dispatched ? "interrupted" : controller.signal.aborted ? "cancelled" : "failed",
            text:
              error instanceof Error && error.message.startsWith("Codex ")
                ? error.message
                : "Codex task failed. Check the local setup.",
          });
        return await completed.promise;
      } finally {
        for (const interaction of interactions.values()) clearTimeout(interaction.timer);
        interactions.clear();
        clearTimeout(interruptTimer);
        clearTimeout(errorTimer);
        clearTimeout(previewTimer);
        rpc.close();
        tasks.delete(input.taskId);
      }
    },
    async respond(taskId, id, answer) {
      return tasks.get(taskId)?.respond?.(id, answer) ?? false;
    },
    steer(taskId, prompt, attachments) {
      const steer = tasks.get(taskId)?.steer;
      if (!steer)
        return Promise.reject(
          new AgentError("Codex has no active turn. Input not sent; resend to continue."),
        );
      return steer(prompt, attachments);
    },
    disconnect(taskId) {
      if (taskId !== undefined) tasks.get(taskId)?.controller.abort("disconnect");
      else {
        for (const task of tasks.values()) task.controller.abort("disconnect");
        for (const entry of pendingModelCatalogs.values()) entry.controller.abort("disconnect");
        for (const entry of pendingModelConfigs.values()) entry.controller.abort("disconnect");
      }
    },
    interrupt(taskId) {
      tasks.get(taskId)?.controller.abort();
    },
  };
}
