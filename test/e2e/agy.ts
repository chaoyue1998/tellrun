#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

if (process.argv[2] === "--version") {
  console.log("agy 1.0.0");
  process.exit(0);
}
if (process.argv[2] !== "acp") process.exit(1);

const sessions: { sessionId: string; cwd: string }[] = [];
function send(message: object) {
  console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case "initialize":
      send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      break;
    case "session/new": {
      const sessionId = randomUUID();
      sessions.push({ sessionId, cwd: params.cwd });
      send({ id, result: { sessionId } });
      break;
    }
    case "session/list":
      send({ id, result: { sessions } });
      break;
    case "session/prompt":
      if (!sessions.some((s) => s.sessionId === params.sessionId)) {
        send({ id, error: { code: -32602, message: "Unknown session" } });
        break;
      }
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `ACP reply for ${params.prompt[0].text}` },
          },
        },
      });
      send({ id, result: { stopReason: "end_turn" } });
      break;
    default:
      send({ id, error: { code: -32601, message: `Unexpected method ${method}` } });
  }
}
