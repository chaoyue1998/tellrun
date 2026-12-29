import assert from "node:assert/strict";
import test from "node:test";
import { sandbox } from "./sandbox.js";

test("file approvals show the proposed diff and offer no grant when details are missing", async (t) => {
  const { im, service } = await sandbox(t).start();
  const file = await im.tg("修改说明", /File changes[\s\S]*README\.md/);
  assert.match(file.text, /-旧标题\n\+新标题/);
  await im.choose(file, /Allow once/, /文件审批：accept\b/);

  const unknown = await im.tg("缺少详情的修改", /Details unavailable/);
  assert.ok(unknown.buttons?.every((b) => /^(Decline|Cancel)$/.test(b.text)));
  await im.choose(unknown, /Decline/, /文件审批：decline/);
  await service.stop();
});

test("WeChat distinguishes denied, one-turn and session grants for network access", async (t) => {
  const { im, service } = await sandbox(t).start();
  const ask = () => im.wx("申请联网", /Permissions[\s\S]*获取依赖[\s\S]*network/);
  await im.choose(await ask(), /Decline/, /未授权联网/);
  await im.choose(await ask(), /Allow this turn/, /联网授权：turn/);
  await im.choose(await ask(), /Allow for session/, /联网授权：session/);
  await service.stop();
});

test("quoted answers to two WeChat questions are submitted together even in reverse order", async (t) => {
  const { im, service } = await sandbox(t).start();
  const color = await im.wx("设计封面", /选哪种颜色/);
  const title = await im.expectReply("weixin", /封面标题是什么/);
  await im.wechat("城市星光", { quote: title });
  await im.expectReply("weixin", /Answer saved/);
  await im.wx("/status", /pending: Question/i);
  await im.choose(color, /绿色/, /已选配色：绿色 \/ 城市星光/);
  await im.choose(color, /蓝色/, /失效|无法匹配/);
  await service.stop();
  assert.equal(im.replies.filter((reply) => reply.text.includes("已选配色：")).length, 1);
});

test("simultaneous approvals with identical commands stay with the named Telegram sessions", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.tg("/new Alpha", /New session[\s\S]*Alpha/);
  const alpha = await im.tg("运行检查", /Alpha[\s\S]*npm run check/);
  await im.tg("/new Beta", /New session[\s\S]*Beta/);
  const beta = await im.tg("运行检查", /Beta[\s\S]*npm run check/);
  await im.choose(alpha, /Decline/, /Alpha[\s\S]*检查未执行/);
  await im.tg("/status", /Beta[\s\S]*pending: Approval/);
  await im.choose(beta, /Allow once/, /Beta[\s\S]*检查已通过/);
  await service.stop();
  for (const reply of im.replies)
    assert.doesNotMatch(reply.text, /Alpha[\s\S]*检查已通过|Beta[\s\S]*检查未执行/);
});

test("a crash during approval closes the old request without replaying the task", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start();
  const request = await im.wx("运行检查", /npm run check/);
  await service.crash();
  const restarted = app.run(im.port);
  await im.expectReply("weixin", /Request closed/i);
  await im.expectReply("weixin", /Unconfirmed[\s\S]*\/status[\s\S]*\/last/);
  await im.wx("/status", /Task: idle/);
  await im.choose(request, /Allow once/, /失效|无法匹配/);
  await im.wx("/new 恢复", /New session[\s\S]*恢复/);
  await im.wx("下一项", /Codex reply for 下一项/);
  await restarted.stop();
  assert.equal(im.replies.filter((reply) => reply.text.includes("npm run check")).length, 1);
  for (const reply of im.replies) assert.doesNotMatch(reply.text, /检查已通过/);
});

for (const [prompt, text, choice] of [
  ["运行检查", /npm run check/, /Allow once/],
  ["帮我选配色", /选哪种颜色/, /绿色/],
] as const) {
  test(`a crash before the WeChat receipt closes the request once for ${prompt}`, async (t) => {
    const app = sandbox(t);
    const { im, service } = await app.start();
    im.withholdWechatReceipt(text);
    const request = await im.wx(prompt, text);
    await service.crash();
    const restarted = app.run(im.port);
    await im.expectReply("weixin", /Request closed/i);
    await im.expectReply("weixin", /Unconfirmed/);
    await im.choose(request, choice, /失效|无法匹配/);
    await restarted.stop();
    assert.equal(im.replies.filter((r) => text.test(r.text)).length, 1);
    assert.equal(im.replies.filter((r) => /Request closed/i.test(r.text)).length, 1);
    for (const reply of im.replies) assert.doesNotMatch(reply.text, /检查已通过|已选配色/);
  });
}
