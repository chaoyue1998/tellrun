import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Api, type InputFile } from "grammy";
import { extractSandboxLinks } from "../src/agents/codex/sandbox-links.js";
import { readOutgoingAttachment } from "../src/core/attachments.js";
import { sendFeishuAttachment } from "../src/im/plugins/feishu/attachments.js";
import { sendTelegramAttachment } from "../src/im/plugins/telegram/attachments.js";

test("the original Codex download link becomes an attachment", () => {
  const path = "/mnt/data/aikii-x-avatar-charcoal.png";
  const link = `[下载深炭灰头像原图](sandbox:${path})`;
  const file = { path, name: "aikii-x-avatar-charcoal.png", kind: "image" };
  assert.deepEqual(extractSandboxLinks(link), { text: "", attachments: [file] });
  assert.deepEqual(extractSandboxLinks(`sandbox:${path}`), { text: "", attachments: [file] });
  assert.deepEqual(extractSandboxLinks(`${link}（600 × 600 PNG）`), {
    text: "下载深炭灰头像原图（600 × 600 PNG）",
    attachments: [file],
  });
  assert.deepEqual(extractSandboxLinks(`下载深炭灰头像原图 (sandbox:${path})`).attachments, [file]);
});

test("local links preserve code, quoted examples and paths outside the export directory", () => {
  const valid = "[图片](sandbox:/mnt/data/a.png)";
  const ignored = [
    `\`${valid}\``,
    `> ${valid}`,
    `\`\`\`md\n${valid}\n\`\`\``,
    "[外部文件](sandbox:/etc/hosts)",
    "[上级文件](sandbox:/mnt/data/%2e%2e/hosts)",
    "[无效文件](sandbox:/mnt/data/a%00.png)",
    "[在线文件](https://example.test/a.png)",
  ].join("\n");
  assert.deepEqual(extractSandboxLinks(ignored), { text: ignored, attachments: [] });
});

for (const name of ["头像.png", "report.txt"]) {
  test(`Codex delivers ${name} through both IM upload APIs`, async (t) => {
    const { attachments } = extractSandboxLinks(
      `[下载](sandbox:/mnt/data/${encodeURIComponent(name)})`,
    );
    const attachment = attachments[0];
    assert.ok(attachment);
    const file = { ...attachment, path: join(tmpdir(), `tellrun-test-${randomUUID()}`) };
    const image = name.endsWith(".png");
    const bytes = image ? Buffer.from("89504e470d0a1a0a", "hex") : Buffer.from("report");
    await writeFile(file.path, bytes, { flag: "wx", mode: 0o600 });
    t.after(() => unlink(file.path));
    const api = new Api("123:fixture");
    t.mock.method(api, image ? "sendDocument" : "sendPhoto", () =>
      assert.fail("wrong upload method"),
    );
    t.mock.method(
      api,
      image ? "sendPhoto" : "sendDocument",
      async (chat: string, input: InputFile) => {
        assert.equal(chat, "source");
        assert.equal(input.filename, name);
        assert.deepEqual(await input.toRaw(), bytes);
        return { message_id: 2660 };
      },
    );
    assert.equal((await sendTelegramAttachment(api, "source", file)).message_id, 2660);
    assert.equal(
      await sendFeishuAttachment(
        {
          async send(chat, media) {
            assert.equal(chat, "source");
            if (image) {
              assert.ok("image" in media && "source" in media.image);
              assert.deepEqual(media.image.source, bytes);
            } else {
              assert.ok("file" in media && "source" in media.file);
              assert.equal(media.file.fileName, name);
              assert.deepEqual(media.file.source, bytes);
            }
            return { messageId: "om_file" };
          },
        },
        "source",
        file,
      ),
      "om_file",
    );
  });
}

test("delivery reads only a regular, bounded export", async (t) => {
  const prefix = join(tmpdir(), `tellrun-test-${randomUUID()}-`);
  const file = { path: `${prefix}report` };
  await writeFile(file.path, "data", { flag: "wx" });
  t.after(() => unlink(file.path));
  await symlink(file.path, `${prefix}link`);
  t.after(() => unlink(`${prefix}link`));
  await assert.rejects(readOutgoingAttachment(`${prefix}link`, 1024));
  await assert.rejects(readOutgoingAttachment(file.path, 2), /上限/);
  await assert.rejects(readOutgoingAttachment(`${prefix}absent`, 1024), /无法读取/);
});
