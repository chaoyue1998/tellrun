import assert from "node:assert/strict";
import test from "node:test";
import { feishu } from "./feishu.js";
import { sandbox } from "./sandbox.js";

test("Feishu ignores group and stranger messages, menus and attempts to approve an owner's task", async (t) => {
  const { im, service } = await sandbox(t).start({ feishu: true });
  await im.lark("私聊代号", /Codex reply for 私聊代号/);
  await im.feishuText("陌生人任务", { from: "ou_other" });
  await im.feishuText("群聊任务", { group: true });
  await im.feishuMenu("help", "ou_other");
  await im.lark("上次我说了什么", /上一条消息是私聊代号/);
  const approval = await im.lark("运行检查", /Approval[\s\S]*npm run check/);
  await im.clickFeishu(approval, /Allow once/, "ou_other");
  await im.lark("/status", /pending: Approval/);
  await im.choose(approval, /Decline/, /检查未执行/);
  await service.stop();
  for (const reply of im.replies) {
    assert.equal(reply.to, feishu.ownerOpenId);
    assert.doesNotMatch(
      reply.text,
      /陌生人任务|群聊任务|\/new[\s\S]*\/list[\s\S]*\/agent|检查已通过/,
    );
  }
});

test("Feishu card buttons restore the selected conversation and handle a user question", async (t) => {
  const { im, service } = await sandbox(t).start({ feishu: true });
  await im.lark("/new Garden", /New session[\s\S]*Garden/);
  await im.lark("种番茄", /Codex reply for 种番茄/);
  await im.lark("/new Kitchen", /New session[\s\S]*Kitchen/);
  const list = await im.lark("/list", /Sessions/);
  assert.ok(list.actions?.some((action) => /✓.*Kitchen/.test(action.text)));
  await im.choose(list, /Garden/, /Switched session.*Garden/);
  await im.lark("上次我说了什么", /上一条消息是种番茄/);
  const question = await im.lark("帮我选配色", /选哪种颜色/);
  await im.choose(question, /蓝色/, /已选配色：蓝色/);
  await service.stop();
});

test("Feishu interrupts a task and reloads the selected agent and project after restart", async (t) => {
  const { im, service } = await sandbox(t).start({ feishu: true });
  await im.lark("/start", /\/new[\s\S]*\/list/);
  await im.lark("/cwd", /Directories/);
  await im.lark("运行检查", /npm run check/);
  await im.lark("/interrupt", /Stopped/);
  await im.lark("/agent agy", /Agent: Antigravity/);
  await im.lark("月报", /ACP reply for 月报/);
  await im.lark("/restart", /restarted/i);
  await im.lark("上次我说了什么", /ACP 上一条消息是月报/);
  await im.lark("/cron", /No scheduled tasks/);
  await service.stop();
});
