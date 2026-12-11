import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { symlink, unlink, writeFile } from "node:fs/promises";
import test from "node:test";
import { Api, type InputFile } from "grammy";
import {
  exportedFiles,
  exportPrefix,
  parseCodexOutput,
  visibleCodexText,
} from "../src/agents/codex/output.js";
import { readOutgoingAttachment } from "../src/core/attachments.js";
import { sendFeishuAttachment } from "../src/im/plugins/feishu/attachments.js";
import { sendTelegramAttachment } from "../src/im/plugins/telegram/attachments.js";

test("only the reply is visible while Codex streams a structured answer", () => {
  const reply = 'line 1\n中文 "🙂"\\end';
  const json = JSON.stringify({ reply, deliverFiles: ["头像.png"] });
  for (let n = 0; n <= json.length; n++)
    assert.ok(reply.startsWith(visibleCodexText(json.slice(0, n))));
  assert.equal(visibleCodexText(json), reply);
  assert.deepEqual(parseCodexOutput(json)?.deliverFiles, ["头像.png"]);
  assert.equal(visibleCodexText(JSON.stringify({ reply: "", deliverFiles: ["头像.png"] })), "");
});

for (const name of ["头像.png", "report.txt"]) {
  test(`Codex delivers ${name} through both IM upload APIs`, async (t) => {
    const prefix = exportPrefix(randomUUID(), 303);
    const files = exportedFiles([name, name], prefix);
    assert.equal(files.length, 1);
    const file = files[0];
    assert.ok(file);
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
  const prefix = exportPrefix(randomUUID(), 1);
  const file = { path: `${prefix}report` };
  await writeFile(file.path, "data", { flag: "wx" });
  t.after(() => unlink(file.path));
  assert.throws(() => exportedFiles(["../outside"], prefix));
  await symlink(file.path, `${prefix}link`);
  t.after(() => unlink(`${prefix}link`));
  await assert.rejects(readOutgoingAttachment(`${prefix}link`, 1024));
  await assert.rejects(readOutgoingAttachment(file.path, 2), /上限/);
  await assert.rejects(readOutgoingAttachment(`${prefix}absent`, 1024), /无法读取/);
});
