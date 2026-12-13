import assert from "node:assert/strict";
import test from "node:test";
import { sandbox } from "./sandbox.js";

test("paging through WeChat sessions invalidates old choices and opens the selected conversation", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("/new Earliest", /New session[\s\S]*Earliest/);
  await im.wx("代号松鼠", /Codex reply for 代号松鼠/);
  for (let i = 1; i <= 10; i++)
    await im.wx(`/new Project ${i}`, new RegExp(`New session[\\s\\S]*Project ${i}`));
  const first = await im.wx("/list", /Project 10/);
  assert.doesNotMatch(first.text, /Earliest/);
  await im.wechat("next", { quote: first });
  const second = await im.expectReply("weixin", /Page 2[\s\S]*Earliest/);
  await im.choose(first, /Project 10/, /失效|无法匹配/);
  await im.choose(second, /Earliest/, /Switched session.*Earliest/);
  await im.wx("上次我说了什么", /上一条消息是代号松鼠/);
  await service.stop();
});

test("a pending Telegram approval stays with its task while a second session runs", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.tg("/new Alpha", /New session[\s\S]*Alpha/);
  const approval = await im.tg("运行检查", /Approval[\s\S]*npm run check/);
  await im.tg("/new Beta", /New session[\s\S]*Beta/);
  await im.tg("整理文档", /Codex reply for 整理文档/);
  const status = await im.tg("/status", /Other task: .*Alpha/);
  assert.match(status.text, /Other task pending: Approval/);
  await im.choose(approval, /Allow once/, /检查已通过/);
  await im.tg("上次我说了什么", /上一条消息是整理文档/);
  await service.stop();
});

test("a Telegram user can answer a question using the displayed buttons", async (t) => {
  const { im, service } = await sandbox(t).start();
  const question = await im.tg("帮我选配色", /选哪种颜色/);
  await im.choose(question, /绿色/, /已选配色：绿色/);
  await service.stop();
});

test("WeChat delivers a long patch in order without dropping indentation or diff markers", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("展示完整补丁", /补丁结束/);
  await service.stop();
  const pages = im.replies.filter((r) => r.platform === "weixin").map((r) => r.text);
  assert.ok(pages.length > 1);
  const changes = pages
    .join("\n")
    .split("\n")
    .filter((line) => line.includes(" line "));
  assert.deepEqual(
    changes,
    Array.from({ length: 180 }, (_, i) => [`-  old line ${i}`, `+  new line ${i}`]).flat(),
  );
});

test("returning to Codex restores its conversation and history does not include Antigravity messages", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.wx("周报主题", /Codex reply for 周报主题/);
  await im.wx("/agent agy", /Agent: Antigravity/);
  await im.wx("另一个项目", /ACP reply for 另一个项目/);
  await im.wx("/agent codex", /Agent: Codex/);
  await im.wx("上次我说了什么", /上一条消息是周报主题/);
  const start = im.replies.length;
  await im.wx("/last 2", /Question[\s\S]*上次我说了什么/);
  const history = im.replies
    .slice(start)
    .map((r) => r.text)
    .join("\n");
  assert.match(history, /Question[\s\S]*周报主题[\s\S]*Question[\s\S]*上次我说了什么/);
  assert.doesNotMatch(history, /另一个项目/);
  await service.stop();
});
