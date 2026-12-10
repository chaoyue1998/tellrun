import { createImRegistry } from "./plugin.js";
import { feishuPlugin } from "./plugins/feishu/index.js";
import { telegramPlugin } from "./plugins/telegram/index.js";

export const imPlugins = createImRegistry([telegramPlugin, feishuPlugin]);
const envPrefixes = Array.from(imPlugins.values(), (plugin) => plugin.envPrefix);

export function isImEnv(key: string) {
  return envPrefixes.some((prefix) => key.startsWith(prefix));
}
