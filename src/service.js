import { readFile } from "node:fs/promises";
import { atomicWrite, ensureDir, exists, run } from "./util.js";
import { dirname } from "node:path";

export const ISOLATED_SERVICE_NOTE = "service not managed in isolated mode";

/**
 * @typedef {{ kind: "systemd" | "launchd", run: typeof run }
 *   | { kind: "none", reason: "isolated" | "unsupported", note: string }} ServiceManager
 */

// The only source of a service-manager runner. An isolated root (CLAUDEX_HOME or
// CLIPROXY_OAUTH_HOME) shares systemd and launchd with the live installation, so it never
// gets the real systemctl or launchctl; only an explicitly injected runner can stand in.
/** @returns {ServiceManager} */
export function serviceManager(paths, { platform = process.platform, runCommand } = {}) {
  const injected = typeof runCommand === "function" && runCommand !== run;
  if (paths.isolated && !injected) return { kind: "none", reason: "isolated", note: ISOLATED_SERVICE_NOTE };
  const runner = injected ? runCommand : run;
  if (platform === "linux") return { kind: "systemd", run: runner };
  if (platform === "darwin") return { kind: "launchd", run: runner };
  return { kind: "none", reason: "unsupported", note: "automatic user services are not supported on this platform" };
}

export async function installService(paths, options = {}) {
  const manager = serviceManager(paths, options);
  if (manager.kind === "systemd") return installSystemd(paths, manager.run);
  if (manager.kind === "launchd") return installLaunchd(paths, manager.run);
  return { kind: "none", installed: false, note: manager.note };
}

async function installSystemd(paths, runCommand) {
  await writeSystemdUnit(paths);
  await runCommand("systemctl", ["--user", "daemon-reload"]);
  await runCommand("systemctl", ["--user", "enable", paths.serviceName]);
  await runCommand("systemctl", ["--user", "restart", paths.serviceName]);
  return { kind: "systemd", installed: true, path: paths.systemdUnit };
}

// The proxy copies plugins into TMPDIR before loading them, so TMPDIR is an
// owner-only directory rather than the shared /tmp (PrivateTmp does not apply
// to user services). Returns whether the unit changed.
async function writeSystemdUnit(paths) {
  await ensureDir(dirname(paths.systemdUnit));
  await ensureDir(paths.tmpDir);
  const unit = `[Unit]
Description=CLIProxyAPI OAuth proxy
After=network-online.target

[Service]
Type=simple
ExecStart=${systemdValue(paths.currentBinary)} -config ${systemdValue(paths.proxyConfig)}
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
Environment=TMPDIR=${systemdValue(paths.tmpDir)}

[Install]
WantedBy=default.target
`;
  if ((await exists(paths.systemdUnit)) && (await readFile(paths.systemdUnit, "utf8")) === unit) return false;
  await atomicWrite(paths.systemdUnit, unit, 0o600);
  return true;
}

async function installLaunchd(paths, runCommand) {
  await ensureDir(dirname(paths.launchdPlist));
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${paths.launchdLabel}</string>
  <key>ProgramArguments</key><array>
    <string>${xmlEscape(paths.currentBinary)}</string>
    <string>-config</string><string>${xmlEscape(paths.proxyConfig)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(paths.dataDir)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${xmlEscape(`${paths.stateDir}/proxy.log`)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(`${paths.stateDir}/proxy.err.log`)}</string>
</dict></plist>
`;
  await atomicWrite(paths.launchdPlist, plist, 0o600);
  const domain = `gui/${process.getuid()}`;
  await runCommand("launchctl", ["bootout", domain, paths.launchdPlist], { allowFailure: true });
  await runCommand("launchctl", ["bootstrap", domain, paths.launchdPlist]);
  return { kind: "launchd", installed: true, path: paths.launchdPlist };
}

export async function restartService(paths, options = {}) {
  const manager = serviceManager(paths, options);
  if (manager.kind === "systemd" && (await exists(paths.systemdUnit))) {
    // Existing quota hubs depend on the proxy; restart them with it without rewriting their setup.
    const services = [paths.serviceName];
    if (await exists(paths.hubSystemdUnit)) services.push(paths.hubServiceName);
    // Units from older claudex versions pick up current settings on restart.
    if (await writeSystemdUnit(paths)) await manager.run("systemctl", ["--user", "daemon-reload"]);
    await manager.run("systemctl", ["--user", "restart", ...services]);
    return { restarted: true };
  }
  if (manager.kind === "launchd" && (await exists(paths.launchdPlist))) {
    await manager.run("launchctl", ["kickstart", "-k", `gui/${process.getuid()}/${paths.launchdLabel}`]);
    return { restarted: true };
  }
  return { restarted: false, note: manager.note };
}

export async function stopService(paths, options = {}) {
  const manager = serviceManager(paths, options);
  if (manager.kind === "systemd" && (await exists(paths.systemdUnit))) {
    await manager.run("systemctl", ["--user", "stop", paths.serviceName], { allowFailure: true });
    return { stopped: true };
  }
  if (manager.kind === "launchd" && (await exists(paths.launchdPlist))) {
    await manager.run("launchctl", ["bootout", `gui/${process.getuid()}`, paths.launchdPlist], {
      allowFailure: true,
    });
    return { stopped: true };
  }
  return { stopped: false, note: manager.note };
}

export async function serviceStatus(paths, options = {}) {
  const manager = serviceManager(paths, options);
  if (manager.kind === "systemd" && (await exists(paths.systemdUnit))) {
    const result = await manager.run("systemctl", ["--user", "is-active", paths.serviceName], {
      allowFailure: true,
    });
    return { kind: "systemd", installed: true, active: result.stdout.trim() === "active" };
  }
  if (manager.kind === "launchd" && (await exists(paths.launchdPlist))) {
    const result = await manager.run(
      "launchctl",
      ["print", `gui/${process.getuid()}/${paths.launchdLabel}`],
      { allowFailure: true },
    );
    return { kind: "launchd", installed: true, active: result.code === 0 };
  }
  return { kind: "none", installed: false, active: false, ...(manager.note ? { note: manager.note } : {}) };
}

function systemdValue(value) {
  return `"${String(value).replaceAll("%", "%%").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
