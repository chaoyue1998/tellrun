import assert from "node:assert/strict";
import test from "node:test";
import { sandbox } from "./sandbox.js";

test("a schedule is private to its chat and can be paused, resumed and removed", async (t) => {
  const { im, service } = await sandbox(t).start();
  const month = ((new Date().getUTCMonth() + 6) % 12) + 1;
  await im.tg("/cron add 65 9 * * * bad timer", /Invalid cron/i);
  const created = await im.tg(`/cron add 0 9 1 ${month} * check reports`, /created.*enabled/i);
  const id = created.text.match(/#(\d+)/)?.[1];
  assert.ok(id);
  await im.wx("/cron", /No scheduled tasks/);
  await im.wx(`/cron disable ${id}`, /not found/);
  await im.wx(`/cron del ${id}`, /not found/);
  await im.tg("/cron", /Enabled[\s\S]*check reports/);
  await im.tg(`/cron disable ${id}`, /disabled/);
  await im.tg("/cron", /Disabled[\s\S]*check reports/);
  await im.tg(`/cron enable ${id}`, /enabled/);
  await im.tg("/cron", /Enabled[\s\S]*check reports/);
  await im.tg(`/cron del ${id}`, /deleted/);
  await im.tg("/cron", /No scheduled tasks/);
  await service.stop();
  for (const reply of im.replies)
    if (reply.platform === "weixin") assert.doesNotMatch(reply.text, /check reports/);
});

test("a scheduled task runs at the next minute and sends its result to the original chat", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("当前会话内容", /Codex reply for 当前会话内容/);
  const created = await im.wx("/cron add * * * * * 每分钟检查", /created.*enabled/i);
  const id = created.text.match(/#(\d+)/)?.[1];
  assert.ok(id);
  await t.waitFor(
    () =>
      assert.ok(
        im.replies.some(
          (r) => r.platform === "weixin" && r.text.includes("Codex reply for 每分钟检查"),
        ),
        "No scheduled reply received",
      ),
    { timeout: 70_000, interval: 250 },
  );
  await im.wx(`/cron del ${id}`, /deleted/);
  await im.wx("上次我说了什么", /上一条消息是当前会话内容/);
  await service.stop();
  assert.equal(im.replies.filter((r) => r.text.includes("Codex reply for 每分钟检查")).length, 1);
});
