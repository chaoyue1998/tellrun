import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { TestContext } from "node:test";
import protobuf from "protobufjs";
import { WebSocketServer } from "ws";

export const feishu = {
  appId: "cli_1111111111111111",
  appSecret: "secret-test",
  ownerOpenId: "ou_owner",
};

// Feishu's long connection carries JSON events inside protobuf frames.
const frame = protobuf
  .parse(`
  message Header { required string key = 1; required string value = 2; }
  message Frame {
    required uint64 seq = 1; required uint64 log = 2;
    required int32 service = 3; required int32 method = 4;
    repeated Header headers = 5; optional bytes payload = 8;
  }`)
  .root.lookupType("Frame");

export function feishuEvents(t: TestContext, server: Server) {
  const sockets = new WebSocketServer({ server });
  async function emit(eventType: string, event: object) {
    const socket = await t.waitFor(
      () => {
        const [socket] = sockets.clients;
        assert.ok(socket, "Waiting for Feishu to connect");
        return socket;
      },
      { timeout: 8000 },
    );
    const id = randomUUID();
    const headers = { type: "event", message_id: id, sum: "1", seq: "0", trace_id: id };
    const payload = Buffer.from(
      JSON.stringify({
        schema: "2.0",
        header: {
          app_id: feishu.appId,
          tenant_key: "tenant",
          event_type: eventType,
          event_id: id,
          create_time: String(Date.now()),
        },
        event,
      }),
    );
    socket.send(
      frame
        .encode({
          seq: 1,
          log: 1,
          service: 1,
          method: 1,
          headers: Object.entries(headers).map(([key, value]) => ({ key, value })),
          payload,
        })
        .finish(),
    );
  }
  return {
    menu(event_key: string) {
      return emit("application.bot.menu_v6", {
        event_key,
        operator: { operator_id: { open_id: feishu.ownerOpenId } },
      });
    },
    send(text: string) {
      return emit("im.message.receive_v1", {
        sender: {
          sender_id: { open_id: feishu.ownerOpenId },
          sender_type: "user",
          tenant_key: "tenant",
        },
        message: {
          message_id: `om_${randomUUID()}`,
          chat_id: "oc_owner",
          chat_type: "p2p",
          message_type: "text",
          create_time: String(Date.now()),
          content: JSON.stringify({ text }),
        },
      });
    },
    close() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
    },
  };
}
