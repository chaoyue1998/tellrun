import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { png, secondPng } from "./media.js";

type Answer = {
  decision?: string;
  answers?: Record<string, { answers: string[] }>;
  permissions?: { network?: { enabled: boolean } };
  scope?: string;
};

type Input = { type: "text"; text: string } | { type: "localImage"; path: string };

type Thread = {
  id: string;
  cwd: string;
  name?: string;
  preview: string;
  status: { type: string };
  turns: { id: string; status: string; items: object[] }[];
  previous?: string;
  documents: string[];
  mode?: string;
};

const models = ["Basic", "Pro"].map((name) => ({
  model: name.toLowerCase(),
  displayName: name,
  hidden: false,
  isDefault: name === "Basic",
  defaultReasoningEffort: "low",
  supportedReasoningEfforts: ["low", "high"].map((reasoningEffort) => ({
    reasoningEffort,
    description: reasoningEffort,
  })),
}));

// A local Codex app-server. Conversations live here across Tellrun restarts.
export async function startCodex(home: string) {
  const path = join(home, "codex");
  writeFileSync(path, '#!/bin/sh\n[ "$1" = "--version" ] && echo "codex-cli 1.0.0"\n', {
    mode: 0o700,
  });
  const directory = join(home, "app-server-control");
  mkdirSync(directory);
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  const threads = new Map<string, Thread>();
  sockets.on("connection", (socket) => {
    const send = (data: object) => socket.send(JSON.stringify(data));
    // A single connection can have several outstanding server requests.
    const pending = new Map<string, { turnId: string; answer: (result: Answer) => void }>();
    const steering = new Map<string, (input: Input[]) => void>();
    socket.on("message", (data) => {
      const { id, method, params, result } = JSON.parse(data.toString());
      const reply = (result: object) => send({ id, result });
      const page = (data: object[]) => reply({ data, nextCursor: null });
      switch (method) {
        case undefined: {
          const request = pending.get(id);
          pending.delete(id);
          return request?.answer(result ?? {});
        }
        case "initialize":
          return reply({ userAgent: "fixture" });
        case "initialized":
          return;
        case "config/read":
          return reply({ config: { model: "basic" } });
        case "model/list":
          return page(models);
        case "account/rateLimits/read":
          return reply({
            rateLimits: {
              limitId: "codex",
              limitName: "Test quota",
              planType: "plus",
              credits: null,
              primary: { usedPercent: 37, windowDurationMins: 300, resetsAt: null },
              secondary: null,
            },
          });
        case "account/usage/read":
          return reply({
            summary: { lifetimeTokens: 4000, peakDailyTokens: 1200, currentStreakDays: 3 },
          });
        case "thread/list": {
          const all = [...threads.values()]
            .reverse()
            .filter((t) => !params.cwd || t.cwd === params.cwd);
          const offset = Number(params.cursor ?? 0);
          const end = offset + params.limit;
          return reply({
            data: all.slice(offset, end),
            nextCursor: end < all.length ? String(end) : null,
          });
        }
      }
      const threadId = method === "thread/start" ? randomUUID() : params.threadId;
      if (method === "thread/start")
        threads.set(threadId, {
          id: threadId,
          cwd: params.cwd,
          preview: "New session",
          status: { type: "idle" },
          turns: [],
          documents: [],
        });
      const thread = threads.get(threadId);
      if (!thread) return send({ id, error: { code: -32602, message: "Unknown thread" } });
      switch (method) {
        case "thread/read":
          return reply({ thread });
        case "thread/name/set":
          thread.name = params.name;
          return reply({});
        case "thread/turns/list":
          return page(thread.turns.slice(0, params.limit));
        case "thread/start":
        case "thread/resume":
          thread.mode = params.sandbox ?? thread.mode ?? "workspace-write";
          return reply({
            thread,
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: thread.mode === "read-only" ? "readOnly" : "workspaceWrite" },
            model: params.model ?? "basic",
          });
        case "turn/interrupt": {
          const turn = thread.turns.find((t) => t.id === params.turnId);
          if (!turn) return;
          reply({});
          for (const [key, request] of pending) if (request.turnId === turn.id) pending.delete(key);
          steering.delete(turn.id);
          turn.status = "interrupted";
          thread.status.type = "idle";
          return send({ method: "turn/completed", params: { threadId, turn } });
        }
        case "turn/steer": {
          const turnId = params.expectedTurnId;
          const accept = steering.get(turnId);
          if (!accept || !thread.turns.some((turn) => turn.id === turnId))
            return send({ id, error: { code: -32602, message: "No active turn" } });
          reply({ turnId });
          steering.delete(turnId);
          return accept(params.input);
        }
        case "turn/start": {
          const input: Input[] = params.input;
          const prompt = input.find((part) => part.type === "text")?.text ?? "";
          const previous = thread.previous;
          thread.previous = prompt;
          if (!thread.turns.length) thread.preview = prompt;
          const turnId = randomUUID();
          const items: object[] = [{ type: "userMessage", content: params.input }];
          const turn = { id: turnId, status: "inProgress", items };
          thread.turns.unshift(turn);
          thread.status.type = "active";
          reply({ turn });
          function publish(item: object) {
            items.push(item);
            send({ method: "item/completed", params: { threadId, turnId, item } });
          }
          const finish = (text: string) => {
            publish({ id: randomUUID(), type: "agentMessage", text });
            turn.status = "completed";
            thread.status.type = "idle";
            send({ method: "turn/completed", params: { threadId, turn } });
          };
          function copyImage(path: string) {
            const savedPath = join(home, `${turnId}.png`);
            copyFileSync(path, savedPath);
            publish({ id: randomUUID(), type: "imageGeneration", status: "completed", savedPath });
          }
          function request(method: string, details: object, answer: (result: Answer) => void) {
            const id = randomUUID();
            pending.set(id, { turnId, answer });
            send({
              id,
              method,
              params: {
                threadId,
                turnId,
                itemId: randomUUID(),
                startedAtMs: Date.now(),
                ...details,
              },
            });
          }
          if (prompt === "上次我说了什么")
            return finish(previous ? `上一条消息是${previous}` : "没有历史消息");
          if (prompt === "生成两张图片") {
            for (const [name, bytes] of [
              ["cover.png", png],
              ["page.png", secondPng],
            ] as const) {
              const savedPath = join(home, name);
              writeFileSync(savedPath, bytes);
              publish({
                id: randomUUID(),
                type: "imageGeneration",
                status: "completed",
                savedPath,
              });
            }
            return finish("已生成两张图片");
          }
          if (prompt === "生成故障报告") {
            turn.status = "failed";
            thread.status.type = "idle";
            const error = {
              message: "Report unavailable",
              codexErrorInfo: "other",
              additionalDetails: null,
            };
            return send({
              method: "turn/completed",
              params: { threadId, turn: { ...turn, error } },
            });
          }
          if (prompt === "准备草稿") {
            steering.set(turnId, (extra) => {
              const image = extra.find((part) => part.type === "localImage");
              if (image) copyImage(image.path);
              const text = extra.find((part) => part.type === "text")?.text;
              finish(`草稿补充：${text}`);
            });
            return publish({
              id: randomUUID(),
              type: "agentMessage",
              phase: "commentary",
              text: "正在起草",
            });
          }
          if (prompt === "运行检查") {
            return request(
              "item/commandExecution/requestApproval",
              {
                kind: "command",
                command: "npm run check",
                availableDecisions: ["accept", "decline"],
              },
              ({ decision }) => finish(decision === "accept" ? "检查已通过" : "检查未执行"),
            );
          }
          if (prompt === "修改说明" || prompt === "缺少详情的修改") {
            const itemId = randomUUID();
            if (prompt === "修改说明") {
              const change = {
                path: "README.md",
                kind: { type: "update", move_path: null },
                diff: "@@ -1 +1 @@\n-旧标题\n+新标题\n",
              };
              const item = {
                id: itemId,
                type: "fileChange",
                status: "inProgress",
                changes: [change],
              };
              send({
                method: "item/started",
                params: { threadId, turnId, item, startedAtMs: Date.now() },
              });
            }
            return request(
              "item/fileChange/requestApproval",
              { itemId, reason: "更新 README.md" },
              ({ decision }) => finish(`文件审批：${decision}`),
            );
          }
          if (prompt === "申请联网") {
            return request(
              "item/permissions/requestApproval",
              {
                cwd: thread.cwd,
                environmentId: null,
                reason: "获取依赖",
                permissions: { network: { enabled: true }, fileSystem: null },
              },
              ({ permissions, scope }) =>
                finish(permissions?.network?.enabled ? `联网授权：${scope}` : "未授权联网"),
            );
          }
          if (prompt === "帮我选配色" || prompt === "设计封面") {
            const color = {
              id: "color",
              header: "配色",
              question: "选哪种颜色？",
              isOther: false,
              isSecret: false,
              options: [
                { label: "蓝色", description: "海洋" },
                { label: "绿色", description: "森林" },
              ],
            };
            const title = {
              id: "title",
              header: "标题",
              question: "封面标题是什么？",
              isOther: false,
              isSecret: false,
              options: null,
            };
            const questions = prompt === "设计封面" ? [color, title] : [color];
            return request(
              "item/tool/requestUserInput",
              { isBlocking: true, questions },
              ({ answers }) =>
                finish(
                  `已选配色：${questions.map((q) => answers?.[q.id]?.answers[0]).join(" / ")}`,
                ),
            );
          }
          if (prompt === "展示完整补丁") {
            const changes = Array.from(
              { length: 180 },
              (_, i) => `-  old line ${i}\n+  new line ${i}`,
            );
            return finish(
              ["补丁开始", "\x60\x60\x60diff", ...changes, "\x60\x60\x60", "补丁结束"].join("\n"),
            );
          }
          if (prompt === "报告运行参数")
            return finish(
              [
                thread.cwd,
                params.model,
                params.effort,
                params.sandboxPolicy?.type ?? thread.mode,
              ].join(" · "),
            );
          const image = input.find((part) => part.type === "localImage");
          if (image) {
            copyImage(image.path);
            return finish("已复制图片");
          }
          // Only consume the user documents explicitly delivered to the agent.
          const document = prompt.match(/\/[^"\n]+\.txt\b/)?.[0];
          if (document?.startsWith(`${home}/`)) thread.documents.push(document);
          if (document || prompt === "重新校验两份文件") {
            const files = document ? thread.documents.slice(-1) : thread.documents.slice(-2);
            const sums = files.map((path) =>
              createHash("sha256").update(readFileSync(path)).digest("hex"),
            );
            return finish(`SHA256 ${sums.join(" ")}`);
          }
          return finish(`Codex reply for ${prompt}`);
        }
        default:
          return send({ id, error: { code: -32601, message: `Unexpected method ${method}` } });
      }
    });
  });
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(join(directory, "app-server-control.sock"), resolve),
  );
  return {
    path,
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      await server[Symbol.asyncDispose]();
    },
  };
}
