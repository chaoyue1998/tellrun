import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { feishu } from "./feishu.js";
import { png } from "./media.js";
import { telegram, weixin } from "./messaging.js";
import { sandbox } from "./sandbox.js";

const limit = 20 * 1024 * 1024;
const checksum = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

for (const platform of ["weixin", "feishu", "telegram"] as const) {
  test(`${platform} delivers two same-name documents without overwriting the original`, async (t) => {
    const { im, service } = await sandbox(t).start({ feishu: platform === "feishu" });
    const send = { weixin: im.wechatMedia, feishu: im.feishuMedia, telegram: im.telegramMedia }[
      platform
    ];
    const chat = { weixin: im.wx, feishu: im.lark, telegram: im.tg }[platform];
    const first = Buffer.from("第一版\n");
    const second = Buffer.from("第二版\n");
    for (const bytes of [first, second]) {
      await send(bytes, "会议 记录.txt");
      await im.expectReply(platform, new RegExp(`SHA256 ${checksum(bytes)}`));
    }
    await chat("重新校验两份文件", new RegExp(`${checksum(first)}\\s+${checksum(second)}`));
    await service.stop();
  });
}

for (const platform of ["weixin", "feishu"] as const) {
  test(`${platform} returns a standalone image intact to the owner`, async (t) => {
    const { im, service } = await sandbox(t).start({ feishu: platform === "feishu" });
    if (platform === "weixin") await im.wechatMedia(png);
    else await im.feishuMedia(png);
    await im.expectReply(platform, /已复制图片/);
    await im.expectAttachment(platform);
    await service.stop();
    const media = im.replies.filter((r) => r.attachment);
    assert.equal(media.length, 1);
    assert.equal(media[0]?.platform, platform);
    assert.equal(media[0]?.to, platform === "weixin" ? weixin.ownerId : feishu.ownerOpenId);
    assert.deepEqual(media[0]?.attachment, { type: "image", bytes: png });
  });
}

test("WeChat accepts a 20 MB file and rejects one extra byte without replacing it", async (t) => {
  const { im, service } = await sandbox(t).start();
  const bytes = Buffer.alloc(limit, 65);
  const digest = checksum(bytes);
  await im.wechatMedia(bytes, "limit.txt");
  await im.expectReply("weixin", new RegExp(digest));
  await im.wechatMedia(Buffer.alloc(limit + 1, 66), "limit.txt");
  await im.expectReply("weixin", /20 MB/);
  await im.wx("重新校验两份文件", new RegExp(`SHA256 ${digest}$`));
  await service.stop();
});

test("Telegram labels a returned photo with its session while another task awaits approval", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.tg("/new Review", /New session[\s\S]*Review/);
  const check = await im.tg("运行检查", /npm run check/);
  await im.tg("/new Gallery", /New session[\s\S]*Gallery/);
  await im.telegramMedia(png);
  const image = await im.expectAttachment("telegram");
  assert.equal(image.to, String(telegram.ownerId));
  assert.deepEqual(image.attachment?.bytes, png);
  assert.match(image.text, /Gallery/);
  assert.doesNotMatch(image.text, /Review/);
  await im.choose(check, /Decline/, /Review[\s\S]*检查未执行/);
  await service.stop();
});

test("a Telegram caption and photo added mid-task reach the same draft", async (t) => {
  const { im, service } = await sandbox(t).start();
  await im.tg("/new Report", /New session[\s\S]*Report/);
  await im.telegramText("准备草稿");
  await t.waitFor(
    async () => {
      const status = await im.tg("/status", /Task:/);
      assert.match(status.text, /Report[\s\S]*Running/);
    },
    { timeout: 8000, interval: 200 },
  );
  await im.telegramMedia(png);
  await im.expectReply("telegram", /Report[\s\S]*草稿补充：请复制这张图/);
  await im.expectAttachment("telegram");
  await service.stop();
  const images = im.replies.filter((r) => r.attachment);
  assert.equal(images.length, 1);
  assert.match(images[0]?.text ?? "", /Report/);
  assert.deepEqual(images[0]?.attachment?.bytes, png);
});
