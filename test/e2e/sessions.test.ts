import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { sandbox } from "./sandbox.js";

test("a WeChat approval requires a quoted choice and honors both decline and allow", async (t) => {
  const { im, service } = await sandbox(t).start();
  const first = await im.wx("运行检查", /npm run check/);
  await im.wx("1", /引用/);
  await im.choose(first, /Decline/, /检查未执行/);
  const next = await im.wx("运行检查", /npm run check/);
  await im.choose(first, /Allow once/, /失效|无法匹配/);
  await im.choose(next, /Allow once/, /检查已通过/);
  await service.stop();
});

test("another chat can open the session but only the originator can interrupt a task", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.tg("/new Release", /New session[\s\S]*Release/);
  await im.tg("运行检查", /npm run check/);
  const menu = await im.wx("/list", /Release/);
  await im.choose(menu, /Release/, /Switched session.*Release/);
  await im.wx("/interrupt", /busy in another chat/);
  await im.wx("追加请求", /busy in another chat/);
  await im.tg("/update", /Wait for all tasks/);
  await im.tg("/interrupt", /Stopped/);
  await im.wx("继续工作", /Codex reply for 继续工作/);
  await service.stop();
});

test("a user can recover an earlier conversation, read its history and keep project folders separate", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start();
  await im.wx("/new Orchard", /New session[\s\S]*Orchard/);
  await im.wx("种苹果", /Codex reply for 种苹果/);
  await im.wx("/new Beach", /New session[\s\S]*Beach/);
  await im.wx("上次我说了什么", /没有历史消息/);
  const list = await im.wx("/list", /Orchard/);
  assert.match(list.text, /✓.*Beach/);
  await im.choose(list, /Orchard/, /Switched session.*Orchard/);
  await im.wx("上次我说了什么", /上一条消息是种苹果/);
  await im.wx("/last", /Question[\s\S]*上次我说了什么[\s\S]*上一条消息是种苹果/);
  await im.wx("/cwd relative", /absolute path/);
  await im.wx(`/cwd ${app.home}/missing`, /Cannot access/);
  const project = join(app.home, "second project");
  mkdirSync(project);
  await im.wx(`/cwd ${project}`, /Directory: .*second project/);
  await im.wx("/list", /No sessions/);
  await im.wx("上次我说了什么", /没有历史消息/);
  const folders = await im.wx("/cwd", /Directories/);
  assert.match(folders.text, /✓.*second project/);
  await service.stop();
});

test("Telegram users can configure a model, reasoning and read-only access, inspect status and quota", async (t) => {
  const { im, service } = await sandbox(t).start();
  const models = await im.tg("/model", /Current/);
  const efforts = await im.choose(models, /Pro/, /reasoning/);
  await im.choose(efforts, /high/, /Pro.*high/);
  const permissions = await im.tg("/permissions", /Permissions/);
  await im.choose(permissions, /Read Only/, /Selected.*Read Only/);
  await im.tg("/new Review", /Review[\s\S]*Pro.*high[\s\S]*Read Only/);
  await im.tg("报告运行参数", /pro · high · read-only/);
  const status = await im.tg("/status", /Model: Pro.*high/);
  assert.match(status.text, /Permissions: Read Only/);
  assert.match(status.text, /Telegram: online/);
  await im.tg("/usage", /63% left/);
  await im.tg("/update", /already up to date/);
  await service.stop();
});

test("a chat restart keeps the current session and the user can continue working", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("记住日期周五", /Codex reply for 记住日期周五/);
  await im.wx("/restart", /restarted/i);
  await im.wx("上次我说了什么", /上一条消息是记住日期周五/);
  await service.stop();
});
