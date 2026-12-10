import * as p from "@clack/prompts";
import { CommanderError } from "commander";

export function requireAnswer<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value) || typeof value === "symbol") {
    p.cancel("Setup cancelled. Config unchanged.");
    throw new CommanderError(130, "setup.cancelled", "Setup cancelled.");
  }
  return value as Exclude<T, symbol>;
}
