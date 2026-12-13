import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { pino } from "pino";
import { createAgentRegistry } from "../src/agents/index.js";
import { buildConfigInput, configSchema } from "../src/config.js";
import type { Action } from "../src/core/choices.js";
import { commandMenu, commands } from "../src/core/commands.js";
import { createRelayService } from "../src/core/relay.js";
import { splitReply } from "../src/core/reply-text.js";
import { type State, stateSchema } from "../src/core/schema.js";
import { type CoreState, createState } from "../src/core/state.js";
import type { IncomingMessage } from "../src/core/types.js";
import type { ImReply } from "../src/im/plugin.js";
import { WeixinError } from "../src/im/plugins/weixin/api.js";
import {
  downloadWeixinAttachment,
  uploadWeixinAttachment,
  weixinAttachment,
} from "../src/im/plugins/weixin/attachments.js";
import { bindWeixin, checkWeixinBinding } from "../src/im/plugins/weixin/auth.js";
import { weixinSchema } from "../src/im/plugins/weixin/config.js";
import { createWeixinConnection } from "../src/im/plugins/weixin/connection.js";
import { formatWeixinMarkdown } from "../src/im/plugins/weixin/format.js";
import { weixinPlugin } from "../src/im/plugins/weixin/index.js";
import { readWeixinMessage, sendWeixinMessage } from "../src/im/plugins/weixin/messages.js";
import { createChildProcessEnv } from "../src/utils/cli.js";

const config = weixinSchema.parse({
  botId: "bot@im.bot",
  ownerId: "owner@im.wechat",
  token: "secret",
});
const channel = {
  platform: "weixin",
  accountId: config.botId,
  chatId: config.ownerId,
  userId: config.ownerId,
};
const reply: ImReply = {
  chatId: channel.chatId,
  text: "result",
  markdown: false,
  buttons: [],
  resendOnMissingEdit: false,
  attachment: undefined,
  messageId: undefined,
};

function persistentState(agent = "codex") {
  let saved: State | undefined;
  return () =>
    createState({
      cwd: process.cwd(),
      initialState: saved,
      capabilitiesFor: () => weixinPlugin.capabilities,
      save: (snapshot) => {
        saved = stateSchema.parse(snapshot);
      },
      defaultAgent: agent,
      availableAgents: [agent],
      agentLabel: (id) => id,
      permissionLabel: () => "default",
    });
}

function receive(item: object) {
  const message = readWeixinMessage(channel, {
    message_type: 1,
    message_id: randomUUID(),
    from_user_id: channel.userId,
    item_list: [item],
  });
  assert.ok(message);
  return message;
}

function startTask(state: CoreState) {
  const message = receive({ type: 1, text_item: { text: "task" } });
  state.accept({ ...message, replyContext: "context" }, (row) => {
    state.createTask(row, "task");
    return undefined;
  });
  const task = state.claimTask(channel, new Set());
  assert.ok(task);
  state.markRunning(task.id, "run");
  return task;
}

test("WeChat setup refreshes expired QR codes, redirects and submits a PIN only to the status endpoint", async (t) => {
  const requests: { url: URL; init: RequestInit }[] = [];
  const responses = [
    { qrcode: "old", qrcode_img_content: "qr1" },
    { status: "expired" },
    { qrcode: "new +/", qrcode_img_content: "qr2" },
    { status: "scaned_but_redirect", redirect_host: "ilinkai.wechat.com" },
    { status: "confirmed_but_need_verifycode" },
    {
      status: "confirmed",
      bot_token: config.token,
      ilink_bot_id: config.botId,
      ilink_user_id: config.ownerId,
      baseurl: config.baseUrl,
    },
  ];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    requests.push({ url, init });
    return Response.json(responses.shift());
  });
  const codes: string[] = [];
  assert.deepEqual(
    await bindWeixin(
      (value) => codes.push(value),
      async () => "001234",
    ),
    config,
  );
  assert.deepEqual(codes, ["qr1", "qr2"]);
  assert.deepEqual(JSON.parse(String(requests[0]?.init.body)), { local_token_list: [] });
  assert.equal(requests[0]?.url.searchParams.get("bot_type"), "3");
  assert.equal(requests[4]?.url.hostname, "ilinkai.wechat.com");
  assert.equal(requests[4]?.url.searchParams.get("qrcode"), "new +/");
  assert.equal(requests[4]?.url.searchParams.has("verify_code"), false);
  assert.equal(requests[5]?.url.searchParams.get("verify_code"), "001234");
  assert.ok(requests.every(({ init }) => !new Headers(init.headers).has("Authorization")));
});

test("WeChat config validates the API origin and keeps credentials out of agent processes", () => {
  const env = {
    CODEX_PATH: "codex",
    TELLRUN_IMS: "weixin",
    WEIXIN_BOT_ID: config.botId,
    WEIXIN_BOT_TOKEN: config.token,
    WEIXIN_OWNER_ID: config.ownerId,
  };
  assert.deepEqual(configSchema.parse(buildConfigInput({}, env)).im.weixin, config);
  assert.deepEqual(createChildProcessEnv(env), { CODEX_PATH: "codex" });
  for (const baseUrl of [
    "unknown",
    "http://ilinkai.weixin.qq.com",
    "https://ilinkai.weixin.qq.com.invalid",
    "https://attacker@ilinkai.weixin.qq.com",
  ])
    assert.equal(weixinSchema.safeParse({ ...config, baseUrl }).success, false);
  assert.equal(weixinSchema.safeParse({ ...config, ownerId: "" }).success, false);
});

test("WeChat accepts only owner DMs, preserves uint64 IDs and resumes with the saved cursor and reply context", async (t) => {
  const load = persistentState();
  const accepted: IncomingMessage[] = [];
  const quotes: IncomingMessage["content"][] = [];
  const polls: string[] = [];
  const headers: Headers[] = [];
  const sent: object[] = [];
  const incoming = {
    message_id: "id1",
    message_type: 1,
    message_state: 2,
    from_user_id: config.ownerId,
    to_user_id: config.botId,
    context_token: "first",
    item_list: [{ type: 1, text_item: { text: "/new hello" } }],
  };
  const batch = JSON.stringify({
    ret: 0,
    get_updates_buf: "next",
    msgs: [
      { ...incoming, from_user_id: "other" },
      { ...incoming, message_type: 2 },
      { ...incoming, group_id: "group" },
      { ...incoming, to_user_id: "other-bot" },
      incoming,
      {
        ...incoming,
        message_id: "id2",
        context_token: "latest",
        item_list: [{ type: 1, text_item: { text: "task" } }],
      },
      { ...incoming, message_id: "id2", context_token: "replayed" },
      {
        ...incoming,
        message_id: "id3",
        context_token: "",
        item_list: [{ type: 1, text_item: { text: "2" }, ref_msg: { svr_id: "id1" } }],
      },
    ],
  })
    .replaceAll('"id1"', "90071992547409920")
    .replaceAll('"id2"', "90071992547409921");
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    headers.push(new Headers(init.headers));
    const body = JSON.parse(String(init.body));
    if (url.pathname.endsWith("/sendmessage")) {
      sent.push(body.msg);
      return new Response('{"ret":0,"message_id":90071992547409923}');
    }
    polls.push(body.get_updates_buf);
    if (polls.length % 2 === 0) return new Response(null, { status: 401 });
    return new Response(batch);
  });
  for (let i = 0; i < 2; i++) {
    const state = load();
    const connection = createWeixinConnection(config, {
      state,
      capabilities: weixinPlugin.capabilities,
      logger: pino({ level: "silent" }),
      reportStatus() {},
      async handleMessage(message) {
        if (message.eventId === "id3") quotes.push(message.content);
        return state.accept(message, () => {
          accepted.push(message);
          return undefined;
        });
      },
    });
    await connection.initialize();
    if (i === 1) assert.equal(await connection.deliver(reply), "90071992547409923");
    await connection.start();
    await connection.stop();
    assert.deepEqual(state.pollingState(channel), { cursor: "next", replyContext: "latest" });
    assert.equal(
      state.pollingState({ ...channel, accountId: "unrelated" }).replyContext,
      undefined,
    );
    assert.deepEqual(connection.classifyDeliveryError?.(new WeixinError(429, 9), reply), {
      kind: "retry",
      code: 429,
      rateLimited: true,
      retryAfterSeconds: 9,
    });
  }
  assert.deepEqual(polls, ["", "next", "next", "next"]);
  assert.deepEqual(
    accepted.map(({ eventId }) => eventId),
    ["90071992547409920", "90071992547409921"],
  );
  assert.deepEqual(accepted[0]?.content, { type: "command", name: "new", args: "hello" });
  assert.deepEqual(accepted[1]?.content, { type: "text", text: "task" });
  assert.deepEqual(quotes[0], {
    type: "text",
    text: "2",
    replyToMessageId: "90071992547409920",
  });
  assert.ok(
    headers.every(
      (h) =>
        h.get("Authorization") === "Bearer secret" &&
        h.get("AuthorizationType") === "ilink_bot_token",
    ),
  );
  assert.partialDeepStrictEqual(sent[0], {
    context_token: "latest",
    to_user_id: config.ownerId,
    message_type: 2,
    message_state: 2,
  });
});

test("numbered model menus require the current receipt and send only one confirmation", () => {
  const state = persistentState()();
  state.accept(
    { channel, eventId: "start", content: { type: "command", name: "model", args: "" } },
    (row) => {
      const menu = state.openMenu(row.id, "model");
      assert.ok(menu);
      state.fillModels(
        row.id,
        menu.id,
        [
          {
            id: "m",
            label: "Model M",
            reasoningEfforts: [{ id: "high", label: "High" }],
            defaultReasoningEffort: "high",
          },
        ],
        undefined,
      );
      return undefined;
    },
  );
  const first = state.claimReply(channel, "priority");
  assert.ok(first);
  assert.match(first.text, /1\. Model M/);
  state.removeReply(first.id, "first");
  const select = (content: IncomingMessage["content"]) =>
    state.accept({ channel, content, eventId: randomUUID() }, (row, choice) => {
      assert.equal(choice.type, "model");
      return state.chooseOption(row.id, choice);
    });
  select({ type: "text", text: "1", replyToMessageId: "first" });
  const second = state.claimReply(channel, "priority");
  assert.ok(second);
  assert.match(second.text, /1\. high/);
  state.removeReply(second.id, "second");
  assert.equal(state.claimReply(channel, "priority"), undefined);
  select({ type: "text", text: "1", replyToMessageId: "second" });
  const confirmation = state.claimReply(channel, "priority");
  assert.ok(confirmation);
  assert.match(confirmation.text, /Model M · high/);
  state.removeReply(confirmation.id, "confirmation");
  assert.equal(state.claimReply(channel, "priority"), undefined);
  assert.match(select({ type: "text", text: "1", replyToMessageId: "second" }) ?? "", /失效/);
});

test("numbered directory selections are scoped to the displayed page", () => {
  const state = persistentState()();
  state.accept(
    { channel, eventId: "open", content: { type: "command", name: "cwd", args: "" } },
    (row) => {
      const menu = state.openList(row.id, "cwd");
      assert.ok(menu);
      state.fillDirectories(
        row.id,
        menu.id,
        Array.from({ length: 10 }, (_, index) => `/project-${index}`),
      );
      return undefined;
    },
  );
  function receivePage(id: string, pattern: RegExp) {
    const page = state.claimReply(channel, "priority");
    assert.ok(page);
    assert.match(page.text, pattern);
    state.removeReply(page.id, id);
  }
  receivePage("one", /引用本页回复 next/);
  const quote = (replyToMessageId: string, text: string): IncomingMessage => ({
    channel,
    eventId: randomUUID(),
    content: { type: "text", text, replyToMessageId },
  });
  state.accept(quote("one", "11"), () => assert.fail("wrong page"));
  receivePage("invalid", /序号无效/);
  state.accept(quote("one", "prev"), () => assert.fail("no previous page"));
  receivePage("invalid-page", /没有这一页/);
  state.accept(quote("one", "next"), (row, action) => {
    assert.equal(action.type, "page");
    assert.equal(action.kind, "cwd");
    state.turnListPage(row.id, action);
    return undefined;
  });
  receivePage("two", /1\. \/project-9\n引用本页回复 prev/);
  assert.match(state.accept(quote("one", "1"), () => assert.fail("stale page")) ?? "", /失效/);
  state.accept(quote("two", "1"), (_row, action) => {
    assert.deepEqual(action, {
      type: "command",
      name: "cwd",
      args: "/project-9",
      menuMessageId: "two",
    });
    return undefined;
  });
});

test("WeChat ignores late list results after reopening or leaving a menu", async () => {
  const { state, send, read } = await weixinMenu();
  await send("/menu");
  read();
  await send("0");
  read();
  const id = state.channelId(channel);
  assert.ok(id);
  const first = state.openList(id, "session");
  const second = state.openList(id, "session");
  assert.ok(first && second);
  const result = { sessions: [{ id: "session", label: "Late" }], nextCursor: null };
  state.fillSessions(id, first.id, 0, result);
  assert.equal(state.claimReply(channel, "priority"), undefined);
  await send("0");
  assert.match(read(), /已退出菜单/);
  state.fillSessions(id, second.id, 0, result);
  assert.equal(state.claimReply(channel, "priority"), undefined);
});

test("WeChat quoted replies target a single pending task and unquoted numbers cannot approve", () => {
  const state = persistentState()();
  const claimed = new Set<number>();
  const tasks = ["one", "two"].map((name) => {
    state.accept({ channel, eventId: name, content: { type: "text", text: name } }, (row) => {
      state.setSession(row.id, row.cwd, { id: name });
      state.createTask(row, name);
      return undefined;
    });
    const task = state.claimTask(channel, claimed);
    assert.ok(task);
    claimed.add(task.id);
    state.markRunning(task.id, name);
    const id = randomUUID();
    state.addInteraction(task.id, {
      id,
      text: name,
      kind: "approval",
      blocking: true,
      expiresAt: null,
      choices: [
        { id: "yes", label: "Allow" },
        { id: "no", label: "Deny" },
      ],
      questions: [],
    });
    const prompt = state.claimReply(channel, "priority");
    assert.ok(prompt);
    state.removeReply(prompt.id, name);
    return task;
  });
  const [first, second] = tasks;
  assert.ok(first && second);
  const send = (content: IncomingMessage["content"]) =>
    state.accept({ channel, content, eventId: randomUUID() }, (row, action) => {
      assert.equal(action.type, "text");
      return state.answerInteraction(row.id, action);
    });
  assert.match(send({ type: "text", text: "1" }) ?? "", /引用/);
  assert.equal(state.claimInteraction(first.id), undefined);
  assert.equal(state.claimInteraction(second.id), undefined);
  send({ type: "text", text: "2", replyToMessageId: "one" });
  assert.deepEqual(state.claimInteraction(first.id)?.answer, { decision: "no" });
  assert.equal(state.claimInteraction(second.id), undefined);
  send({ type: "text", text: "1", replyToMessageId: "two" });
  assert.deepEqual(state.claimInteraction(second.id)?.answer, { decision: "yes" });
});

test("WeChat image and file uploads round-trip through encrypted CDN references without bot authorization", async (t) => {
  const path = resolve("docs/assets/tellrun-icon.png");
  const original = readFileSync(path);
  const signal = new AbortController().signal;
  const requests: { url: URL; init: RequestInit }[] = [];
  let encrypted: Buffer | undefined;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    requests.push({ url, init });
    if (url.pathname.endsWith("/getuploadurl")) return Response.json({ upload_param: "upload+/" });
    if (url.pathname.endsWith("/upload")) {
      encrypted = Buffer.from(init.body as Uint8Array);
      return new Response(null, { headers: { "x-encrypted-param": "download+/" } });
    }
    return new Response(new Uint8Array(encrypted ?? []));
  });
  for (const kind of ["image", "file"] as const) {
    const item = await uploadWeixinAttachment(config, { kind, path, name: "图.png" }, signal);
    assert.notDeepEqual(encrypted, original);
    const attachment = weixinAttachment(item);
    assert.ok(attachment);
    assert.equal(attachment.kind, kind);
    const downloaded = await downloadWeixinAttachment(attachment, signal);
    const chunks: Uint8Array[] = [];
    for await (const chunk of downloaded) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), original);
  }
  assert.equal(requests[1]?.url.searchParams.get("encrypted_query_param"), "upload+/");
  assert.equal(requests[2]?.url.searchParams.get("encrypted_query_param"), "download+/");
  for (const { url, init } of requests.filter((row) => row.url.pathname.includes("/c2c/"))) {
    assert.equal(url.protocol, "https:");
    assert.equal(new Headers(init.headers).has("Authorization"), false);
  }
});

test("WeChat checks binding without consuming updates and distinguishes outages from expiry", async (t) => {
  const responses = [
    Response.json({ ret: 0 }),
    Response.json({ ret: 1, errcode: -14 }),
    new Response(null, { status: 403 }),
    new Response(null, { status: 503 }),
  ];
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    paths.push(url.pathname);
    return responses.shift();
  });
  for (const expected of ["valid", "expired", "expired", "unavailable"])
    assert.equal(await checkWeixinBinding(config), expected);
  assert.deepEqual(paths, Array(4).fill("/ilink/bot/getconfig"));
});

test("WeChat only accepts bare numbers for a single delivered ordinary menu", () => {
  const state = persistentState()();
  const number = () => receive({ type: 1, text_item: { text: "1" } });
  const voice = (text: string) => receive({ type: 3, voice_item: { text } });
  const blocked = () => state.accept(number(), () => assert.fail("ambiguous selection"));
  const handle = (message: IncomingMessage) => {
    let action: Action | undefined;
    state.accept(message, (_row, choice) => {
      action = choice;
      return undefined;
    });
    return action;
  };
  assert.deepEqual(handle(number()), { type: "text", text: "1" });
  const id = state.channelId(channel);
  assert.ok(id);
  const options = [{ id: "codex", label: "Codex" }];
  state.openMenu(id, "agent", options);
  assert.match(blocked() ?? "", /加载中/);
  const menu = state.claimReply(channel, "priority");
  assert.ok(menu);
  state.removeReply(menu.id, "agent");
  assert.deepEqual(handle(number()), {
    type: "command",
    name: "agent",
    args: "codex",
    menuMessageId: "agent",
  });
  for (const text of ["菜单", ...commands.map(({ zh }) => zh)])
    assert.deepEqual(handle(receive({ type: 1, text_item: { text } })), { type: "text", text });
  for (const text of ["1", "/restart", "/", "修复测试"])
    assert.deepEqual(handle(voice(text)), { type: "text", text, transcribed: true });
  assert.partialDeepStrictEqual(handle(voice(" ")), { type: "unsupported" });
  state.openMenu(id, "permissions", [{ id: "full", label: "Full" }]);
  assert.match(blocked() ?? "", /引用/);
  state.setSession(id, process.cwd(), null);
  state.openMenu(id, "permissions", [{ id: "full", label: "Full" }]);
  assert.match(blocked() ?? "", /引用/);
});

test("WeChat releases numbers when a menu cannot be delivered", async () => {
  const { state, send } = await weixinMenu();
  await send("/menu");
  const menu = state.claimReply(channel, "priority");
  assert.ok(menu);
  state.removeReply(menu.id);
  await send("1");
  assert.equal(state.activeTasks(channel)[0]?.prompt, "1");
});

test("WeChat matches a full quoted approval when send returned no ID and rejects incomplete quotes", async (t) => {
  const state = persistentState()();
  const task = startTask(state);
  state.addInteraction(task.id, {
    id: randomUUID(),
    text: "Run tests?\n".repeat(200),
    kind: "approval",
    blocking: true,
    expiresAt: null,
    choices: [{ id: "allow", label: "Run" }],
    questions: [],
  });
  const first = state.claimReply(channel, "priority");
  assert.ok(first && !first.promptEnd);
  state.removeReply(first.id, "first");
  const early = receive({ type: 1, text_item: { text: "1" }, ref_msg: { svr_id: "first" } });
  assert.match(state.accept(early, () => assert.fail("options not delivered")) ?? "", /引用/);
  assert.equal(state.claimInteraction(task.id), undefined);
  const prompt = state.claimReply(channel, "priority");
  assert.ok(prompt);
  assert.equal(prompt.promptEnd, true);
  t.mock.method(globalThis, "fetch", async () => Response.json({ ret: 0, errmsg: "" }));
  const localId = await sendWeixinMessage(
    config,
    { ...reply, text: prompt.text },
    "context",
    new AbortController().signal,
  );
  state.removeReply(prompt.id, localId);
  const quote = (text?: string) =>
    receive({
      type: 1,
      text_item: { text: "1" },
      ref_msg:
        text === undefined ? {} : { svr_id: "unknown", message_item: { text_item: { text } } },
    });
  const blocked = () => assert.fail("must not submit");
  for (const message of [
    quote(),
    quote(prompt.text.slice(4)),
    receive({ type: 1, text_item: { text: "1" } }),
  ]) {
    assert.match(state.accept(message, blocked) ?? "", /引用/);
    assert.equal(state.claimInteraction(task.id), undefined);
  }
  state.accept(quote(prompt.text), (row, action) => {
    assert.equal(action.type, "text");
    assert.equal(action.replyToMessageId, localId);
    return state.answerInteraction(row.id, action);
  });
  assert.deepEqual(state.claimInteraction(task.id)?.answer, { decision: "allow" });
  assert.match(state.accept(quote(prompt.text), blocked) ?? "", /失效/);
});

test("WeChat keeps Markdown readable and preserves code and diff signs on every page", () => {
  assert.equal(
    formatWeixinMarkdown(
      "## **结果**\n- `a_b` [详情](https://example.org)\n~~~js\n# **no changes**\n~~~",
    ),
    "【结果】\n• a_b 详情 (https://example.org)\n── js\n# **no changes**\n──",
  );
  const changes = "- **old**\n+ **new** 🧪\n".repeat(350);
  const pages = splitReply(`\`\`\`diff\n${changes}\`\`\``, "Task #1\n\n", 2000, true);
  assert.ok(pages.length > 2);
  const raw = pages.map((page, index) => {
    const formatted = formatWeixinMarkdown(page);
    assert.ok(formatted.length <= 2000);
    assert.ok(formatted.startsWith(`Task #1\n\n(${index + 1}/${pages.length})\n\n── diff\n`));
    assert.ok(formatted.endsWith("\n──"));
    return formatted.split("── diff\n")[1]?.slice(0, -2);
  });
  assert.equal(raw.join(""), changes);
});

test("WeChat starts typing for an active task and cancels when waiting for approval", {
  timeout: 4000,
}, async (t) => {
  const state = persistentState()();
  const task = startTask(state);
  const calls: { path: string; body: object }[] = [];
  const cancelled = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.pathname.endsWith("getupdates")) {
      await cancelled.promise;
      return new Response(null, { status: 401 });
    }
    calls.push({ path: url.pathname, body });
    if (url.pathname.endsWith("getconfig")) return Response.json({ typing_ticket: "ticket" });
    if (body.status === 1)
      state.addInteraction(task.id, {
        id: randomUUID(),
        text: "OK?",
        kind: "approval",
        choices: [{ id: "yes", label: "yes" }],
        blocking: true,
        expiresAt: null,
        questions: [],
      });
    if (body.status === 2) cancelled.resolve();
    return new Response(null, { status: 204 });
  });
  const connection = createWeixinConnection(config, {
    state,
    capabilities: weixinPlugin.capabilities,
    logger: pino({ level: "silent" }),
    reportStatus() {},
    async handleMessage() {
      return undefined;
    },
  });
  t.after(() => {
    cancelled.resolve();
    return connection.stop();
  });
  await connection.start();
  const target = { ilink_user_id: config.ownerId };
  assert.equal(calls.length, 3);
  assert.partialDeepStrictEqual(calls, [
    { path: "/ilink/bot/getconfig", body: { ...target, context_token: "context" } },
    { path: "/ilink/bot/sendtyping", body: { ...target, typing_ticket: "ticket", status: 1 } },
    { path: "/ilink/bot/sendtyping", body: { ...target, typing_ticket: "ticket", status: 2 } },
  ]);
});

test("WeChat resumes polling after a transient error and releases the pause on rebind", async (t) => {
  const load = persistentState();
  const statuses: string[] = [];
  const connect = (state: CoreState) =>
    createWeixinConnection(config, {
      state,
      capabilities: weixinPlugin.capabilities,
      logger: pino({ level: "silent" }),
      reportStatus(status) {
        statuses.push(status);
      },
      async handleMessage() {
        return undefined;
      },
    });
  const state = load();
  state.accept(receive({ type: 1, text_item: { text: "/help" } }), () => "help");
  const queued = state.claimReply(channel, "priority");
  assert.ok(queued);
  const old = connect(state);
  const expired = old.classifyDeliveryError?.(new WeixinError(-14), reply);
  assert.equal(expired?.kind, "retry");
  assert.equal(old.canDeliver?.(), false);
  state.retryReply(queued.id, expired.retryAfterSeconds ?? 60);
  await old.stop();
  const restored = load();
  const fresh = connect(restored);
  assert.equal(fresh.canDeliver?.(), true);
  assert.equal(restored.claimReply(channel, "priority")?.id, queued.id);
  const responses = [
    new Response(null, { status: 503, headers: { "retry-after": "0.01" } }),
    Response.json({ ret: 0, get_updates_buf: "fresh", msgs: [{}] }),
    new Response(null, { status: 401 }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  await fresh.start();
  assert.deepEqual(statuses, ["reconnecting", "reconnecting", "online", "stopped"]);
  assert.equal(restored.pollingState(channel).cursor, "fresh");
});

async function weixinMenu() {
  const state = persistentState("agy")();
  const agents = await createAgentRegistry({
    defaultAgent: "agy",
    agents: { agy: { path: process.execPath } },
    enabledIms: ["weixin"],
    im: {},
  });
  let restarts = 0;
  let updates = 0;
  const relay = createRelayService({
    state,
    agents,
    imStatuses: () => [],
    restart: () => {
      restarts++;
    },
    updates: {
      version: "test",
      check: () => assert.fail("unexpected update check"),
      async upgrade() {
        updates++;
        return { status: "up-to-date", current: "test" };
      },
    },
  });
  function send(text: string, quote?: string, quotedText?: string) {
    return relay.handleMessage(
      receive({
        type: 1,
        text_item: { text },
        ...(quote && {
          ref_msg: { svr_id: quote, message_item: { text_item: { text: quotedText } } },
        }),
      }),
    );
  }
  function read(id: string = randomUUID()) {
    const reply = state.claimReply(channel, "priority");
    assert.ok(reply);
    state.removeReply(reply.id, id);
    return reply.text;
  }
  return { state, send, read, restarts: () => restarts, updates: () => updates };
}

test("WeChat command menu uses the native menu registry, closes before a submenu and exits with 0", async () => {
  const { state, send, read } = await weixinMenu();
  await send("/");
  const menu = read("root");
  assert.deepEqual(
    Array.from(menu.matchAll(/^\d+\. \/(\w+)/gmu), (match) => match[1]),
    commandMenu({ choices: "buttons" }).map((item) => item.command),
  );
  assert.match(menu, /【会话】[\s\S]*【任务】[\s\S]*【设置】/);
  assert.match(menu, /5\. \/agent/);
  await send("5");
  assert.match(read("agent"), /1\. ✓ Antigravity/);
  await send("1");
  assert.match(read(), /✓ Agent/);
  await send("/menu");
  assert.equal(read("second"), menu);
  await send("1", "root", menu);
  assert.match(read(), /失效/);
  await send("0");
  assert.match(read(), /已退出菜单/);
  await send("1");
  assert.equal(state.activeTasks(channel)[0]?.prompt, "1");
});

test("WeChat routes ordinary text to the agent and keeps approvals separate from menus", async () => {
  const { state, send, read } = await weixinMenu();
  await send("模型");
  const task = state.claimTask(channel, new Set());
  assert.equal(task?.prompt, "模型");
  state.markRunning(task.id, "run");
  state.addInteraction(task.id, {
    id: randomUUID(),
    kind: "approval",
    text: "Approve?",
    choices: [{ id: "yes", label: "OK" }],
    questions: [],
    blocking: true,
    expiresAt: null,
  });
  read("approval");
  await send("/permissions");
  assert.match(read(), /Permissions/);
  await send("/menu");
  read("commands");
  await send("1");
  assert.match(read(), /引用/);
  assert.equal(state.claimInteraction(task.id), undefined);
  await send("14", "commands");
  assert.match(read(), /\/help/);
  await send("1", "approval");
  assert.deepEqual(state.claimInteraction(task.id)?.answer, { decision: "yes" });
});

test("WeChat rejects selections from an expired command menu", async (t) => {
  const { send, read, restarts } = await weixinMenu();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await send("/menu");
  read("menu");
  t.mock.timers.tick(600_001);
  await send("13", "menu");
  assert.match(read(), /失效/);
  assert.equal(restarts(), 0);
});

for (const source of ["slash commands", "the numbered menu"]) {
  test(`WeChat runs restart, update and interrupt directly from ${source}`, async () => {
    const { state, send, read, restarts, updates } = await weixinMenu();
    async function invoke(command: string, number: string) {
      if (source === "slash commands") return send(command);
      await send("/start");
      assert.ok(read().includes(`${number}. ${command} `));
      return send(number);
    }

    await invoke("/restart", "13");
    assert.equal(restarts(), 1);
    assert.match(read(), /Tellrun restarted/);

    await invoke("/update", "12");
    assert.equal(updates(), 1);
    assert.match(read(), /Checking for Tellrun updates/);
    assert.match(read(), /already up to date/);

    const task = startTask(state);
    await invoke("/update", "12");
    assert.match(read(), /Wait for all tasks/);
    assert.equal(updates(), 1);
    await invoke("/interrupt", "9");
    assert.ok(read().includes(`Interrupt requested for task #${task.id}`));
    assert.equal(state.activeTasks(channel)[0]?.status, "cancelling");
    assert.equal(state.claimReply(channel, "priority"), undefined);
  });
}
