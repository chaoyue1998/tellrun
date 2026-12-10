import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../src/config.js";

const agents = { codex: { path: "codex" } };
const telegram = { token: "1:example", ownerId: 42 };
const feishu = { appId: "cli_example", appSecret: "example", ownerOpenId: "ou_example" };

function configFile(t: TestContext, content: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "tellrun-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(content));
  return path;
}

test("plugin selection is required even when credentials are available", (t) => {
  const path = configFile(t, { agents, im: { telegram } });
  assert.throws(() => loadConfig({}, path), /enabledIms/);
  const env = {
    CODEX_PATH: "codex",
    TELEGRAM_BOT_TOKEN: telegram.token,
    TELEGRAM_OWNER_ID: String(telegram.ownerId),
  };
  assert.throws(() => loadConfig(env, `${path}.missing`), /enabledIms/);
  const config = loadConfig({ ...env, TELLRUN_IMS: "telegram" }, `${path}.missing`);
  assert.deepEqual(config.enabledIms, ["telegram"]);
  assert.deepEqual(config.im.telegram, telegram);
});

test("top-level platform credentials are rejected", (t) => {
  const path = configFile(t, { agents, platform: "telegram", telegram });
  const env = {
    TELLRUN_IMS: "telegram",
    TELEGRAM_BOT_TOKEN: telegram.token,
    TELEGRAM_OWNER_ID: String(telegram.ownerId),
  };
  assert.throws(() => loadConfig(env, path), /Invalid config/);
});

test("environment overrides can enable two plugins or select just one", (t) => {
  const path = configFile(t, { agents, enabledIms: ["telegram"], im: { telegram } });
  assert.deepEqual(loadConfig({}, path).enabledIms, ["telegram"]);
  const env = {
    TELLRUN_IMS: " telegram , feishu ",
    TELEGRAM_OWNER_ID: "84",
    FEISHU_APP_ID: feishu.appId,
    FEISHU_APP_SECRET: feishu.appSecret,
    FEISHU_OWNER_OPEN_ID: feishu.ownerOpenId,
    FEISHU_DOMAIN: "lark",
  };
  const config = loadConfig(env, path);
  assert.deepEqual(config.enabledIms, ["telegram", "feishu"]);
  assert.deepEqual(config.im.telegram, { ...telegram, ownerId: 84 });
  assert.deepEqual(config.im.feishu, { ...feishu, domain: "lark" });
  assert.throws(() => loadConfig({ ...env, TELEGRAM_OWNER_ID: "" }, path), /im.telegram.ownerId/);
  assert.throws(() => loadConfig({ ...env, FEISHU_APP_SECRET: "" }, path), /im.feishu.appSecret/);
  const single = loadConfig({ ...env, TELLRUN_IMS: "feishu", TELEGRAM_OWNER_ID: "" }, path);
  assert.deepEqual(single.enabledIms, ["feishu"]);
  assert.deepEqual(single.im.telegram, telegram);
});

test("the update proxy is independent of the Telegram proxy", (t) => {
  const proxyUrl = "https://telegram.example";
  const settings = {
    agents,
    enabledIms: ["telegram"],
    im: { telegram: { ...telegram, proxyUrl } },
  };
  assert.equal(loadConfig({}, configFile(t, settings)).updateProxyUrl, undefined);

  const updateProxyUrl = "https://updates.example";
  const path = configFile(t, { ...settings, updateProxyUrl });
  assert.equal(loadConfig({ TELEGRAM_PROXY_URL: "" }, path).updateProxyUrl, updateProxyUrl);
  const config = loadConfig({ TELLRUN_UPDATE_PROXY_URL: "" }, path);
  assert.equal(config.updateProxyUrl, "");
  assert.deepEqual(config.im.telegram, { ...telegram, proxyUrl });
});
