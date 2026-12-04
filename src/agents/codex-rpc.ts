import { readFileSync } from "node:fs";
import {
  createJSONRPCErrorResponse,
  createJSONRPCSuccessResponse,
  JSONRPCClient,
  type JSONRPCRequest,
} from "json-rpc-2.0";
import type WebSocket from "ws";
import { z } from "zod";

const messageSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string().optional() }).optional(),
});

export type CodexMessage = z.infer<typeof messageSchema>;

export function createCodexRpc(
  socket: WebSocket,
  handlers: {
    onMessage?: (message: CodexMessage) => void;
    onFailure?: (text: string) => void;
    onClose?: () => void;
  } = {},
) {
  const client = new JSONRPCClient(({ id, method, params }: JSONRPCRequest) =>
    write({ id, method, params }),
  );

  function close(reason = "Codex connection closed.") {
    client.rejectAllPendingRequests(reason);
    socket.terminate();
  }

  function fail(text: string) {
    handlers.onFailure?.(text);
    close(text);
  }

  function write(message: unknown) {
    try {
      socket.send(JSON.stringify(message), (error) => {
        if (error) fail("Codex connection write failed. Task status unknown.");
      });
    } catch {
      fail("Codex connection write failed. Task status unknown.");
    }
  }

  function request(method: string, params: unknown) {
    return client
      .timeout(30_000, (id) => {
        fail(`Codex ${method} timed out. Not retried.`);
        return createJSONRPCErrorResponse(id, 0, "Codex request timed out.");
      })
      .request(method, params);
  }

  socket.on("error", () => fail("Codex connection failed. Task status unknown."));
  socket.on("close", () => {
    client.rejectAllPendingRequests("Codex connection closed.");
    handlers.onClose?.();
  });
  socket.on("message", (data) => {
    try {
      const message = messageSchema.parse(JSON.parse(data.toString()));
      if (message.method) handlers.onMessage?.(message);
      else if (typeof message.id === "number")
        client.receive(
          message.error
            ? createJSONRPCErrorResponse(
                message.id,
                message.error.code,
                message.error.message ?? "",
                "codex",
              )
            : createJSONRPCSuccessResponse(message.id, message.result),
        );
    } catch {
      fail("Invalid Codex response. Check CLI version and connection.");
    }
  });

  return {
    request,
    write,
    close,
    async initialize() {
      await request("initialize", {
        clientInfo: {
          name: "tellrun",
          title: "Tellrun",
          version: JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
            .version,
        },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      write({ method: "initialized" });
    },
  };
}
