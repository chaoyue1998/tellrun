import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appDirectory } from "../config.js";
import { type CronConfig, cronConfigSchema, type SavedState, stateSchema } from "../core/schema.js";
import { writeJson } from "./json.js";
import { acquireLock } from "./lock.js";

function readJson(path: string) {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function openStore(path = join(appDirectory, "state.json")) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (dirname(path) === appDirectory) chmodSync(appDirectory, 0o700);
  const release = acquireLock(path);
  const cronPath = join(dirname(path), "cron.json");
  let usable = true;

  try {
    let initialState: SavedState | undefined;
    try {
      const contents = readJson(path);
      if (contents !== undefined) {
        initialState = stateSchema.parse(contents);
        chmodSync(path, 0o600);
      }
    } catch {
      throw new Error(
        "Invalid or incompatible state.json; file unchanged. Check it or move it aside to start fresh.",
      );
    }

    let cronSource: string;
    function readCrons(): CronConfig {
      try {
        cronSource = readFileSync(cronPath, "utf8");
        return cronConfigSchema.parse(JSON.parse(cronSource));
      } catch {
        throw new Error("Invalid or unreadable cron.json. Check the file and try again.");
      }
    }

    try {
      chmodSync(cronPath, 0o600);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      writeJson(cronPath, { nextCronId: 1, crons: [] });
    }

    return {
      initialState,
      readCrons,
      saveCrons(config: CronConfig) {
        const schedules = cronConfigSchema.parse(config);
        try {
          if (readFileSync(cronPath, "utf8") !== cronSource)
            return "cron.json changed during the command. Check the file and try again.";
          writeJson(cronPath, schedules);
        } catch {
          return "Cannot save cron.json. Check the file and permissions, then try again.";
        }
      },
      save(state: SavedState) {
        if (!usable) throw new Error("State storage unavailable. Restart the service.");
        const saved = stateSchema.parse(state);
        try {
          writeJson(path, saved);
        } catch (error) {
          usable = false;
          throw Object.assign(
            new Error("Cannot save state. Check disk space and permissions.", {
              cause: error,
            }),
            { code: "STATE_WRITE_FAILED" },
          );
        }
      },
      close() {
        usable = false;
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

export type Store = ReturnType<typeof openStore>;
