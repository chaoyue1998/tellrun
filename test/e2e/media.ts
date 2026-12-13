import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { buffer } from "node:stream/consumers";

export const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
export const secondPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

export type Attachment = { type: "image" | "file"; bytes: Buffer };

export async function multipart(request: IncomingMessage) {
  let raw = await buffer(request);
  // The Feishu SDK omits filename for binary fields. Preserve bytes when
  // parsing those fields with FormData, which otherwise decodes them as text.
  if (request.url?.startsWith("/open-apis")) {
    const header = raw.toString("latin1", 0, 4096).match(/name="(image|file)"(?=\r\n)/);
    if (header?.index !== undefined) {
      const offset = header.index + header[0].length;
      raw = Buffer.concat([
        raw.subarray(0, offset),
        Buffer.from('; filename="media"'),
        raw.subarray(offset),
      ]);
    }
  }
  return new Response(new Uint8Array(raw), {
    headers: { "content-type": request.headers["content-type"] ?? "" },
  }).formData();
}

// Simulate the iLink client at both ends of the encrypted CDN transfer.
// https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md#cdn-media-flow
export function wechatMedia() {
  const blobs = new Map<string, Buffer>();
  function upload(bytes: Buffer) {
    const id = randomUUID();
    blobs.set(id, bytes);
    return id;
  }

  function download(id: string) {
    const bytes = blobs.get(id);
    assert.ok(bytes, "Unknown WeChat media reference");
    return bytes;
  }

  return {
    upload,
    download,
    send(bytes: Buffer, name?: string) {
      const key = randomBytes(16);
      const cipher = createCipheriv("aes-128-ecb", key, null);
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
      const media = {
        encrypt_query_param: upload(encrypted),
        aes_key: Buffer.from(key.toString("hex")).toString("base64"),
        encrypt_type: 1,
      };
      return name
        ? { type: 4, file_item: { file_name: name, len: String(bytes.length), media } }
        : { type: 2, image_item: { media, mid_size: encrypted.length } };
    },
    receive(
      type: Attachment["type"],
      media: { aes_key: string; encrypt_query_param: string },
    ): Attachment {
      const bytes = download(media.encrypt_query_param);
      const key = Buffer.from(media.aes_key, "base64");
      const decipher = createDecipheriv(
        "aes-128-ecb",
        key.length === 16 ? key : Buffer.from(key.toString(), "hex"),
        null,
      );
      return { type, bytes: Buffer.concat([decipher.update(bytes), decipher.final()]) };
    },
  };
}
