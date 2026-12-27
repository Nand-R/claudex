import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests share the user's systemd and launchd with the live proxy. Any real systemctl or
// launchctl call from a test, or from a CLI it spawns, now throws instead.
process.env.CLAUDEX_FORBID_SERVICE_MANAGER = "1";

export async function temporaryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "claudex-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export function fixtureManifest() {
  return {
    schemaVersion: 1,
    proxy: { version: "v-test", upstreamVersion: "v-test", commit: "abc", repository: "example/repo", tag: "v-test", assets: {} },
    models: {
      opus: { upstream: "claude-opus-5", alias: "claude-opus-5", displayName: "Opus" },
      fable: { upstream: "claude-fable-5-2", alias: "claude-fable-5-2", displayName: "Fable" },
    },
    compatibility: {
      claudeCode: {
        tested: ["2.1.257"],
        requiredCapabilities: ["--append-system-prompt"],
        optionalCapabilities: ["--exclude-dynamic-system-prompt-sections"],
      },
      cliProxyAPI: { requiredCapabilities: ["-codex-login", "-codex-device-login", "-config"] },
    },
  };
}
