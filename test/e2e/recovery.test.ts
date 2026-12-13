import assert from "node:assert/strict";
import test from "node:test";
import { png, secondPng } from "./media.js";
import { telegram, weixin } from "./messaging.js";
import { sandbox } from "./sandbox.js";

test("a dropped WeChat poll reconnects with the same conversation and ignores a replay", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wechat("会议改期", { id: 123 });
  await im.expectReply("weixin", /Codex reply for 会议改期/);
  await im.disconnect("weixin");
  await im.tg("同步日历", /Codex reply for 同步日历/);
  await im.wechat("会议改期", { id: 123 });
  await im.wx("上次我说了什么", /上一条消息是会议改期/);
  await im.tg("/status", /WeChat.*online/);
  await service.stop();
  assert.equal(im.replies.filter((r) => r.text.includes("Codex reply for 会议改期")).length, 1);
});

test("expired WeChat login gives rebind instructions on Telegram without exposing credentials", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.expireWeChat();
  await t.waitFor(
    async () => {
      const status = await im.tg("/status", /Telegram: online/);
      assert.match(status.text, /WeChat.*expired.*tellrun setup/i);
    },
    { timeout: 8000, interval: 200 },
  );
  await im.tg("继续工作", /Codex reply for 继续工作/);
  await service.stop();
  for (const { text } of im.replies) {
    assert.ok(!text.includes(weixin.token) && !text.includes(telegram.token));
  }
});

test("a rate-limited Telegram attachment arrives once and /last reports delivery", async (t) => {
  const { im, service } = await sandbox(t).start();
  im.failNextUpload("rate-limit");
  await im.telegramMedia(png);
  await im.expectReply("telegram", /已复制图片/);
  await im.wx("同步日历", /Codex reply for 同步日历/);
  await im.expectAttachment("telegram");
  await t.waitFor(
    async () => {
      const receipt = await im.tg("/last", /已复制图片/);
      assert.match(receipt.text, /已发送/);
    },
    { timeout: 8000, interval: 250 },
  );
  await service.stop();
  const sent = im.replies.filter((r) => r.attachment);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.platform, "telegram");
  assert.equal(sent[0]?.to, String(telegram.ownerId));
  assert.deepEqual(sent[0]?.attachment?.bytes, png);
});

test("Telegram reports a rejected attachment in both the chat and history without resending it", async (t) => {
  const { im, service } = await sandbox(t).start();
  im.failNextUpload("forbidden");
  await im.telegramMedia(png);
  await im.expectReply("telegram", /附件发送失败[\s\S]*拒绝接收/);
  await im.tg("/last", /已复制图片[\s\S]*发送失败.*拒绝接收/);
  await im.tg("继续文本任务", /Codex reply for 继续文本任务/);
  await service.stop();
  assert.ok(!im.replies.some((r) => r.attachment));
});

test("a crash leaves an unacknowledged Telegram photo unconfirmed and delivers the queued photo once", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start();
  im.failNextUpload("withhold-receipt");
  await im.telegramText("生成两张图片");
  await im.expectAttachment("telegram");
  await service.crash();
  assert.deepEqual(
    im.replies.filter((r) => r.attachment).map((r) => r.attachment?.bytes),
    [png],
  );
  const restarted = app.run(im.port);
  await im.expectReply("telegram", /发送结果未确认.*cover\.png/);
  await t.waitFor(
    async () => {
      const last = await im.tg("/last", /cover\.png/);
      assert.match(last.text, /cover\.png.*发送结果未确认.*回执/);
      assert.match(last.text, /page\.png.*已发送/);
    },
    { timeout: 8000, interval: 250 },
  );
  await im.tg("继续", /Codex reply for 继续/);
  await restarted.stop();
  const images = im.replies.filter((r) => r.attachment);
  assert.deepEqual(
    images.map((r) => r.attachment?.bytes),
    [png, secondPng],
  );
  assert.ok(images.every((r) => r.platform === "telegram" && r.to === String(telegram.ownerId)));
});

test("a failed Codex task can be inspected and a subsequent task succeeds", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("生成故障报告", /Failed[\s\S]*\/last/);
  await im.wx("/last", /Status: Failed[\s\S]*Question[\s\S]*生成故障报告/);
  await im.wx("改为生成摘要", /Codex reply for 改为生成摘要/);
  await service.stop();
});
