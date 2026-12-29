import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { weixin } from "./messaging.js";
import { sandbox } from "./sandbox.js";

test("chat restart applies a manual cron edit even after ordinary messages and keeps it on disk", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start({ timeZone: "UTC" });
  await im.wx("/cron add 15 8 * * * old report", /created.*enabled/i);
  const path = join(app.dir, "cron.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(config, {
    nextCronId: 2,
    crons: [
      {
        id: 1,
        channelId: 1,
        expression: "15 8 * * *",
        timezone: "UTC",
        prompt: "old report",
        cwd: app.home,
        agent: "codex",
        model: null,
        reasoningEffort: null,
        permissionMode: null,
        enabled: true,
      },
    ],
  });
  const edited = JSON.stringify(config)
    .replace("old report", "new report")
    .replace("15 8", "27 13");
  writeFileSync(path, edited);
  await im.wx("记住我的项目", /Codex reply for 记住我的项目/);
  await im.wx("/restart", /restarted/i);
  await im.wx("/cron", /new report[\s\S]*Next: .*13:27/);
  await im.wx("/last", /Codex reply for 记住我的项目/);
  await service.stop();
  assert.equal(readFileSync(path, "utf8"), edited);
});

test("a cron command preserves external edits and the edited schedule fires at the new minute", async (t) => {
  const app = sandbox(t);
  const now = Date.UTC(2026, 0, 1, 9);
  const { im, service } = await app.start({ timeZone: "UTC", now });
  await im.tg("/cron add 5 9 * * * before", /created.*enabled/i);
  const path = join(app.dir, "cron.json");
  const edited = readFileSync(path, "utf8").replace("before", "after").replace("5 9", "2 9");
  writeFileSync(path, edited);
  await im.wx("/cron add 4 9 * * * unrelated", /created.*enabled/i);
  await im.wx("/cron disable 2", /disabled/i);
  await service.stop();
  const saved = readFileSync(path, "utf8");
  assert.match(saved, /after/);
  const restarted = app.run(im.port, "UTC", now);
  await im.wx("/cron", /after[\s\S]*Next: .*09:02/);
  restarted.advanceTime(120_000);
  await im.expectReply("telegram", /Codex reply for after/);
  await restarted.stop();
  assert.equal(readFileSync(path, "utf8"), saved);
});

test("invalid cron edits cannot be overwritten by commands or take the bot offline via /restart", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start();
  await im.tg("/cron add 15 9 * * * report", /created.*enabled/i);
  const path = join(app.dir, "cron.json");
  const valid = readFileSync(path, "utf8");
  for (const bad of ["{", valid.replace("15 9", "75 9")]) {
    writeFileSync(path, bad);
    await im.tg("/cron del 1", /cron\.json/i);
    await im.tg("/restart", /cron\.json/i);
    await im.tg("/status", /Task: idle/);
    assert.equal(readFileSync(path, "utf8"), bad);
  }
  await service.stop();
  await app.run(im.port).failure(/cron\.json/i);
  writeFileSync(path, valid);
  const restarted = app.run(im.port);
  await im.tg("/cron", /report/);
  await restarted.stop();
});

test("pending triggers survive a crash, missed minutes are skipped and task numbers never repeat", async (t) => {
  const app = sandbox(t);
  const now = Date.UTC(2026, 0, 1, 9);
  const { im, service } = await app.start({ timeZone: "UTC", now });
  await im.wx("/cron add * * * * * 运行检查", /created.*enabled/i);
  service.advanceTime(60_000);
  const approval = /Approval[\s\S]*npm run check/;
  await im.expectReply("weixin", approval);
  service.advanceTime(60_000);
  await t.waitFor(
    async () => {
      const list = await im.wx("/cron", /Next:/);
      assert.match(list.text, /Pending: 1/);
    },
    { timeout: 5000, interval: 300 },
  );
  await service.crash();
  const from = im.replies.length;
  const restarted = app.run(im.port, "UTC", now + 300_000);
  await im.expectReply("weixin", /queued task #2[\s\S]*Scheduled: .*09:02/, from);
  const second = await im.expectReply("weixin", approval, from);
  await im.choose(second, /Decline/, /检查未执行/);
  const idle = await im.wx("/cron", /Next: .*09:06/);
  assert.doesNotMatch(idle.text, /Pending|Active task/);
  await restarted.stop();
  const again = app.run(im.port, "UTC", now + 300_000);
  await im.wx("/cron", /09:06/);
  again.advanceTime(60_000);
  await im.expectReply("weixin", /queued task #3[\s\S]*Scheduled: .*09:06/);
  await again.stop();
});

test("restarting invalidates old menu choices while a new model menu still works", async (t) => {
  const { im, service } = await sandbox(t).start();
  const old = await im.wx("/model", /Current/);
  await im.wx("/restart", /restarted/i);
  await im.choose(old, /Pro/, /失效|无法匹配/);
  const fresh = await im.wx("/model", /Current/);
  const effort = await im.choose(fresh, /Pro/, /reasoning/);
  await im.choose(effort, /high/, /Pro.*high/);
  await im.wx("/status", /Model: Pro.*high/);
  await service.stop();
});

test("an installation with a combined legacy state file cannot silently start empty", async (t) => {
  const app = sandbox(t);
  const { im, codex } = await app.fixtures();
  writeFileSync(
    join(app.dir, "config.json"),
    JSON.stringify({
      agents: { codex: { path: codex.path } },
      enabledIms: ["weixin"],
      im: { weixin },
    }),
  );
  const legacy =
    '{"channels":[],"inboundUpdates":[],"nextCronId":1,"crons":[],"tasks":[],"interactions":[],"outbox":[]}';
  writeFileSync(join(app.dir, "state.json"), legacy);
  await app.run(im.port).failure(/incompatible state\.json.*unchanged/i);
});

for (const command of ["disable", "enable"] as const) {
  test(`/cron ${command} applies a matching file edit without rewriting it`, async (t) => {
    const app = sandbox(t);
    const { im, service } = await app.start({ timeZone: "UTC", now: Date.UTC(2026, 0, 1, 9) });
    const enable = command === "enable";
    await im.wx("/cron add * * * * * original", /created.*enabled/i);
    await im.tg("/cron add * * * * * heartbeat", /created.*enabled/i);
    if (enable) await im.wx("/cron disable 1", /disabled/i);

    const path = join(app.dir, "cron.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.crons[0].enabled = enable;
    config.crons[0].prompt = "edited report";
    const edited = JSON.stringify(config);
    writeFileSync(path, edited);

    await im.tg(`/cron ${command} 1`, enable ? /enabled[\s\S]*09:01/i : /disabled/i);
    const listing = await im.wx("/cron", /Scheduled tasks: 2/);
    const first = listing.text.split("\n\n")[1] ?? "";
    assert.match(first, enable ? /#1 · Enabled/ : /#1 · Disabled/);
    assert.match(first, /Task: edited report/);
    const from = im.replies.length;
    service.advanceTime(60_000);
    await im.expectReply("telegram", /Codex reply for heartbeat/, from);
    if (enable) await im.expectReply("weixin", /Codex reply for edited report/, from);
    await service.stop();
    const runs = im.replies.slice(from).filter((r) => /Cron #1 queued task/.test(r.text));
    assert.equal(runs.length, enable ? 1 : 0);
    assert.equal(readFileSync(path, "utf8"), edited);
  });
}

test("a failed cron command leaves valid but unapplied file edits pending", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start({ timeZone: "UTC", now: Date.UTC(2026, 0, 1, 9) });
  await im.wx("/cron add * * * * * original", /created.*enabled/i);
  const path = join(app.dir, "cron.json");
  const edited = readFileSync(path, "utf8").replace("original", "future edit");
  writeFileSync(path, edited);
  await im.wx("/cron del 999", /not found/i);
  await im.wx("/cron", /Task: original/);
  service.advanceTime(60_000);
  await im.expectReply("weixin", /Codex reply for original/);
  await service.stop();
  assert.equal(readFileSync(path, "utf8"), edited);
});

test("the last calculable minute blocks restart but still allows deleting a paused schedule", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start({ timeZone: "UTC", now: Date.UTC(2999, 11, 31, 23, 58) });
  await im.wx("/cron add * * * * * boundary", /created.*enabled/i);
  service.advanceTime(60_000);
  await im.expectReply("weixin", /paused.*\/cron del 1/);
  await im.wx("/restart", /cron\.json/);
  await im.wx("/cron del 1", /deleted/);
  await im.wx("/cron", /No scheduled tasks/);
  await service.stop();
  assert.deepEqual(JSON.parse(readFileSync(join(app.dir, "cron.json"), "utf8")), {
    nextCronId: 2,
    crons: [],
  });
});

test("repeated enable keeps queued triggers and a matching disable clears only the queue", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start({ timeZone: "UTC", now: Date.UTC(2026, 0, 1, 9) });
  await im.wx("/cron add * * * * * 运行检查", /created.*enabled/i);
  service.advanceTime(120_000);
  const approval = await im.expectReply("weixin", /Approval[\s\S]*npm run check/);
  await im.tg("/cron enable 1", /already enabled/i);
  await im.wx("/cron", /Active task: #1 · Pending: 1/);
  const path = join(app.dir, "cron.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.crons[0].enabled = false;
  writeFileSync(path, JSON.stringify(config));
  await im.tg("/cron disable 1", /disabled.*active task will continue/i);
  const disabled = await im.wx("/cron", /Disabled · Active task: #1/);
  assert.doesNotMatch(disabled.text, /Pending/);
  await im.choose(approval, /Decline/, /检查未执行/);
  const idle = await im.wx("/cron", /Disabled/);
  assert.doesNotMatch(idle.text, /Pending|Active task/);
  await service.stop();
});

test("restart revalidates unchanged disabled schedules instead of relying on cached dates", async (t) => {
  const { im, service } = await sandbox(t).start({
    timeZone: "UTC",
    now: Date.UTC(2999, 11, 31, 23, 58),
  });
  await im.wx("/cron add * * * * * boundary", /created.*enabled/i);
  await im.wx("/cron disable 1", /disabled/i);
  service.advanceTime(60_000);
  await im.wx("/restart", /cron\.json/);
  await im.wx("/cron", /Disabled/);
  await service.stop();
});
