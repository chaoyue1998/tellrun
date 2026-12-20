import assert from "node:assert/strict";
import test from "node:test";
import { sandbox } from "./sandbox.js";

test("Antigravity defaults new sessions to Auto and keeps the selected permission", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.tg("/agent agy", /Agent: Antigravity/);
  await im.tg("报告权限", /ACP mode: auto/);
  await im.tg("/new Audit", /New session/);
  await im.tg("报告权限", /ACP mode: auto/);
  const menu = await im.tg("/permissions", /Permissions/);
  await im.choose(menu, /Plan/, /Selected.*Plan/);
  await im.tg("/new Review", /Review[\s\S]*Permissions: Plan/);
  await im.tg("报告权限", /ACP mode: plan/);
  await service.stop();
});

test("the Antigravity conversation and history survive a service restart", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start();
  await im.tg("/agent agy", /Agent: Antigravity/);
  await im.tg("知识库", /ACP reply for 知识库/);
  await service.stop();
  const restarted = app.run(im.port);
  await im.tg("上次我说了什么", /ACP 上一条消息是知识库/);
  const start = im.replies.length;
  await im.tg("/last 2", /Question[\s\S]*上次我说了什么[\s\S]*Reply[\s\S]*ACP 上一条消息是知识库/);
  const history = im.replies
    .slice(start)
    .map((r) => r.text)
    .join("\n");
  assert.match(history, /ACP reply for 知识库[\s\S]*ACP 上一条消息是知识库/);
  await restarted.stop();
});

test("Antigravity receives only the selected permission and interrupted requests expire", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("/agent agy", /Agent: Antigravity/);
  const ask = () => im.wx("运行检查", /Approval[\s\S]*npm run check/);
  await im.choose(await ask(), /Decline/, /ACP 审批结果 no/);
  await im.choose(await ask(), /Allow once/, /ACP 审批结果 yes/);
  const pending = await ask();
  await im.wx("/interrupt", /Stopped/);
  await im.choose(pending, /Allow once/, /失效|无法匹配/);
  await im.wx("新的需求", /ACP reply for 新的需求/);
  await service.stop();
  assert.equal(im.replies.filter((r) => r.text.includes("ACP 审批结果 yes")).length, 1);
});

test("an unexpected Antigravity exit is reported without silently retrying the prompt", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("/agent agy", /Agent: Antigravity/);
  await im.wx("模拟异常退出", /Unconfirmed[\s\S]*disconnected[\s\S]*\/status[\s\S]*\/last/);
  await im.wx("/status", /Task: idle/);
  await im.wx("新的需求", /ACP reply for 新的需求/);
  await service.stop();
  assert.equal(im.replies.filter((r) => r.text.includes("Unconfirmed")).length, 1);
});
