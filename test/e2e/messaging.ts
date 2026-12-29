import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { buffer, text } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { feishuEvents, readCard } from "./feishu.js";
import { type Attachment, multipart, wechatMedia } from "./media.js";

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
  actions?: { text: string; value: object }[];
  attachment?: Attachment;
};

export async function startMessaging(t: TestContext) {
  const replies: Reply[] = [];
  const polls = new Map<Platform, ServerResponse>();
  const files = new Map<string, Buffer>();
  const cdn = wechatMedia();
  let sequence = 0;
  let responseId = 1000;
  let rateLimited = 0;
  let withheldText: RegExp | undefined;
  type UploadFailure = "rate-limit" | "withhold-receipt" | "forbidden";
  let nextUpload: UploadFailure | undefined;
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    const prefix = `/bot${telegram.token}/`;
    const id = responseId++;
    const ok = (result: unknown) => response.end(JSON.stringify({ ok: true, result }));
    const retryLater = () =>
      response.writeHead(429).end(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: "Too Many Requests",
          parameters: { retry_after: 1 },
        }),
      );
    if (path === "/-/package/tellrun/dist-tags") return response.end('{"latest":"0.0.1"}');
    if (path.startsWith(`/file${prefix}`))
      return response.end(files.get(path.split("/").at(-1) ?? ""));
    if (path === "/c2c/download") {
      response.setHeader("content-type", "application/octet-stream");
      return response.end(cdn.download(url.searchParams.get("encrypted_query_param") ?? ""));
    }
    if (path === "/c2c/upload") {
      response.setHeader("x-encrypted-param", cdn.upload(await buffer(request)));
      return response.end();
    }
    const resource = path.match(/^\/open-apis\/im\/v1\/messages\/[^/]+\/resources\/(.+)$/);
    if (resource) {
      const source = feishu.resources.get(resource[1] ?? "");
      assert.ok(source);
      response.setHeader(
        "content-type",
        source.type === "image" ? "image/png" : "application/octet-stream",
      );
      return response.end(source.bytes);
    }
    if (path === "/open-apis/im/v1/images" || path === "/open-apis/im/v1/files") {
      const type = path.endsWith("images") ? "image" : "file";
      const file = (await multipart(request)).get(type);
      assert.ok(file instanceof File);
      const key = randomUUID();
      feishu.resources.set(key, { type, bytes: Buffer.from(await file.arrayBuffer()) });
      return response.end(JSON.stringify({ code: 0, data: { [`${type}_key`]: key } }));
    }
    if (path === `${prefix}sendPhoto` || path === `${prefix}sendDocument`) {
      const form = await multipart(request);
      const fault = nextUpload;
      nextUpload = undefined;
      if (fault === "rate-limit") return retryLater();
      if (fault === "forbidden")
        return response.writeHead(403).end(
          JSON.stringify({
            ok: false,
            error_code: 403,
            description: "Forbidden: bot was blocked by the user",
          }),
        );
      const media = form.get("photo") ?? form.get("document");
      const file = typeof media === "string" ? form.get(media.replace("attach://", "")) : media;
      assert.ok(file instanceof File);
      replies.push({
        platform: "telegram",
        id,
        to: String(form.get("chat_id")),
        text: String(form.get("caption") ?? ""),
        attachment: {
          type: form.has("photo") ? "image" : "file",
          bytes: Buffer.from(await file.arrayBuffer()),
        },
      });
      if (fault === "withhold-receipt") return;
      return ok({ message_id: id });
    }
    const body = JSON.parse((await text(request)) || "{}");
    if (path.startsWith("/ilink/bot/")) {
      if (request.headers.authorization !== `Bearer ${weixin.token}`)
        return response.writeHead(401).end();
      switch (path) {
        case "/ilink/bot/getupdates":
          polls.set("weixin", response);
          return;
        case "/ilink/bot/getconfig":
          return response.end('{"ret":0}');
        case "/ilink/bot/getuploadurl":
          return response.end(JSON.stringify({ ret: 0, upload_param: randomUUID() }));
        case "/ilink/bot/sendmessage": {
          const item = body.msg.item_list[0];
          const media = item.image_item?.media ?? item.file_item?.media;
          replies.push({
            platform: "weixin",
            id,
            to: body.msg.to_user_id,
            text: item.text_item?.text ?? "",
            ...(media && { attachment: cdn.receive(item.image_item ? "image" : "file", media) }),
          });
          if (withheldText?.test(item.text_item?.text ?? "")) {
            withheldText = undefined;
            return;
          }
          return response.end(JSON.stringify({ ret: 0, message_id: id }));
        }
      }
    }
    if (path.startsWith(prefix)) {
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
          if (rateLimited > 0) {
            rateLimited--;
            return retryLater();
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
    const edit = path.match(/^\/open-apis\/im\/v1\/messages\/om_(\d+)$/);
    if (edit) {
      const original = replies.find((r) => r.platform === "feishu" && r.id === Number(edit[1]));
      assert.ok(original);
      replies.push({ ...original, ...readCard(JSON.parse(body.content)) });
      return response.end(JSON.stringify({ code: 0, data: {} }));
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
        const content = JSON.parse(body.content);
        const key = content.image_key ?? content.file_key;
        const attachment = feishu.resources.get(key);
        if (key) assert.ok(attachment);
        replies.push({
          platform: "feishu",
          id,
          to: body.receive_id,
          ...(attachment ? { text: "", attachment } : readCard(content)),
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
          `Expected ${platform} ${pattern}, received ${JSON.stringify(replies.slice(from).map((r) => r.text))}`,
        );
        return reply;
      },
      { timeout: 8000 },
    );
  }

  async function wechat(
    message: string,
    options: {
      quote?: Reply;
      from?: string;
      group?: string;
      id?: number;
      voice?: boolean;
      media?: object;
    } = {},
  ) {
    const id = options.id ?? ++sequence;
    const item =
      options.media ??
      (options.voice
        ? { type: 3, voice_item: { text: message } }
        : { type: 1, text_item: { text: message } });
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
  function clickFeishu(menu: Reply, label: RegExp, from?: string) {
    const action = menu.actions?.find((a) => label.test(a.text));
    assert.ok(action, `Missing ${label} in ${JSON.stringify(menu.actions)}`);
    return feishu.click(menu.id, action.value, from);
  }
  return {
    port: address.port,
    replies,
    expectReply,
    expectAttachment(platform: Platform) {
      return t.waitFor(
        () => {
          const reply = replies.find((r) => r.platform === platform && r.attachment);
          assert.ok(reply, `Waiting for ${platform} attachment`);
          return reply;
        },
        { timeout: 10000 },
      );
    },
    wechat,
    wechatMedia: (bytes: Buffer, name?: string) => wechat("", { media: cdn.send(bytes, name) }),
    feishuMedia: feishu.sendMedia,
    telegramText,
    wx: conversation("weixin", wechat),
    tg: conversation("telegram", telegramText),
    lark: conversation("feishu", feishu.send),
    feishuMenu: feishu.menu,
    feishuText: feishu.send,
    clickFeishu,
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
      } else if (menu.platform === "feishu") {
        await clickFeishu(menu, label);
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
    async telegramMedia(bytes: Buffer, name?: string, size = bytes.length) {
      const file_id = randomUUID();
      files.set(file_id, bytes);
      await telegramUpdate({
        message: {
          message_id: sequence + 1,
          date: 1,
          from: user,
          chat,
          caption: name ? "请校验文件" : "请复制这张图",
          ...(name
            ? {
                document: {
                  file_id,
                  file_size: size,
                  file_name: name,
                  mime_type: "application/octet-stream",
                },
              }
            : { photo: [{ file_id, file_size: size, width: 1, height: 1 }] }),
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
    limitTelegram(times = 1) {
      rateLimited = times;
    },
    withholdWechatReceipt(pattern: RegExp) {
      withheldText = pattern;
    },
    failNextUpload(fault: UploadFailure) {
      nextUpload = fault;
    },
    async disconnect(platform: "telegram" | "weixin") {
      (await poll(platform)).destroy();
    },
    async expireWeChat() {
      (await poll("weixin")).end(
        JSON.stringify({ ret: -1, errcode: -14, errmsg: "Session expired" }),
      );
    },
    async close() {
      feishu.close();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    },
  };
}
