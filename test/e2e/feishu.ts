import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { TestContext } from "node:test";
import protobuf from "protobufjs";
import { WebSocketServer } from "ws";
import type { Attachment } from "./media.js";

export const feishu = {
  appId: "cli_1111111111111111",
  appSecret: "secret-test",
  ownerOpenId: "ou_owner",
};

type Element = {
  text?: { content: string };
  content?: string;
  columns?: Element[];
  elements?: Element[];
  behaviors?: { type: string; value: object }[];
};

export function readCard(card: { body?: Element; text?: string }) {
  const lines: string[] = [];
  const actions: { text: string; value: object }[] = [];
  function visit(element: Element) {
    const text = element.text?.content ?? element.content;
    const callback = element.behaviors?.find((b) => b.type === "callback");
    if (text && callback) actions.push({ text, value: callback.value });
    else if (text) lines.push(text);
    element.columns?.forEach(visit);
    element.elements?.forEach(visit);
  }
  if (card.body) visit(card.body);
  else if (card.text) lines.push(card.text);
  return { text: lines.join("\n"), actions };
}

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
  const resources = new Map<string, Attachment>();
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
  function message(message_type: string, content: object, from: string, group: boolean) {
    return emit("im.message.receive_v1", {
      sender: {
        sender_id: { open_id: from },
        sender_type: "user",
        tenant_key: "tenant",
      },
      message: {
        message_id: `om_${randomUUID()}`,
        chat_id: group ? "oc_group" : from === feishu.ownerOpenId ? "oc_owner" : "oc_stranger",
        chat_type: group ? "group" : "p2p",
        message_type,
        create_time: String(Date.now()),
        content: JSON.stringify(content),
      },
    });
  }
  return {
    resources,
    sendMedia(bytes: Buffer, name?: string) {
      const key = (name ? "file_" : "img_") + randomUUID();
      resources.set(key, { type: name ? "file" : "image", bytes });
      return name
        ? message("file", { file_key: key, file_name: name }, feishu.ownerOpenId, false)
        : message("image", { image_key: key }, feishu.ownerOpenId, false);
    },
    menu(event_key: string, from = feishu.ownerOpenId) {
      return emit("application.bot.menu_v6", {
        event_key,
        operator: { operator_id: { open_id: from } },
      });
    },
    send(text: string, { from = feishu.ownerOpenId, group = false } = {}) {
      return message("text", { text }, from, group);
    },
    click(id: number, value: object, from = feishu.ownerOpenId) {
      return emit("card.action.trigger", {
        operator: { open_id: from, tenant_key: "tenant" },
        token: randomUUID(),
        action: { tag: "button", value },
        host: "im_message",
        context: { open_message_id: `om_${id}`, open_chat_id: "oc_owner" },
      });
    },
    close() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
    },
  };
}
