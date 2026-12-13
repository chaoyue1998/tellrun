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

test("after a restart only enabled schedules run, with successes and failures sent to their own chat", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start({ timeZone: "UTC" });
  await im.wx("当前会话内容", /Codex reply for 当前会话内容/);
  // Allow at least ten seconds for setup and reboot, even near a minute boundary.
  const minute = new Date(Date.now() + 70_000).getUTCMinutes();
  const add = async (chat: typeof im.wx, task: string) => {
    const created = await chat(`/cron add ${minute} * * * * ${task}`, /created.*enabled/i);
    const id = created.text.match(/#(\d+)/)?.[1];
    assert.ok(id);
    return id;
  };
  const paused = await add(im.wx, "暂停项目");
  const removed = await add(im.wx, "移除项目");
  await im.wx(`/cron disable ${paused}`, /disabled/);
  await im.wx(`/cron del ${removed}`, /deleted/);
  const id = await add(im.wx, "整点检查");
  await add(im.tg, "生成故障报告");
  await service.stop();
  const restarted = app.run(im.port, "UTC");
  const list = await im.wx("/cron", /Scheduled tasks: 2/);
  assert.match(list.text, /Disabled[\s\S]*暂停项目/);
  assert.doesNotMatch(list.text, /移除项目|生成故障报告/);
  const start = im.replies.length;
  await t.waitFor(
    () => {
      const replies = im.replies.slice(start);
      assert.ok(
        replies.some((r) => r.platform === "weixin" && r.text.includes("Codex reply for 整点检查")),
      );
      assert.ok(replies.some((r) => r.platform === "telegram" && /Failed/i.test(r.text)));
    },
    { timeout: 75_000, interval: 250 },
  );
  await im.wx(`/cron del ${id}`, /deleted/);
  await im.wx("上次我说了什么", /上一条消息是当前会话内容/);
  await restarted.stop();
  const delivered = im.replies.slice(start);
  assert.equal(delivered.filter((r) => r.text.includes("Codex reply for 整点检查")).length, 1);
  for (const reply of delivered) {
    assert.doesNotMatch(reply.text, /暂停项目|移除项目/);
    assert.doesNotMatch(
      reply.text,
      reply.platform === "telegram" ? /整点检查/ : /生成故障报告|Failed/,
    );
  }
});

test("schedules keep their time zone after restart and new schedules use the new server zone", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start({ timeZone: "Asia/Tokyo" });
  const month = ((new Date().getUTCMonth() + 6) % 12) + 1;
  await im.tg("/cron add 15 8 * * *", /\/cron add[\s\S]*<task>/);
  await im.tg("/cron disable nope", /\/cron disable/);
  await im.tg("/cron del 999", /not found/);
  await im.tg(
    `/cron add 15 8 1 ${month} * Morning report`,
    /Timezone: Asia\/Tokyo[\s\S]*Next: .*08:15/,
  );
  await service.stop();
  const next = app.run(im.port, "America/New_York");
  await im.tg(
    `/cron add 30 9 1 ${month} * Market report`,
    /Timezone: America\/New_York[\s\S]*Next: .*09:30/,
  );
  const list = await im.tg("/cron", /Scheduled tasks: 2/);
  assert.match(
    list.text,
    /Timezone: Asia\/Tokyo\nDirectory: .+\nTask: Morning report\nNext: .*08:15/,
  );
  assert.match(
    list.text,
    /Timezone: America\/New_York\nDirectory: .+\nTask: Market report\nNext: .*09:30/,
  );
  await next.stop();
});
