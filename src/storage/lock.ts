import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** Linux 进程退出或 procfs 受限时，交由调用方保守处理。 */
function readProc(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["ENOENT", "EACCES", "EPERM"].includes(String(error.code))
    )
      return undefined;
    throw error;
  }
}

/** stat 的第 22 项是进程启动时刻，进程名内也可能包含空格和右括号。 */
function linuxStartTime(pid: number) {
  const stat = readProc(`/proc/${pid}/stat`);
  const endOfName = stat?.lastIndexOf(") ") ?? -1;
  if (!stat || endOfName === -1) return undefined;
  const startTime = stat.slice(endOfName + 2).split(" ")[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : undefined;
}

/** 确认 PID 仍存在，Linux 同时核对启动时刻；无法确认失效时保留锁。 */
function ownerIsRunning(pid: number, previousStartTime: string | undefined) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    if (error.code === "ESRCH") return false;
    if (error.code !== "EPERM") throw error;
  }
  if (previousStartTime === undefined) return true;
  const startTime = linuxStartTime(pid);
  return startTime === undefined || startTime === previousStartTime;
}

/** 取得状态文件的单实例锁，返回仅释放本实例所有权的函数。 */
export function acquireLock(path: string) {
  const lock = `${path}.lock`;
  const bootId =
    process.platform === "linux" ? readProc("/proc/sys/kernel/random/boot_id")?.trim() : undefined;
  const startTime = bootId ? linuxStartTime(process.pid) : undefined;
  const identity = bootId && startTime ? `.${bootId}.${startTime}` : "";
  if (process.platform === "linux" && !identity)
    throw new Error("Cannot read Linux process identity. Check /proc permissions.");
  /** 进程身份随所有权文件名一起创建，避免读取到不完整的记录。 */
  const owner = `${process.pid}-${randomUUID()}${identity}`;
  let owned = false;

  /** 只删除本实例的所有权文件；非空目录不能被另一个退出中的实例移除。 */
  function release() {
    if (!owned) return;
    rmSync(join(lock, owner), { force: true });
    owned = false;
    try {
      rmdirSync(lock);
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          "code" in error &&
          ["ENOENT", "ENOTEMPTY"].includes(String(error.code))
        )
      )
        throw error;
    }
  }

  try {
    /** mkdir 竞争唯一写入者；回收残留锁前先确认原进程已退出。 */
    for (let attempt = 0; attempt < 3 && !owned; attempt++) {
      try {
        mkdirSync(lock, { mode: 0o700 });
        writeFileSync(join(lock, owner), "", { flag: "wx", mode: 0o600 });
        owned = true;
        if (readdirSync(lock).length !== 1) throw new Error("State lock busy. Try again.");
      } catch (error) {
        if (owned || !(error instanceof Error && "code" in error && error.code === "EEXIST"))
          throw error;
        try {
          const owners = readdirSync(lock);
          if (owners.length === 0 && Date.now() - statSync(lock).mtimeMs > 30_000) {
            rmdirSync(lock);
            continue;
          }
          const previous = owners.length === 1 ? owners[0] : undefined;
          const [, pid, previousBootId, previousStartTime] =
            previous?.match(/^([1-9]\d*)-[0-9a-f-]+(?:\.([0-9a-f-]+)\.(\d+))?$/) ?? [];
          if (!previous || !pid || Boolean(bootId) !== Boolean(previousBootId))
            throw new Error("State lock initializing or invalid. Check for another instance.");
          if (bootId === previousBootId && ownerIsRunning(Number(pid), previousStartTime))
            throw new Error("Another Tellrun instance is running. Stop it first.");
          /** 只有成功移除原所有权文件的实例才能回收目录，避免竞争时删除新锁。 */
          unlinkSync(join(lock, previous));
          rmdirSync(lock);
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              "code" in error &&
              ["ENOENT", "ENOTEMPTY"].includes(String(error.code))
            )
          )
            throw error;
        }
      }
    }
    if (!owned) throw new Error("Cannot acquire state lock. Try again.");
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
