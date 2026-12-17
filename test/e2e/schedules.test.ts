import assert from "node:assert/strict";
import test from "node:test";
import { sandbox } from "./sandbox.js";

test("another chat can pause, resume and delete a schedule without redirecting results", async (t) => {
  const { im, service } = await sandbox(t).start({
    timeZone: "UTC",
    now: Date.UTC(2026, 0, 1, 9),
  });
  await im.tg("/cron add 65 9 * * * bad timer", /Invalid cron/i);
  await im.wx("/cron", /No scheduled tasks/);
  const created = await im.tg("/cron add * * * * * check reports", /created.*enabled/i);
  const id = created.text.match(/#(\d+)/)?.[1];
  assert.ok(id);
  await im.tg("/cron", /Enabled[\s\S]*check reports/);
  await im.wx(`/cron disable ${id}`, /disabled/);
  const disabled = await im.tg("/cron", /Disabled[\s\S]*check reports/);
  assert.match(disabled.text, /Platform: Telegram/);
  await im.wx(`/cron enable ${id}`, /enabled/);
  await im.tg("/cron", /Enabled[\s\S]*check reports/);
  service.advanceTime(60_000);
  await im.expectReply("telegram", /Codex reply for check reports/);
  await im.wx(`/cron del ${id}`, /deleted/);
  await im.tg("/cron", /No scheduled tasks/);
  await im.wx(`/cron disable ${id}`, /not found/);
  await im.wx(`/cron enable ${id}`, /not found/);
  await im.wx(`/cron del ${id}`, /not found/);
  await service.stop();
  for (const reply of im.replies)
    if (reply.platform === "weixin") assert.doesNotMatch(reply.text, /check reports/);
});

test("schedules run alongside other tasks and disabling one clears only its waiting runs", async (t) => {
  const { im, service } = await sandbox(t).start({
    timeZone: "UTC",
    now: Date.UTC(2026, 0, 1, 9),
  });
  const question = await im.wx("帮我选配色", /选哪种颜色/);
  const created = await im.wx("/cron add * * * * * 运行检查", /created.*enabled/i);
  const id = created.text.match(/#(\d+)/)?.[1];
  assert.ok(id);
  await im.wx("/cron add * * * * * 每分钟汇总", /created.*enabled/i);

  for (let minute = 1; minute <= 3; minute++) {
    const from = im.replies.length;
    service.advanceTime(60_000);
    await im.expectReply("weixin", /Codex reply for 每分钟汇总/, from);
  }
  const first = await im.expectReply("weixin", /Approval[\s\S]*npm run check/);
  await im.wx("/cron", /Active task: #\d+ · Pending/);
  const from = im.replies.length;
  await im.choose(first, /Allow once/, /检查已通过/);
  const second = await im.expectReply("weixin", /Approval[\s\S]*npm run check/, from);
  await im.wx("/cron", /Active task: #\d+ · Pending: 1/);
  await im.tg(`/cron disable ${id}`, /disabled[\s\S]*active task will continue/i);
  await im.choose(second, /Decline/, /检查未执行/);
  const afterDisable = im.replies.length;
  service.advanceTime(60_000);
  await im.expectReply("weixin", /Codex reply for 每分钟汇总/, afterDisable);
  await im.choose(question, /绿色/, /已选配色：绿色/);
  await service.stop();

  const checks = im.replies.filter((r) => /queued task[\s\S]*Task: 运行检查/.test(r.text));
  assert.equal(checks.length, 2);
  assert.match(checks[0]?.text ?? "", /Scheduled: .*09:01/);
  assert.match(checks[1]?.text ?? "", /Scheduled: .*09:02/);
});

test("each trigger runs in order after the previous run finishes, without blocking another chat", async (t) => {
  const { im, service } = await sandbox(t).start({
    timeZone: "UTC",
    now: Date.UTC(2026, 0, 1, 9),
  });
  await im.wx("/cron add * * * * * 运行检查", /created.*enabled/i);
  await im.tg("/cron add 3 9 * * * 跨平台汇总", /created.*enabled/i);

  service.advanceTime(60_000);
  const approval = /Approval[\s\S]*npm run check/;
  let current = await im.expectReply("weixin", approval);
  service.advanceTime(120_000);
  await im.expectReply("telegram", /Codex reply for 跨平台汇总/);
  await im.wx("/cron", /Active task: #\d+ · Pending: 2[\s\S]*Next: .*09:04/);
  const list = await im.tg("/cron", /Scheduled tasks: 2/);
  assert.match(list.text, /Active task: #\d+ · Pending: 2/);
  assert.match(list.text, /运行检查/);
  assert.match(list.text, /跨平台汇总/);
  const schedules = list.text.split("\n\n");
  assert.match(schedules.find((entry) => entry.includes("运行检查")) ?? "", /Platform: WeChat/);
  assert.match(schedules.find((entry) => entry.includes("跨平台汇总")) ?? "", /Platform: Telegram/);

  for (const time of ["09:02", "09:03"]) {
    const from = im.replies.length;
    await im.choose(current, /Allow once/, /检查已通过/);
    await im.expectReply("weixin", new RegExp(`Scheduled: .*${time}`), from);
    current = await im.expectReply("weixin", approval, from);
  }
  await im.choose(current, /Decline/, /检查未执行/);
  const idle = await im.wx("/cron", /Next: .*09:04/);
  assert.doesNotMatch(idle.text, /Pending|Active task/);
  await service.stop();
  assert.equal(im.replies.filter((r) => approval.test(r.text)).length, 3);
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
  const report = await add(im.tg, "生成故障报告");
  await service.stop();
  const restarted = app.run(im.port, "UTC");
  const all = await im.wx("/cron", /Scheduled tasks: 3/);
  assert.match(all.text, /Disabled[\s\S]*暂停项目/);
  assert.match(all.text, /整点检查/);
  assert.match(all.text, /生成故障报告/);
  assert.doesNotMatch(all.text, /移除项目/);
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
  const delivered = im.replies.slice(start);
  await im.tg(`/cron del ${report}`, /deleted/);
  const list = await im.wx("/cron", /Scheduled tasks: 2/);
  assert.match(list.text, /Disabled[\s\S]*暂停项目/);
  assert.doesNotMatch(list.text, /移除项目|生成故障报告/);
  await im.wx(`/cron del ${id}`, /deleted/);
  await im.wx("上次我说了什么", /上一条消息是当前会话内容/);
  await restarted.stop();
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
