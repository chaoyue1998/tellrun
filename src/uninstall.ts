import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import which from "which";
import { appDirectory } from "./config.js";
import { manageService } from "./service.js";

const managedWrapperMarker = "# Managed by tellrun install.sh";

function findManagedWrapper(packageDirectory: string) {
  const wrapperPath = join(homedir(), ".local", "bin", "tellrun");
  const stat = lstatSync(wrapperPath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 4_096) return undefined;
  try {
    const content = readFileSync(wrapperPath, "utf8");
    if (!content.includes(managedWrapperMarker)) return undefined;
    const match = content.match(/^ENTRY='((?:[^']|'\\'')*)'$/m);
    if (!match?.[1]) return undefined;
    const entryPath = match[1].replaceAll("'\\''", "'");
    if (realpathSync(entryPath) === join(packageDirectory, "dist", "cli.js")) return wrapperPath;
  } catch {}
  return undefined;
}

export async function uninstall() {
  const packageDirectory = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
  const prefix = dirname(dirname(dirname(packageDirectory)));
  const globalInstall = packageDirectory === join(prefix, "lib", "node_modules", "tellrun");

  const env = {
    ...process.env,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  };
  let npm: string | undefined;
  if (globalInstall) {
    const executable = await which("npm", { path: env.PATH, nothrow: true });
    if (!executable)
      throw new Error("npm not found. Install npm, then run tellrun uninstall again.");
    npm = executable;

    try {
      const { stdout } = await promisify(execFile)(npm, ["root", "--global", "--prefix", prefix], {
        env,
        timeout: 10_000,
      });
      if (realpathSync(join(stdout.trim(), "tellrun")) !== packageDirectory)
        throw new Error("Install path mismatch.");
    } catch {
      throw new Error(
        "Cannot check the npm install path. Check npm settings and try again. Service and package unchanged.",
      );
    }
  }

  const managedWrapper = globalInstall ? findManagedWrapper(packageDirectory) : undefined;
  await manageService("uninstall");
  if (npm) {
    let stderr: string;
    try {
      ({ stderr } = await promisify(execFile)(
        npm,
        [
          "uninstall",
          "--global",
          "--prefix",
          prefix,
          "--loglevel=warn",
          "--color=false",
          "tellrun",
        ],
        { cwd: prefix, env, timeout: 120_000 },
      ));
    } catch {
      throw new Error(
        `Service removed, but npm uninstall failed. Check permissions and retry with npm directly; the tellrun command may already be removed.\nInstall prefix: ${prefix}\nData kept at: ${appDirectory}`,
      );
    }
    if (
      lstatSync(packageDirectory, { throwIfNoEntry: false }) ||
      /\bwarn\s+cleanup\b/i.test(stderr)
    ) {
      throw new Error(
        `Service removed, but npm package cleanup is incomplete. Check for remaining tellrun files, including hidden .tellrun-* entries, in ${dirname(packageDirectory)} and ${join(prefix, "bin")}.\nData kept at: ${appDirectory}`,
      );
    }
    if (managedWrapper) {
      try {
        rmSync(managedWrapper, { force: true });
      } catch {}
    }
    console.log("Tellrun service and npm package removed.");
  } else {
    console.log(
      `Source or local installation kept at ${packageDirectory}. Remove it through your project or package manager if no longer needed.`,
    );
  }
  console.log(`Data kept at ${appDirectory}. Delete this folder yourself if no longer needed.`);
}
