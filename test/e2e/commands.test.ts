import assert from "node:assert/strict";
import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { sandbox } from "./sandbox.js";

test("WeChat pages through project folders without switching to stale or deleted folders", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start();
  for (let i = 0; i < 11; i++) {
    const project = join(app.home, `Project-${i}`);
    mkdirSync(project);
    await im.wx(`/cwd ${project}`, new RegExp(`Directory: .*Project-${i}\\b`));
    await im.wx(`项目代号 ${i}`, new RegExp(`Codex reply for 项目代号 ${i}\\b`));
  }
  const first = await im.wx("/cwd", /Page 1\/2/);
  assert.match(first.text, /1\. ✓ .*Project-10/);
  assert.doesNotMatch(first.text, /Project-0\b/);
  await im.wechat("next", { quote: first });
  const second = await im.expectReply("weixin", /Page 2\/2[\s\S]*Project-0\b/);
  const start = im.replies.length;
  await im.wechat("prev", { quote: second });
  const current = await im.expectReply("weixin", /Page 1\/2/, start);
  await im.choose(second, /Project-0\b/, /失效|无法匹配/);
  rmdirSync(join(app.home, "Project-9"));
  await im.choose(current, /Project-9\b/, /Cannot access/);
  await im.wx("上次我说了什么", /上一条消息是项目代号 10/);
  await service.stop();
});

for (const platform of ["weixin", "feishu"] as const) {
  test(`${platform} model and permission choices apply to subsequent tasks`, async (t) => {
    const { im, service } = await sandbox(t).start({ feishu: platform === "feishu" });
    const chat = platform === "weixin" ? im.wx : im.lark;
    const model = await chat("/model", /Current/);
    const effort = await im.choose(model, /Pro/, /reasoning/);
    await im.choose(effort, /high/, /Pro.*high/);
    const permissions = await chat("/permissions", /Permissions/);
    if (platform === "weixin") await im.wx("4", /引用/);
    await im.choose(permissions, /Read Only/, /Selected.*Read Only/);
    await chat("/new Audit", /Audit[\s\S]*Pro.*high[\s\S]*Read Only/);
    await chat("报告运行参数", /pro · high · read-only/);
    await chat("/usage all", /Codex[\s\S]*63% left[\s\S]*Antigravity/);
    await chat("/update", /already up to date/);
    await service.stop();
  });
}

test("WeChat replaces an old numbered menu but keeps the pending approval usable", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("123", /Codex reply for 123/);
  const approval = await im.wx("运行检查", /npm run check/);
  const old = await im.wx("/menu", /命令菜单/);
  const current = await im.wx("/", /命令菜单/);
  await im.wx("1", /引用/);
  await im.choose(old, /\/new/, /失效|无法匹配/);
  await im.choose(current, /\/status/, /pending: Approval/);
  await im.choose(approval, /Decline/, /检查未执行/);
  await service.stop();
  for (const reply of im.replies) assert.doesNotMatch(reply.text, /检查已通过|New session/);
});

test("untranscribed WeChat voice input prompts for text and leaves the conversation intact", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("代号蓝鲸", /Codex reply for 代号蓝鲸/);
  await im.wechat("", { voice: true });
  await im.expectReply("weixin", /transcript[\s\S]*resend as text/i);
  await im.wx("上次我说了什么", /上一条消息是代号蓝鲸/);
  await service.stop();
});

test("an additional instruction goes to the running task in the selected session", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("/new Draft", /New session[\s\S]*Draft/);
  await im.wechat("准备草稿");
  await t.waitFor(
    async () => {
      const status = await im.wx("/status", /Task:/);
      assert.match(status.text, /Draft[\s\S]*Running/);
    },
    { timeout: 8000, interval: 200 },
  );
  await im.wx("/new Index", /New session[\s\S]*Index/);
  await im.wx("整理目录", /Index[\s\S]*Codex reply for 整理目录/);
  const list = await im.wx("/list", /Draft/);
  await im.choose(list, /Draft/, /Switched session.*Draft/);
  await im.wx("增加标题", /Draft[\s\S]*草稿补充：增加标题/);
  await im.wx("/status", /Task: idle/);
  await service.stop();
  for (const reply of im.replies) assert.doesNotMatch(reply.text, /Codex reply for 增加标题/);
});

test("invalid Telegram arguments and idle interruption do not change the active session", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.tg("/start", /\/new[\s\S]*\/list[\s\S]*\/agent/);
  await im.tg("/new Notes", /New session[\s\S]*Notes/);
  await im.tg("蓝图", /Codex reply for 蓝图/);
  for (const count of ["0", "-1", "1.5", "abc"]) await im.tg(`/last ${count}`, /positive integer/);
  await im.tg("/agent unknown", /Unknown[\s\S]*\/agent/);
  await im.tg("/usage unknown", /Unknown[\s\S]*\/usage/);
  await im.tg("/interrupt", /No task running/);
  const folders = await im.tg("/cwd", /Directories/);
  await im.choose(folders, /✓/, /Directory/);
  await im.tg("/restart", /restarted/i);
  const list = await im.tg("/list", /Sessions/);
  assert.ok(list.buttons?.some((b) => /✓.*Notes/.test(b.text)));
  await im.tg("/last 1", /Notes[\s\S]*Question[\s\S]*蓝图[\s\S]*Reply[\s\S]*Codex reply for 蓝图/);
  await service.stop();
});
