import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import {
  createJSONRPCErrorResponse,
  createJSONRPCSuccessResponse,
  JSONRPCClient,
  type JSONRPCRequest,
} from "json-rpc-2.0";
import { z } from "zod";
import { tellrunVersion } from "../updates.js";

const rpcMessageSchema = z.object({
  jsonrpc: z.string().nullish(),
  id: z.union([z.number(), z.string()]).nullish(),
  method: z.string().nullish(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string().nullish() }).nullish(),
});

export type AgyRpcMessage = z.infer<typeof rpcMessageSchema>;

const maxLineBufferBytes = 16_000_000;

export function createAgyRpc(
  command: string,
  env: NodeJS.ProcessEnv,
  handlers: {
    onNotification?: (message: AgyRpcMessage) => void;
    onRequest?: (message: AgyRpcMessage & { id: string | number; method: string }) => void;
    onClose?: (reason: string) => void;
  } = {},
) {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(command, ["acp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
  } catch (error) {
    throw new Error("Cannot start Antigravity ACP server.", { cause: error });
  }

  let closed = false;
  let buffer = "";

  const client = new JSONRPCClient((payload: JSONRPCRequest) => {
    write(payload);
  });

  function close(reason = "Antigravity ACP connection closed.") {
    if (closed) return;
    closed = true;
    client.rejectAllPendingRequests(reason);
    try {
      if (!child.stdin.destroyed) child.stdin.end();
    } catch {}
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 2_000);
      killTimer.unref();
    }
    handlers.onClose?.(reason);
  }

  function write(message: unknown) {
    if (closed || !child.stdin.writable || child.stdin.destroyed) {
      throw new Error("Antigravity ACP connection is closed.");
    }
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) close("Antigravity ACP write failed.");
      });
    } catch {
      close("Antigravity ACP write failed.");
    }
  }

  function respondError(id: string | number, code: number, message: string) {
    write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  child.stdin.on("error", () => close("Antigravity ACP write failed."));
  child.stdout.on("error", () => close("Antigravity ACP read failed."));
  child.stderr.on("error", () => {});

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (closed) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer) > maxLineBufferBytes) {
      close("Antigravity ACP output exceeded buffer limit.");
      return;
    }
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: AgyRpcMessage;
      try {
        parsed = rpcMessageSchema.parse(JSON.parse(trimmed));
      } catch {
        continue;
      }
      if (parsed.method != null && parsed.id != null) {
        try {
          handlers.onRequest?.(parsed as AgyRpcMessage & { id: string | number; method: string });
        } catch {
          try {
            respondError(parsed.id, -32603, "Internal client error.");
          } catch {}
        }
      } else if (parsed.method != null) {
        try {
          handlers.onNotification?.(parsed);
        } catch {}
      } else if (parsed.id != null) {
        client.receive(
          parsed.error != null
            ? createJSONRPCErrorResponse(
                parsed.id,
                parsed.error.code,
                parsed.error.message ?? "",
                "agy",
              )
            : createJSONRPCSuccessResponse(parsed.id, parsed.result),
        );
      }
    }
  });

  child.stderr.resume();
  child.on("error", () => close("Antigravity ACP process error."));
  child.on("exit", (code, signal) => {
    close(`Antigravity ACP exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`}).`);
  });

  function request(method: string, params?: unknown, timeoutMs = 45_000): Promise<unknown> {
    if (closed) return Promise.reject(new Error("Antigravity ACP connection is closed."));
    if (timeoutMs <= 0) return Promise.resolve(client.request(method, params));
    return Promise.resolve(
      client
        .timeout(timeoutMs, (id) =>
          createJSONRPCErrorResponse(id, -32001, `Antigravity ${method} timed out.`),
        )
        .request(method, params),
    );
  }

  return {
    get alive() {
      return !closed;
    },
    request,
    notify(method: string, params?: unknown) {
      write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    },
    respond(id: string | number, result: unknown) {
      write({ jsonrpc: "2.0", id, result });
    },
    respondError,
    async initialize() {
      return request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "tellrun", title: "Tellrun", version: tellrunVersion },
          clientCapabilities: {},
        },
        30_000,
      );
    },
    close,
  };
}

export type AgyRpc = ReturnType<typeof createAgyRpc>;
