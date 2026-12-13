import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";

type Thread = {
  id: string;
  cwd: string;
  name?: string;
  preview: string;
  status: { type: string };
  turns: { id: string; status: string; items: object[] }[];
  previous?: string;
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
    let pending: ((decision: string) => void) | undefined;
    socket.on("message", (data) => {
      const { id, method, params, result } = JSON.parse(data.toString());
      const reply = (result: object) => send({ id, result });
      const page = (data: object[]) => reply({ data, nextCursor: null });
      switch (method) {
        case undefined:
          return pending?.(result?.decision ?? result?.answers?.color?.answers?.[0]);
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
          pending = undefined;
          turn.status = "interrupted";
          thread.status.type = "idle";
          return send({ method: "turn/completed", params: { threadId, turn } });
        }
        case "turn/start": {
          const prompt: string = params.input[0].text;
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
            pending = undefined;
            publish({ id: randomUUID(), type: "agentMessage", text });
            turn.status = "completed";
            thread.status.type = "idle";
            send({ method: "turn/completed", params: { threadId, turn } });
          };
          if (prompt === "上次我说了什么")
            return finish(previous ? `上一条消息是${previous}` : "没有历史消息");
          if (prompt === "运行检查") {
            pending = (decision) => finish(decision === "accept" ? "检查已通过" : "检查未执行");
            return send({
              id: randomUUID(),
              method: "item/commandExecution/requestApproval",
              params: {
                threadId,
                turnId,
                kind: "command",
                command: "npm run check",
                availableDecisions: ["accept", "decline"],
              },
            });
          }
          if (prompt === "帮我选配色") {
            pending = (color) => finish(`已选配色：${color}`);
            return send({
              id: randomUUID(),
              method: "item/tool/requestUserInput",
              params: {
                threadId,
                turnId,
                itemId: randomUUID(),
                isBlocking: true,
                questions: [
                  {
                    id: "color",
                    header: "配色",
                    question: "选哪种颜色？",
                    isOther: false,
                    isSecret: false,
                    options: [
                      { label: "蓝色", description: "海洋" },
                      { label: "绿色", description: "森林" },
                    ],
                  },
                ],
              },
            });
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
          const image = params.input.find((item: { type: string }) => item.type === "localImage");
          if (image) {
            const savedPath = join(home, "copy.png");
            copyFileSync(image.path, savedPath);
            publish({ id: randomUUID(), type: "imageGeneration", status: "completed", savedPath });
            return finish("已复制图片");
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
