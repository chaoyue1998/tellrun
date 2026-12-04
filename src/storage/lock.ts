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

function linuxStartTime(pid: number) {
  const stat = readProc(`/proc/${pid}/stat`);
  const endOfName = stat?.lastIndexOf(") ") ?? -1;
  if (!stat || endOfName === -1) return undefined;
  const startTime = stat.slice(endOfName + 2).split(" ")[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : undefined;
}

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

export function acquireLock(path: string) {
  const lock = `${path}.lock`;
  const bootId =
    process.platform === "linux" ? readProc("/proc/sys/kernel/random/boot_id")?.trim() : undefined;
  const startTime = bootId ? linuxStartTime(process.pid) : undefined;
  const identity = bootId && startTime ? `.${bootId}.${startTime}` : "";
  if (process.platform === "linux" && !identity)
    throw new Error("Cannot read Linux process identity. Check /proc permissions.");
  const owner = `${process.pid}-${randomUUID()}${identity}`;
  let owned = false;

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
