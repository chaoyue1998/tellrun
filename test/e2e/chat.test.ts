import assert from "node:assert/strict";
import test from "node:test";
import { feishu } from "./feishu.js";
import { telegram, weixin } from "./messaging.js";
import { sandbox } from "./sandbox.js";

test("Feishu menu and private messages reach the same conversation", async (t) => {
  const { im, service } = await sandbox(t).start({ feishu: true });
  await im.feishuMenu("help");
  await im.expectReply("feishu", /\/agent/);
  await im.lark("检查库存", /Codex reply for 检查库存/);
  await im.feishuMenu("last");
  await im.expectReply("feishu", /Question[\s\S]*检查库存[\s\S]*Reply/);
  await service.stop();
  for (const reply of im.replies) assert.equal(reply.to, feishu.ownerOpenId);
});

test("WeChat ignores strangers and groups, remembers a conversation and ignores replayed messages after restart", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start();
  await im.wechat("陌生消息", { from: "other" });
  await im.wechat("群聊消息", { group: "group" });
  await im.wechat("项目代号海星", { id: 100 });
  await im.expectReply("weixin", /Codex reply for 项目代号海星/);
  await im.wx("/help", /\/agent/);
  await service.stop();
  const restarted = app.run(im.port);
  await im.wechat("项目代号海星", { id: 100 });
  await im.wx("上次我说了什么", /上一条消息是项目代号海星/);
  await restarted.stop();
  for (const reply of im.replies) {
    assert.equal(reply.to, weixin.ownerId);
    assert.doesNotMatch(reply.text, /陌生消息|群聊消息/);
  }
  assert.equal(im.replies.filter((r) => r.text.includes("Codex reply for 项目代号海星")).length, 1);
});

test("switching Telegram to Antigravity leaves WeChat on Codex and isolates replies", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.telegramText("stranger", 99);
  const menu = await im.tg("/agent", /Current/);
  await im.choose(menu, /Antigravity/, /Agent: Antigravity/);
  await Promise.all([
    im.tg("telegram task", /ACP reply for telegram task/),
    im.wx("wechat task", /Codex reply for wechat task/),
  ]);
  await service.stop();
  for (const reply of im.replies) {
    assert.equal(
      reply.to,
      reply.platform === "telegram" ? String(telegram.ownerId) : weixin.ownerId,
    );
    assert.doesNotMatch(
      reply.text,
      reply.platform === "telegram" ? /wechat task|stranger/ : /telegram task|stranger/,
    );
  }
});

test("a user can switch to the available agent after a CLI disappears", async (t) => {
  const { im, service } = await sandbox(t).start({ missingCodex: true });
  await im.wx("检查代码", /unavailable.*\/agent/);
  await im.wx("/agent agy", /Antigravity/);
  await im.wx("检查代码", /ACP reply for 检查代码/);
  await service.stop();
});

test("a Telegram photo can be returned intact and oversized files get a helpful error", async (t) => {
  const { im, service } = await sandbox(t).start();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "base64",
  );
  await im.photo(png, 21 * 1024 * 1024);
  await im.expectReply("telegram", /20 MB/);
  await im.photo(png);
  await t.waitFor(() => assert.deepEqual(im.replies.find((r) => r.photo)?.photo, png), {
    timeout: 8000,
  });
  await service.stop();
});

test("WeChat users can exit the numbered command menu and voice input cannot execute a command", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("/start", /新建会话/);
  await im.wx("0", /退出/);
  await im.wechat("/agent agy", { voice: true });
  await im.expectReply("weixin", /Codex reply for \/agent agy/);
  await im.wx("还是原来的助手吗", /Codex reply for 还是原来的助手吗/);
  await service.stop();
});

test("Telegram recovers from a polling conflict and delayed replies do not block WeChat", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.conflict();
  await im.tg("/help", /\/agent/);
  im.limitTelegram();
  await im.telegramText("需要重试");
  await im.wx("立即答复", /Codex reply for 立即答复/);
  await im.expectReply("telegram", /Codex reply for 需要重试/);
  await service.stop();
  const results = im.replies.filter((r) => r.text.includes("Codex reply"));
  assert.deepEqual(
    results.map((r) => r.platform),
    ["weixin", "telegram"],
  );
});
