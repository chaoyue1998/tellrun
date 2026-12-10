import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LarkChannel, type NormalizedMessage } from "@larksuiteoapi/node-sdk";
import { Api, GrammyError } from "grammy";
import { pino } from "pino";
import { createRelayService } from "../src/core/relay.js";
import { createState } from "../src/core/state.js";
import type { Agent } from "../src/core/types.js";
import { imPlugins } from "../src/im/registry.js";
import { startImPlugins } from "../src/im/runtime.js";

test("both IMs run tasks and deliver to the originating chat while Telegram is rate-limited", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const unexpected = () => assert.fail("unexpected SDK or agent operation");
  const pollingEnded = Promise.withResolvers<void>();
  const telegramLimited = Promise.withResolvers<void>();
  const telegramSent = Promise.withResolvers<void>();
  const feishuSent = Promise.withResolvers<void>();
  const feishuHandler =
    Promise.withResolvers<NonNullable<Parameters<LarkChannel["on"]>[0]["message"]>>();
  const telegramReplies: { chat: string; payload: string }[] = [];
  const feishuReplies: { chat: string; payload: string }[] = [];
  const prompts: string[] = [];

  t.mock.method(Api.prototype, "getMe", async () => ({
    id: 555,
    is_bot: true,
    first_name: "Fixture",
    username: "fixture_bot",
  }));
  t.mock.method(Api.prototype, "getWebhookInfo", async () => ({ url: "" }));
  for (const method of ["setMyCommands", "setChatMenuButton", "sendChatAction"] as const)
    t.mock.method(Api.prototype, method, async () => true);
  t.mock.method(Api.prototype, "getUpdates", async ({ offset }: { offset: number }) => {
    if (offset > 0) {
      await pollingEnded.promise;
      return [];
    }
    return [
      {
        update_id: 1,
        message: {
          message_id: 1,
          date: 1,
          text: "telegram task",
          chat: { type: "private", id: 44, first_name: "Owner" },
          from: { id: 44, is_bot: false, first_name: "Owner" },
        },
      },
    ];
  });
  t.mock.method(Api.prototype, "sendMessage", unexpected);
  t.mock.method(Api.prototype, "sendRichMessage", async (chat: string, message: unknown) => {
    telegramReplies.push({ chat, payload: JSON.stringify(message) });
    if (telegramReplies.length === 1) {
      telegramLimited.resolve();
      throw new GrammyError(
        "Too Many Requests",
        {
          ok: false,
          error_code: 429,
          description: "Too Many Requests",
          parameters: { retry_after: 60 },
        },
        "sendRichMessage",
        {},
      );
    }
    telegramSent.resolve();
    return { message_id: 10 };
  });
  t.mock.method(LarkChannel.prototype, "on", (handlers: Parameters<LarkChannel["on"]>[0]) => {
    assert.ok(handlers.message);
    feishuHandler.resolve(handlers.message);
    return () => {};
  });
  t.mock.method(LarkChannel.prototype, "connect", async () => {});
  t.mock.method(LarkChannel.prototype, "disconnect", async () => {});
  t.mock.method(LarkChannel.prototype, "send", async (chat: string, message: unknown) => {
    feishuReplies.push({ chat, payload: JSON.stringify(message) });
    feishuSent.resolve();
    return { messageId: "om_reply" };
  });

  const agent: Agent = {
    name: "Fixture",
    version: "test",
    permissionModes: [],
    async run({ prompt, taskId, onSession, onStarted }) {
      prompts.push(prompt);
      onSession(`session-${taskId}`);
      onStarted(`run-${taskId}`);
      return { status: "completed", text: `result for ${prompt}` };
    },
    readSession: async (_cwd, id) => ({ id, label: id }),
    disconnect() {},
    listSessions: unexpected,
    listDirectories: unexpected,
    createSession: unexpected,
    readLastResult: unexpected,
    listModels: unexpected,
    describeModel: unexpected,
    interrupt: unexpected,
    respond: unexpected,
    steer: unexpected,
  };
  let pendingReplies: number | undefined;
  const state = createState({
    cwd: process.cwd(),
    initialState: undefined,
    save(snapshot) {
      pendingReplies = snapshot.outbox.length;
    },
    defaultAgent: "fixture",
    availableAgents: ["fixture"],
    agentLabel: () => agent.name,
    permissionLabel: () => "default",
    capabilitiesFor: (id) => {
      const plugin = imPlugins.get(id);
      assert.ok(plugin);
      return plugin.capabilities;
    },
  });
  const relay = createRelayService({
    state,
    agents: {
      defaultId: "fixture",
      list: () => [{ id: "fixture", label: agent.name }],
      all: () => [agent],
      resolve: () => agent,
      has: (id) => id === "fixture",
      get: (id) => (id === "fixture" ? agent : undefined),
    },
    updates: { version: "test", check: unexpected, upgrade: unexpected },
    restart: undefined,
    imStatuses: () => runtime.statuses(),
  });
  const runtime = startImPlugins({
    plugins: imPlugins,
    config: {
      enabledIms: ["telegram", "feishu"],
      im: {
        telegram: { token: "555:test", ownerId: 44 },
        feishu: { appId: "cli_test", appSecret: "test", ownerOpenId: "ou_owner", domain: "feishu" },
      },
    },
    logger: pino({ level: "silent" }),
    state,
    relay,
    onReady() {},
  });
  const relayDone = relay.run();

  async function verifyDelivery() {
    await telegramLimited.promise;
    const receive = await feishuHandler.promise;
    const message: NormalizedMessage = {
      messageId: "om_request",
      chatId: "oc_owner",
      chatType: "p2p",
      senderId: "ou_owner",
      content: "feishu task",
      rawContentType: "text",
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: false,
      createTime: Date.now(),
    };
    await receive(message);
    await feishuSent.promise;
    assert.equal(telegramReplies.length, 1);
    assert.equal(
      state.replyRetryAt({ platform: "telegram", accountId: "555" }),
      Date.now() + 60_000,
    );
    t.mock.timers.tick(60_000);
    await telegramSent.promise;
    assert.deepEqual(prompts, ["telegram task", "feishu task"]);
    assert.deepEqual(
      telegramReplies.map((r) => r.chat),
      ["44", "44"],
    );
    assert.deepEqual(telegramReplies[1], telegramReplies[0]);
    assert.match(telegramReplies[0]?.payload ?? "", /result for telegram task/);
    assert.deepEqual(
      feishuReplies.map((r) => r.chat),
      ["oc_owner"],
    );
    assert.match(feishuReplies[0]?.payload ?? "", /result for feishu task/);
  }

  const deadline = new AbortController();
  try {
    await Promise.race([
      verifyDelivery(),
      runtime.done.then(() => assert.fail("IM runtime stopped before delivery")),
      relayDone.then(() => assert.fail("relay stopped before delivery")),
      delay(5_000, undefined, { signal: deadline.signal }).then(() =>
        assert.fail("delivery timed out"),
      ),
    ]);
  } finally {
    deadline.abort();
    runtime.stop();
    relay.stop();
    pollingEnded.resolve();
    await Promise.all([runtime.done, relayDone]);
  }
  assert.equal(pendingReplies, 0, "both successful SDK sends were acknowledged");
});
