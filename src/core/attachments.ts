import { constants, open, realpath, stat } from "node:fs/promises";

export const maxAttachmentBytes = 20 * 1024 * 1024;
export const sandboxFileRoot = "/mnt/data";

export class AttachmentError extends Error {}

export function detectImageMimeType(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    return "image/png";
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")))
    return "image/jpeg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6)))
    return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  return undefined;
}

// Read the same regular file that was validated, including when an upload is retried.
export async function readOutgoingAttachment(path: string, maxBytes: number) {
  const sandboxFile = path.startsWith(`${sandboxFileRoot}/`);
  if (sandboxFile) {
    const resolved = await realpath(path).catch(() => {
      throw new AttachmentError("无法读取附件，请确认文件存在且可读。");
    });
    if (resolved !== path) throw new AttachmentError("附件路径必须指向 /mnt/data 下的实际文件。");
  }
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => {
    throw new AttachmentError("无法读取附件，请确认文件存在且可读。");
  });
  try {
    const info = await file.stat();
    if (sandboxFile) {
      const current = await stat(path);
      if (current.dev !== info.dev || current.ino !== info.ino || (await realpath(path)) !== path)
        throw new AttachmentError("附件路径必须指向 /mnt/data 下的实际文件。");
    }
    if (!info.isFile() || info.nlink !== 1 || !info.size)
      throw new AttachmentError("附件必须是非空的独立文件。");
    if (info.size > maxBytes)
      throw new AttachmentError(`附件超过 ${maxBytes / 1024 ** 2} MB 上传上限。`);
    const bytes = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size || (await file.stat()).mtimeMs !== info.mtimeMs)
      throw new AttachmentError("读取时附件发生变化，请重新导出。");
    return bytes;
  } catch (error) {
    if (error instanceof AttachmentError) throw error;
    throw new AttachmentError("无法读取附件。");
  } finally {
    await file.close();
  }
}
