#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] === "--version") {
  console.log("agy 1.0.0");
  process.exit(0);
}
if (process.argv[2] !== "acp") process.exit(1);

// This stand-alone ACP peer owns its conversation history across launches.
type Session = {
  sessionId: string;
  cwd: string;
  title?: string;
  mode?: string;
  history: { prompt: string; reply: string }[];
};
const archive = new URL("./agy-fixture.json", import.meta.url);
const sessions: Session[] = existsSync(archive) ? JSON.parse(readFileSync(archive, "utf8")) : [];
const save = () => writeFileSync(archive, JSON.stringify(sessions));
const pending = new Map<string, { id: number; session: Session; prompt: string }>();

function send(message: object) {
  console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
}

function chunk(sessionId: string, role: "agent" | "user", text: string) {
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: `${role}_message_chunk`, content: { type: "text", text } },
    },
  });
}

function finish(id: number, session: Session, prompt: string, reply: string) {
  session.history.push({ prompt, reply });
  session.title ??= prompt;
  save();
  chunk(session.sessionId, "agent", reply);
  send({ id, result: { stopReason: "end_turn" } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const session = sessions.find((s) => s.sessionId === params?.sessionId);
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } },
        },
      });
      break;
    case "session/new": {
      const sessionId = randomUUID();
      sessions.push({ sessionId, cwd: params.cwd, history: [] });
      save();
      send({ id, result: { sessionId } });
      break;
    }
    case "session/set_config_option":
      if (!session || params.configId !== "mode") throw new Error("Invalid mode request");
      session.mode = params.value;
      save();
      send({ id, result: {} });
      break;
    case "session/list":
      send({
        id,
        result: {
          sessions: sessions.map(({ sessionId, cwd, title }) => ({ sessionId, cwd, title })),
        },
      });
      break;
    case "session/load":
    case "session/resume":
    case "session/prompt": {
      if (!session) {
        send({ id, error: { code: -32002, message: "Unknown session" } });
        break;
      }
      if (method !== "session/prompt") {
        if (method === "session/load")
          for (const turn of session.history) {
            chunk(session.sessionId, "user", turn.prompt);
            chunk(session.sessionId, "agent", turn.reply);
          }
        send({ id, result: {} });
        break;
      }
      const prompt = params.prompt[0].text;
      if (prompt === "报告权限") {
        finish(id, session, prompt, `ACP mode: ${session.mode ?? "default"}`);
        break;
      }
      if (prompt === "模拟异常退出") process.exit(1);
      if (prompt === "运行检查") {
        const request = randomUUID();
        pending.set(request, { id, session, prompt });
        send({
          method: "session/request_permission",
          id: request,
          params: {
            sessionId: session.sessionId,
            toolCall: { toolCallId: randomUUID(), title: "npm run check", kind: "execute" },
            options: [
              { optionId: "yes", name: "Allow once", kind: "allow_once" },
              { optionId: "no", name: "Decline", kind: "reject_once" },
            ],
          },
        });
        break;
      }
      finish(
        id,
        session,
        prompt,
        prompt === "上次我说了什么"
          ? `ACP 上一条消息是${session.history.at(-1)?.prompt ?? "空"}`
          : `ACP reply for ${prompt}`,
      );
      break;
    }
    case "session/cancel":
      for (const [key, task] of pending) {
        if (task.session !== session) continue;
        pending.delete(key);
        send({ id: task.id, result: { stopReason: "cancelled" } });
      }
      break;
    case undefined: {
      const task = pending.get(id);
      if (!task) break;
      pending.delete(id);
      if (result?.outcome?.outcome === "cancelled")
        send({ id: task.id, result: { stopReason: "cancelled" } });
      else finish(task.id, task.session, task.prompt, `ACP 审批结果 ${result?.outcome?.optionId}`);
      break;
    }
    default:
      send({ id, error: { code: -32601, message: `Unexpected method ${method}` } });
  }
}
