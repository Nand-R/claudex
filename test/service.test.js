import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { delimiter, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { installQuotaHub } from "../src/hub.js";
import { ISOLATED_SERVICE_NOTE, installService, restartService, serviceStatus, stopService } from "../src/service.js";
import { resolvePaths } from "../src/paths.js";
import { atomicWrite, exists, run, shellQuote } from "../src/util.js";
import { fixtureManifest, temporaryRoot } from "../test-support/helpers.js";

const cli = fileURLToPath(new URL("../bin/claudex.js", import.meta.url));

test("systemd setup enables and restarts the service", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLIPROXY_OAUTH_HOME: root }, home: root, platform: "linux" });
  paths.systemdUnit = join(root, "systemd", "claudex.service");
  const calls = [];
  const runCommand = async (command, args) => {
    calls.push([command, ...args]);
    return { code: 0, stdout: "", stderr: "" };
  };

  await installService(paths, { platform: "linux", runCommand });

  const unit = await readFile(paths.systemdUnit, "utf8");
  assert.doesNotMatch(unit, /^WorkingDirectory=/m);
  // Plugins are copied into TMPDIR before loading, so it must not be the shared /tmp.
  assert.ok(unit.includes(`\nEnvironment=TMPDIR="${paths.tmpDir.replaceAll("\\", "\\\\")}"\n`));

  assert.deepEqual(calls, [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "claudex.service"],
    ["systemctl", "--user", "restart", "claudex.service"],
  ]);
});

test("failed initial setup can stop its package-owned service", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLIPROXY_OAUTH_HOME: root }, home: root, platform: "linux" });
  paths.systemdUnit = join(root, "claudex.service");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(paths.systemdUnit, "[Unit]\n");
  const calls = [];

  await stopService(paths, {
    platform: "linux",
    runCommand: async (command, args, options) => {
      calls.push({ command, args, options });
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  assert.deepEqual(calls[0].args, ["--user", "stop", "claudex.service"]);
  assert.equal(calls[0].options.allowFailure, true);
});

test("proxy upgrades restart an existing dependent quota hub without rewriting it", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root, platform: "linux" });
  const { atomicWrite } = await import("../src/util.js");
  const { restartService } = await import("../src/service.js");
  await atomicWrite(paths.systemdUnit, "proxy");
  await atomicWrite(paths.hubSystemdUnit, "existing hub");
  const calls = [];
  await restartService(paths, { platform: "linux", runCommand: async (command, args) => { calls.push([command, ...args]); return { code: 0 }; } });
  assert.deepEqual(calls, [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "restart", "claudex.service", "claudex-hub.service"],
  ]);
  assert.equal(await readFile(paths.hubSystemdUnit, "utf8"), "existing hub");
});

test("restart refreshes a unit written by an older claudex", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLIPROXY_OAUTH_HOME: root }, home: root, platform: "linux" });
  paths.systemdUnit = join(root, "systemd", "claudex.service");
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(root, "systemd"));
  await writeFile(paths.systemdUnit, "[Service]\nPrivateTmp=true\n");
  const calls = [];
  const runCommand = async (command, args) => {
    calls.push([command, ...args]);
    return { code: 0, stdout: "", stderr: "" };
  };

  await restartService(paths, { platform: "linux", runCommand });
  await restartService(paths, { platform: "linux", runCommand });

  assert.match(await readFile(paths.systemdUnit, "utf8"), /^Environment=TMPDIR=/m);
  assert.deepEqual(calls, [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "restart", "claudex.service"],
    ["systemctl", "--user", "restart", "claudex.service"],
  ]);
});

// 2026-12-24: a CLI test set only CLAUDEX_HOME, so setup wrote the live ~/.config/systemd unit,
// pointed it at a temp dir and restarted the real proxy through the real systemctl.
test("an isolated root keeps every service file inside it on each platform", async (t) => {
  const root = await temporaryRoot(t);
  const home = join(root, "real-home");
  const isolatedRoot = join(root, "isolated");
  for (const variable of ["CLAUDEX_HOME", "CLIPROXY_OAUTH_HOME"]) {
    for (const platform of ["linux", "darwin"]) {
      const paths = resolvePaths({ env: { [variable]: isolatedRoot }, home, platform });
      for (const path of [paths.systemdUnit, paths.hubSystemdUnit, paths.launchdPlist]) {
        assert.ok(path.startsWith(isolatedRoot + sep), `${variable} ${platform}: ${path}`);
      }
    }
  }
});

test("isolated service operations never reach the real service manager", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root, platform: "linux" });
  await atomicWrite(paths.systemdUnit, "proxy");
  await atomicWrite(paths.launchdPlist, "proxy");
  // The suite forbids the real systemctl, so any attempt rejects instead of returning.
  for (const platform of ["linux", "darwin"]) {
    assert.deepEqual(await installService(paths, { platform }), { kind: "none", installed: false, note: ISOLATED_SERVICE_NOTE });
    assert.deepEqual(await restartService(paths, { platform }), { restarted: false, note: ISOLATED_SERVICE_NOTE });
    assert.deepEqual(await stopService(paths, { platform }), { stopped: false, note: ISOLATED_SERVICE_NOTE });
    assert.equal((await serviceStatus(paths, { platform })).note, ISOLATED_SERVICE_NOTE);
  }
  assert.equal(await readFile(paths.systemdUnit, "utf8"), "proxy");
  await assert.rejects(installQuotaHub(paths, fixtureManifest(), { platform: "linux" }), /service not managed in isolated mode/);
});

test("the test suite refuses real systemctl and launchctl", async () => {
  await assert.rejects(run("systemctl", ["--user", "daemon-reload"]), /CLAUDEX_FORBID_SERVICE_MANAGER/);
  await assert.rejects(run("/bin/launchctl", ["list"]), /CLAUDEX_FORBID_SERVICE_MANAGER/);
});

test("isolated CLI setup leaves the user's systemd alone", { skip: process.platform === "win32" }, async (t) => {
  const root = await temporaryRoot(t);
  const home = join(root, "home");
  const shims = join(root, "shims");
  const log = join(root, "service-manager.log");
  await mkdir(join(home, ".config"), { recursive: true });
  // Stand-ins on PATH record any call, so even a regression only touches this temp root.
  for (const name of ["systemctl", "launchctl"]) {
    await atomicWrite(join(shims, name), `#!/bin/sh\necho "${name} $*" >> ${shellQuote(log)}\n`, 0o700);
  }
  const binary = join(root, "fake-proxy");
  await atomicWrite(binary, '#!/bin/sh\necho "-codex-login -codex-device-login -claude-login -config"\n', 0o700);
  const env = {
    CLAUDEX_HOME: join(root, "isolated"), HOME: home, PATH: `${shims}${delimiter}${process.env.PATH}`,
    // Off here, so this proves the structure rather than the suite's tripwire.
    CLAUDEX_FORBID_SERVICE_MANAGER: "",
  };
  const result = await run(process.execPath, [cli, "setup", "--binary", binary, "--port", "19419"], { env, allowFailure: true });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /service not managed in isolated mode/);
  assert.equal(await exists(log), false);
  assert.deepEqual(await readdir(join(home, ".config")), []);
});
