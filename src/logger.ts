import { pino } from "pino";
import { imPlugins } from "./im/registry.js";

export function createLogger() {
  const paths = new Set(["authorization", "*.authorization", "prompt", "*.prompt"]);
  for (const { id, secretFields } of imPlugins.values()) {
    for (const key of secretFields) {
      paths.add(key);
      paths.add(`*.${key}`);
      paths.add(`im.${id}.${key}`);
      paths.add(`*.im.${id}.${key}`);
    }
  }
  return pino({
    name: "tellrun",
    level: "info",
    redact: {
      paths: [...paths],
      censor: "[REDACTED]",
    },
  });
}
