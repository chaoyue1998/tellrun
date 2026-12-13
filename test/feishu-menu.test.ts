import assert from "node:assert/strict";
import test from "node:test";
import { LarkChannel } from "@larksuite/channel";
import { Client, EventDispatcher } from "@larksuiteoapi/node-sdk";
import { pino } from "pino";
import type { Action } from "../src/core/choices.js";
import { commandMenu } from "../src/core/commands.js";
import { createState } from "../src/core/state.js";
import type { ChannelIdentity } from "../src/core/types.js";
import { replyButtons } from "../src/im/buttons.js";
import { feishuSdkLogger } from "../src/im/plugins/feishu/config.js";
import { createFeishuConnection } from "../src/im/plugins/feishu/connection.js";
import { feishuPlugin } from "../src/im/plugins/feishu/index.js";
import { configureFeishuMenu, feishuMenuEvent } from "../src/im/plugins/feishu/menu.js";

const config = {
  appId: "cli_test",
  appSecret: "test",
  ownerOpenId: "ou_owner",
  domain: "feishu",
} as const;

test("setup subscribes to menu clicks and writes a two-level Feishu command menu", async (t) => {
  const client = new Client({ ...config, logger: feishuSdkLogger });
  const { applicationConfig, applicationAbility } = client.application.v7;
  const subscribe = t.mock.method(applicationConfig, "patch", async () => ({ code: 0 }));
  const install = t.mock.method(applicationAbility, "patch", async () => ({ code: 0 }));
  await configureFeishuMenu(client);

  assert.deepEqual(subscribe.mock.calls[0]?.arguments[0], {
    path: { app_id: config.appId },
    data: { event: { subscription_type: "websocket", add_events: [feishuMenuEvent] } },
  });
  const request = install.mock.calls[0]?.arguments[0];
  assert.equal(request?.path.app_id, config.appId);
  const bot = request?.data?.bot;
  assert.ok(bot?.enable && bot.bot_menu_enable && bot.bot_menus);
  const groups = bot.bot_menus.filter((item) => !item.parent_menu_id);
  const commands = bot.bot_menus.filter((item) => item.parent_menu_id);
  assert.deepEqual(
    groups.map((item) => item.default_name),
    ["会话", "任务", "设置"],
  );
  assert.equal(new Set(bot.bot_menus.map((item) => item.menu_id)).size, bot.bot_menus.length);
  for (const group of groups) {
    assert.equal(group.menu_content_type, 3);
    const children = commands.filter((item) => item.parent_menu_id === group.menu_id);
    assert.ok(children.length > 0 && children.length <= 5);
  }
  assert.deepEqual(
    commands.map((item) => item.event_key),
    commandMenu({ choices: "buttons" }).map((item) => item.command),
  );
  for (const item of commands) assert.equal(item.menu_content_type, 2);

  subscribe.mock.mockImplementation(async () => ({ code: 210017 }));
  await assert.rejects(configureFeishuMenu(client), /subscription/);
  assert.equal(install.mock.callCount(), 1);
});

test("menu, card and text share one owner DM, even when a menu click arrives first", async (t) => {
  const register = t.mock.method(EventDispatcher.prototype, "register");
  const on = t.mock.method(LarkChannel.prototype, "on");
  const mode = t.mock.method(LarkChannel.prototype, "getChatMode", async (id: string) =>
    id === "oc_owner" ? "p2p" : "group",
  );
  const capabilities = feishuPlugin.capabilities;
  const state = createState({
    initialState: undefined,
    save() {},
    cwd: "/tmp",
    defaultAgent: "codex",
    availableAgents: ["codex"],
    agentLabel: (id) => id,
    permissionLabel: () => "default",
    capabilitiesFor: () => capabilities,
  });
  const accepted: { channel: ChannelIdentity; eventId: string; content: Action }[] = [];
  const connection = createFeishuConnection(config, {
    state,
    capabilities,
    logger: pino({ level: "silent" }),
    reportStatus() {},
    async handleMessage(message) {
      return state.accept(message, (row, content) => {
        accepted.push({ ...message, content });
        if (content.type === "command" && content.name === "list") {
          const list = state.openList(row.id, "session");
          assert.ok(list);
          state.fillSessions(row.id, list.id, 0, {
            sessions: [{ id: "session", label: "My session" }],
            nextCursor: null,
          });
        }
        return undefined;
      });
    },
  });
  t.after(() => connection.stop());

  const dispatcher = register.mock.calls.find((call) => feishuMenuEvent in call.arguments[0])?.this;
  assert.ok(dispatcher instanceof EventDispatcher);
  const handlers = on.mock.calls[0]?.arguments[0];
  assert.ok(handlers?.cardAction && handlers.message);
  const click = (
    id: string,
    key = "new",
    user: string = config.ownerOpenId,
    app: string = config.appId,
  ) =>
    dispatcher.invoke(
      {
        schema: "2.0",
        header: { event_type: feishuMenuEvent, event_id: id, app_id: app },
        event: { event_key: key, operator: { operator_id: { open_id: user } } },
      },
      { needCheck: false },
    );

  await click("wrong-user", "restart", "ou_other");
  await click("wrong-app", "new", config.ownerOpenId, "cli_other");
  await click("unknown-key", "new with arguments");
  await click("");
  await click("first");
  await click("first");
  await click("second", "list");
  assert.deepEqual(
    accepted.map((m) => m.eventId),
    ["menu:first", "menu:second"],
  );
  assert.deepEqual(accepted[0]?.content, { type: "command", name: "new", args: "" });

  const source = accepted[0]?.channel;
  assert.ok(source);
  const prompt = state.claimReply(source, "priority");
  assert.ok(prompt);
  const button = replyButtons(prompt)[0]?.[0];
  assert.ok(button);
  state.removeReply(prompt.id, "om_card");
  const card = {
    operator: { openId: config.ownerOpenId },
    messageId: "om_card",
    action: { tag: "button", value: { revision: "rev", data: button.data } },
  };
  await handlers.cardAction({ ...card, chatId: "oc_group" });
  await handlers.cardAction({ ...card, chatId: "oc_owner" });
  await handlers.cardAction({ ...card, chatId: "oc_owner" });
  await handlers.message({
    chatId: "oc_owner",
    chatType: "p2p",
    messageId: "om_text",
    senderId: config.ownerOpenId,
    content: "/help",
    rawContentType: "text",
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
  });
  assert.equal(mode.mock.callCount(), 2);
  assert.deepEqual(accepted[2]?.content, { type: "session", id: "session" });
  assert.deepEqual(
    accepted.map((m) => m.content.type),
    ["command", "command", "session", "command"],
  );
  for (const { channel } of accepted) {
    assert.equal(channel.chatId, config.ownerOpenId);
    assert.equal(state.channelId(channel), 1);
  }
  await connection.stop();
  await click("stopped");
  assert.equal(accepted.length, 4);
});
