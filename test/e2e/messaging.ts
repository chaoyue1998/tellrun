import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { buffer, text } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { feishuEvents } from "./feishu.js";

export const weixin = { botId: "wx-bot", ownerId: "wx-owner", token: "wx-test-token" };
export const telegram = { token: "555:tg-test-token", ownerId: 44 };
type Platform = "weixin" | "telegram" | "feishu";
type Button = { text: string; callback_data: string };
type Reply = {
  platform: Platform;
  to: string;
  text: string;
  id: number;
  buttons?: Button[];
  photo?: Buffer;
};

export async function startMessaging(t: TestContext) {
  const replies: Reply[] = [];
  const polls = new Map<Platform, ServerResponse>();
  const photos = new Map<string, Buffer>();
  let sequence = 0;
  let rateLimited = false;
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    const path = request.url?.split("?")[0];
    const prefix = `/bot${telegram.token}/`;
    const id = 1000 + replies.length;
    const ok = (result: unknown) => response.end(JSON.stringify({ ok: true, result }));
    if (path === "/-/package/tellrun/dist-tags") return response.end('{"latest":"0.0.1"}');
    if (path?.startsWith(`/file${prefix}`))
      return response.end(photos.get(path.split("/").at(-1) ?? ""));
    if (path === `${prefix}sendPhoto` || path === `${prefix}sendDocument`) {
      const form = await new Response(new Uint8Array(await buffer(request)), {
        headers: { "content-type": request.headers["content-type"] ?? "" },
      }).formData();
      const media = form.get("photo") ?? form.get("document");
      const file = typeof media === "string" ? form.get(media.replace("attach://", "")) : media;
      assert.ok(file instanceof File);
      replies.push({
        platform: "telegram",
        id,
        to: String(form.get("chat_id")),
        text: String(form.get("caption") ?? ""),
        photo: Buffer.from(await file.arrayBuffer()),
      });
      return ok({ message_id: id });
    }
    const body = JSON.parse((await text(request)) || "{}");
    if (path?.startsWith("/ilink/bot/")) {
      if (request.headers.authorization !== `Bearer ${weixin.token}`)
        return response.writeHead(401).end();
      switch (path) {
        case "/ilink/bot/getupdates":
          polls.set("weixin", response);
          return;
        case "/ilink/bot/getconfig":
          return response.end('{"ret":0}');
        case "/ilink/bot/sendmessage":
          replies.push({
            platform: "weixin",
            id,
            to: body.msg.to_user_id,
            text: body.msg.item_list[0].text_item.text,
          });
          return response.end(JSON.stringify({ ret: 0, message_id: id }));
      }
    }
    if (path?.startsWith(prefix)) {
      switch (path.slice(prefix.length)) {
        case "getMe":
          return ok({ id: 555, is_bot: true, first_name: "Test", username: "test_bot" });
        case "getWebhookInfo":
          return ok({ url: "" });
        case "setMyCommands":
        case "setChatMenuButton":
        case "answerCallbackQuery":
        case "sendChatAction":
          return ok(true);
        case "getUpdates":
          polls.set("telegram", response);
          return;
        case "getFile":
          return ok({ file_id: body.file_id, file_path: `photos/${body.file_id}` });
        case "sendMessage":
        case "sendRichMessage":
        case "editMessageText": {
          if (rateLimited) {
            rateLimited = false;
            return response.writeHead(429).end(
              JSON.stringify({
                ok: false,
                error_code: 429,
                description: "Too Many Requests",
                parameters: { retry_after: 1 },
              }),
            );
          }
          const messageId = body.message_id ?? id;
          replies.push({
            platform: "telegram",
            id: messageId,
            to: String(body.chat_id),
            text: body.text ?? body.rich_message.markdown,
            buttons: body.reply_markup?.inline_keyboard.flat(),
          });
          return ok({ message_id: messageId });
        }
      }
    }
    switch (path) {
      case "/open-apis/auth/v3/tenant_access_token/internal":
        return response.end(
          JSON.stringify({ code: 0, tenant_access_token: "test-tenant", expire: 7200 }),
        );
      case "/open-apis/bot/v3/info":
      case "/open-apis/bot/v3/info/":
        return response.end(
          JSON.stringify({
            code: 0,
            msg: "ok",
            bot: {
              open_id: "ou_bot",
              app_name: "Test",
              activate_status: 2,
              app_id: "cli_1111111111111111",
            },
            data: { bot: { open_id: "ou_bot", app_name: "Test", activate_status: 2 } },
          }),
        );
      case "/callback/ws/endpoint":
        return response.end(
          JSON.stringify({
            code: 0,
            data: {
              URL: `ws://127.0.0.1:${port}/?ws=1&device_id=local&service_id=1`,
              ClientConfig: {
                PingInterval: 30,
                ReconnectCount: 1,
                ReconnectInterval: 1,
                ReconnectNonce: 1,
              },
            },
          }),
        );
      case "/open-apis/im/v1/messages": {
        const card = JSON.parse(body.content);
        const element = card.body?.elements[0];
        replies.push({
          platform: "feishu",
          id,
          to: body.receive_id,
          text: element?.content ?? element?.text?.content ?? card.text,
        });
        return response.end(JSON.stringify({ code: 0, data: { message_id: `om_${id}` } }));
      }
      default:
        response.writeHead(404).end();
        assert.fail(`Unexpected request: ${path}`);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  const feishu = feishuEvents(t, server);

  async function poll(platform: Platform) {
    const current = await t.waitFor(
      () => {
        const response = polls.get(platform);
        assert.ok(response && !response.destroyed, `Waiting for ${platform} polling`);
        return response;
      },
      { timeout: 8000 },
    );
    polls.delete(platform);
    return current;
  }

  function expectReply(platform: Platform, pattern: RegExp, from = 0) {
    return t.waitFor(
      () => {
        const reply = replies
          .slice(from)
          .find((r) => r.platform === platform && pattern.test(r.text));
        assert.ok(
          reply,
          `Expected ${platform} ${pattern}, received ${JSON.stringify(replies.slice(from))}`,
        );
        return reply;
      },
      { timeout: 8000 },
    );
  }

  async function wechat(
    message: string,
    options: { quote?: Reply; from?: string; group?: string; id?: number; voice?: boolean } = {},
  ) {
    const id = options.id ?? ++sequence;
    const item = options.voice
      ? { type: 3, voice_item: { text: message } }
      : { type: 1, text_item: { text: message } };
    const msg = {
      message_id: id,
      message_type: 1,
      from_user_id: options.from ?? weixin.ownerId,
      group_id: options.group,
      context_token: `context-${id}`,
      item_list: [{ ...item, ref_msg: options.quote ? { svr_id: options.quote.id } : undefined }],
    };
    (await poll("weixin")).end(JSON.stringify({ get_updates_buf: String(id), msgs: [msg] }));
  }
  async function telegramUpdate(update: object) {
    (await poll("telegram")).end(
      JSON.stringify({ ok: true, result: [{ update_id: ++sequence, ...update }] }),
    );
  }
  const user = { id: telegram.ownerId, is_bot: false, first_name: "Owner" };
  const chat = { id: telegram.ownerId, type: "private", first_name: "Owner" };
  async function telegramText(text: string, from = telegram.ownerId) {
    const command = text.match(/^\/\w+/u)?.[0];
    await telegramUpdate({
      message: {
        message_id: sequence + 1,
        date: Math.floor(Date.now() / 1000),
        text,
        from: { ...user, id: from },
        chat: { ...chat, id: from },
        entities: command ? [{ type: "bot_command", offset: 0, length: command.length }] : [],
      },
    });
  }
  function conversation(platform: Platform, send: (text: string) => Promise<void>) {
    return async (text: string, expected: RegExp) => {
      const from = replies.length;
      await send(text);
      return expectReply(platform, expected, from);
    };
  }
  return {
    port: address.port,
    replies,
    expectReply,
    wechat,
    telegramText,
    wx: conversation("weixin", wechat),
    tg: conversation("telegram", telegramText),
    lark: conversation("feishu", feishu.send),
    feishuMenu: feishu.menu,
    async choose(menu: Reply, label: RegExp, expected: RegExp) {
      const from = replies.length;
      if (menu.platform === "telegram") {
        const button = menu.buttons?.find((b) => label.test(b.text));
        assert.ok(button, `Missing ${label} in ${JSON.stringify(menu.buttons)}`);
        await telegramUpdate({
          callback_query: {
            id: String(sequence + 1),
            from: user,
            chat_instance: "test",
            message: { message_id: menu.id, chat, date: 1, text: menu.text },
            data: button.callback_data,
          },
        });
      } else {
        const option = menu.text
          .split("\n")
          .find((line) => /^\d+\./u.test(line) && label.test(line))
          ?.split(".")[0];
        assert.ok(option, `Missing ${label} in ${menu.text}`);
        await wechat(option, { quote: menu });
      }
      return expectReply(menu.platform, expected, from);
    },
    async photo(bytes: Buffer, size = bytes.length) {
      const file_id = "sample.png";
      photos.set(file_id, bytes);
      await telegramUpdate({
        message: {
          message_id: sequence + 1,
          date: 1,
          from: user,
          chat,
          caption: "请复制这张图",
          photo: [{ file_id, file_size: size, width: 1, height: 1 }],
        },
      });
    },
    async conflict() {
      (await poll("telegram")).writeHead(409).end(
        JSON.stringify({
          ok: false,
          error_code: 409,
          description: "Conflict: another getUpdates request",
        }),
      );
    },
    limitTelegram() {
      rateLimited = true;
    },
    async close() {
      feishu.close();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    },
  };
}
