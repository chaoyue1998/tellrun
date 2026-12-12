import { createImRegistry } from "./plugin.js";
import { feishuPlugin } from "./plugins/feishu/index.js";
import { telegramPlugin } from "./plugins/telegram/index.js";
import { weixinPlugin } from "./plugins/weixin/index.js";

export const imPlugins = createImRegistry([telegramPlugin, feishuPlugin, weixinPlugin]);
const envPrefixes = Array.from(imPlugins.values(), (plugin) => plugin.envPrefix);

export function isImEnv(key: string) {
  return envPrefixes.some((prefix) => key.startsWith(prefix));
}
