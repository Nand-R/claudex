import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { platformKey } from "./paths.js";

const bundledManifest = fileURLToPath(new URL("../channel/stable.json", import.meta.url));

export async function loadManifest(path = bundledManifest) {
  const manifest = JSON.parse(await readFile(path, "utf8"));
  validateManifest(manifest);
  return manifest;
}

export function validateManifest(manifest) {
  if (manifest?.schemaVersion !== 1) throw new Error("unsupported channel manifest schema");
  for (const field of ["version", "commit", "repository", "tag", "assets"]) {
    if (manifest.proxy?.[field] === undefined) throw new Error(`channel manifest missing proxy.${field}`);
  }
  for (const model of ["opus", "fable"]) {
    if (!manifest.models?.[model]?.upstream || !manifest.models?.[model]?.alias) {
      throw new Error(`channel manifest missing models.${model}`);
    }
  }
  for (const [model, entry] of Object.entries(manifest.models)) {
    if (!entry?.upstream || !entry?.alias) throw new Error(`channel manifest missing models.${model}`);
    if (entry.preview !== undefined && typeof entry.preview !== "boolean") throw new Error(`channel manifest has invalid models.${model}.preview`);
  }
  const testedClaude = manifest.compatibility?.claudeCode?.tested;
  if (!Array.isArray(testedClaude) || testedClaude.length === 0) {
    throw new Error("channel manifest must contain a tested Claude Code version");
  }
  claudeModelAliases(manifest);
  return manifest;
}

export function claudeModelAliases(manifest) {
  const aliases = manifest.compatibility?.claudeModelAliases ?? [];
  if (!Array.isArray(aliases)) throw new Error("channel manifest has invalid compatibility.claudeModelAliases");
  const seen = new Set();
  return aliases.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
        typeof entry.name !== "string" || !entry.name ||
        typeof entry.alias !== "string" || !entry.alias ||
        (entry.displayName !== undefined && (typeof entry.displayName !== "string" || !entry.displayName))) {
      throw new Error(`channel manifest has invalid compatibility.claudeModelAliases[${index}]`);
    }
    if (entry.name === entry.alias) {
      throw new Error(`channel manifest has redundant compatibility.claudeModelAliases[${index}]`);
    }
    if (seen.has(entry.alias)) {
      throw new Error(`channel manifest has duplicate compatibility.claudeModelAliases alias: ${entry.alias}`);
    }
    seen.add(entry.alias);
    return { name: entry.name, alias: entry.alias, ...(entry.displayName ? { displayName: entry.displayName } : {}) };
  });
}

export function assetForPlatform(manifest, target) {
  const key = platformKey(target);
  const asset = manifest.proxy.assets[key];
  if (!asset?.url || !/^[a-f0-9]{64}$/.test(asset.sha256 ?? "")) {
    throw new Error(`stable channel has no verified asset for ${key}`);
  }
  if (asset.compression !== undefined && !["gzip", "tar.gz", "zip"].includes(asset.compression)) {
    throw new Error(`stable channel has unsupported compression for ${key}`);
  }
  if (asset.compression !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(asset.archiveSha256 ?? "") || !Number.isSafeInteger(asset.archiveBytes) || asset.archiveBytes <= 0) {
      throw new Error(`stable channel has invalid archive metadata for ${key}`);
    }
  }
  if (["tar.gz", "zip"].includes(asset.compression) && asset.executable !== (key.startsWith("win32-") ? "cli-proxy-api.exe" : "cli-proxy-api")) {
    throw new Error(`stable channel has invalid executable for ${key}`);
  }
  return { key, ...asset };
}
