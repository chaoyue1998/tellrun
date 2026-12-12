import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AttachmentError,
  maxAttachmentBytes,
  readOutgoingAttachment,
} from "../../../core/attachments.js";
import type { AgentAttachment, Attachment } from "../../../core/types.js";
import { botRequest, WeixinError, weixinOrigin } from "./api.js";
import type { WeixinConfig } from "./config.js";

const cdnBase = "https://novac2c.cdn.weixin.qq.com/c2c/";
const mediaSchema = z.object({
  full_url: z.string().optional(),
  encrypt_query_param: z.string().optional(),
  aes_key: z.string().optional(),
});
const imageSchema = z.object({ media: mediaSchema, aeskey: z.string().optional() });
const fileSchema = z.object({
  media: mediaSchema,
  file_name: z.string().optional(),
  len: z.union([z.string(), z.number()]).optional(),
});

export function weixinAttachment(item: {
  type: number;
  image_item?: unknown;
  file_item?: unknown;
}): Attachment | undefined {
  const image = item.type === 2 ? imageSchema.safeParse(item.image_item).data : undefined;
  const file = item.type === 4 ? fileSchema.safeParse(item.file_item).data : undefined;
  const media = image?.media ?? file?.media;
  if (!media || !(media.full_url || media.encrypt_query_param)) return;
  const size = Number(file?.len);
  return {
    id: randomUUID(),
    // A queued task can outlive the current poll or process. Store only its CDN reference.
    fileId: JSON.stringify({ ...media, aeskey: image?.aeskey }),
    name: file?.file_name || (image ? "image" : "attachment"),
    kind: image ? "image" : "file",
    size: Number.isSafeInteger(size) && size >= 0 ? size : null,
  };
}

function cdnUrl(endpoint: "upload" | "download", full?: string, param?: string, filekey?: string) {
  if (full && URL.canParse(full)) {
    const url = new URL(full);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      weixinOrigin.safeParse(url.origin).success
    )
      return url;
  }
  if (!param) throw new AttachmentError("Invalid WeChat media URL.");
  const url = new URL(endpoint, cdnBase);
  url.searchParams.set("encrypted_query_param", param);
  if (filekey) url.searchParams.set("filekey", filekey);
  return url;
}

function mediaKey(hex?: string, encoded?: string) {
  if (!hex && !encoded) return;
  const decoded = encoded ? Buffer.from(encoded, "base64") : undefined;
  if (!hex && decoded?.length === 16) return decoded;
  const key = hex || decoded?.toString("utf8");
  if (!key || !/^[\da-f]{32}$/iu.test(key)) throw new AttachmentError("Invalid WeChat media key.");
  return Buffer.from(key, "hex");
}

const referenceSchema = mediaSchema.extend({ aeskey: z.string().optional() });

export async function downloadWeixinAttachment(attachment: Attachment, signal: AbortSignal) {
  const ref = referenceSchema.parse(JSON.parse(attachment.fileId));
  const key = mediaKey(ref.aeskey, ref.aes_key);
  if (!key && attachment.kind !== "image") throw new AttachmentError("Missing WeChat file key.");
  const url = cdnUrl("download", ref.full_url, ref.encrypt_query_param);
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new AttachmentError("WeChat download failed. Resend the attachment.");
  }
  const body = response.body;
  if (!key) return body;
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return (async function* () {
    for await (const chunk of body) yield decipher.update(chunk);
    yield decipher.final();
  })();
}

const uploadSchema = z.object({
  upload_param: z.string().optional(),
  upload_full_url: z.string().optional(),
});

export async function uploadWeixinAttachment(
  config: WeixinConfig,
  attachment: AgentAttachment,
  signal: AbortSignal,
) {
  const bytes = await readOutgoingAttachment(attachment.path, maxAttachmentBytes);
  const image = attachment.kind === "image";
  const key = randomBytes(16);
  const filekey = randomBytes(16).toString("hex");
  const aeskey = key.toString("hex");
  // iLink specifies AES-128-ECB with PKCS#7 padding and the plaintext MD5.
  const cipher = createCipheriv("aes-128-ecb", key, null);
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const upload = await botRequest(
    config,
    "getuploadurl",
    {
      filekey,
      media_type: image ? 1 : 3,
      to_user_id: config.ownerId,
      rawsize: bytes.length,
      rawfilemd5: createHash("md5").update(bytes).digest("hex"),
      filesize: encrypted.length,
      no_need_thumb: true,
      aeskey,
    },
    uploadSchema,
    signal,
  );
  const url = cdnUrl("upload", upload.upload_full_url, upload.upload_param, filekey);
  const response = await fetch(url, {
    method: "POST",
    body: encrypted,
    headers: { "Content-Type": "application/octet-stream" },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  }).catch(() => {
    throw new WeixinError("cdn_unavailable");
  });
  await response.body?.cancel();
  const param = response.headers.get("x-encrypted-param");
  if (response.status !== 200 || !param) {
    if (response.status === 429 || response.status >= 500) throw new WeixinError(response.status);
    throw new AttachmentError("WeChat did not accept the upload.");
  }
  const media = {
    encrypt_query_param: param,
    aes_key: Buffer.from(aeskey).toString("base64"),
    encrypt_type: 1,
  };
  return image
    ? { type: 2, image_item: { media, mid_size: encrypted.length } }
    : { type: 4, file_item: { media, file_name: attachment.name, len: String(bytes.length) } };
}
