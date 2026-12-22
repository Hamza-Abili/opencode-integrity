import type { Assets, AuditResult, DriftEntry, Lockfile, LockStatus } from "./types.ts";
import { SCHEMA_VERSION } from "./types.ts";
import {
  compareStrings,
  hashText,
  own,
  readTextFile,
  stableStringify,
  toNullRecord,
  writeFileAtomic,
} from "./util.ts";
import { VERSION } from "./version.ts";

function sortRecord<T>(value: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => compareStrings(a, b)));
}

function sortAssets(assets: Assets): Assets {
  return {
    plugins: sortRecord(assets.plugins),
    mcp: Object.fromEntries(
      Object.entries(assets.mcp)
        .sort(([a], [b]) => compareStrings(a, b))
        .map(([name, asset]) => [
          name,
          { ...asset, tools: asset.tools === undefined ? undefined : sortRecord(asset.tools) },
        ])
    ),
    // An incomplete-scan marker is never pinned: it must drift on every check.
    skills: sortRecord(
      Object.fromEntries(
        Object.entries(assets.skills).filter(([, asset]) => asset.scanIncomplete !== true)
      )
    ),
  };
}

export function createLockfile(assets: Assets, opencode?: string, version = VERSION): Lockfile {
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedBy: `opencode-integrity@${version}`,
    opencode,
    assets: sortAssets(assets),
  };
}

export interface LockfileLoad {
  /** `missing`: no file; `invalid`: unreadable JSON or wrong schema. */
  readonly status: Exclude<LockStatus, "tampered">;
  readonly lockfile?: Lockfile;
  /** SHA-256 of the exact bytes read, for tamper detection. */
  readonly digest?: string;
}

/** Parse lockfile text; maps become null-prototype records keyed by own names only. */
export function parseLockfile(text: string): Lockfile | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== SCHEMA_VERSION || !isRecord(record.assets)) return undefined;
  const assets = record.assets;
  const mcp = toNullRecord<Assets["mcp"][string]>(assets.mcp);
  for (const [name, server] of Object.entries(mcp)) {
    if (!isRecord(server)) continue;
    mcp[name] = {
      ...server,
      tools: isRecord(server.tools) ? toNullRecord(server.tools) : undefined,
    };
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedBy: typeof record.generatedBy === "string" ? record.generatedBy : "unknown",
    opencode: typeof record.opencode === "string" ? record.opencode : undefined,
    assets: {
      plugins: toNullRecord(assets.plugins),
      mcp,
      skills: toNullRecord(assets.skills),
    },
  };
}

export async function loadLockfile(path: string): Promise<LockfileLoad> {
  const text = await readTextFile(path);
  if (text === undefined) return { status: "missing" };
  const digest = hashText(text);
  const lockfile = parseLockfile(text);
  return lockfile === undefined
    ? { status: "invalid", digest }
    : { status: "ok", lockfile, digest };
}

export async function readLockfile(path: string): Promise<Lockfile | undefined> {
  return (await loadLockfile(path)).lockfile;
}

/** Current on-disk digest of the lockfile, or undefined when it is missing. */
export async function lockfileDigest(path: string): Promise<string | undefined> {
  const text = await readTextFile(path);
  return text === undefined ? undefined : hashText(text);
}

/** Write the lockfile; returns the digest of the written bytes. */
export async function writeLockfile(path: string, lockfile: Lockfile): Promise<string> {
  const canonical = JSON.parse(stableStringify(lockfile)) as Lockfile;
  const text = `${JSON.stringify(canonical, null, 2)}\n`;
  await writeFileAtomic(path, text);
  return hashText(text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function diffAssets(locked: Assets, current: Assets, compareTools = true): DriftEntry[] {
  const drift: DriftEntry[] = [];

  for (const [id, asset] of Object.entries(current.plugins)) {
    const before = own(locked.plugins, id);
    if (before === undefined) {
      drift.push({
        asset: "plugin",
        id,
        change: "added",
        severity: "high",
        message: `new plugin ${id}`,
      });
      continue;
    }
    if (before.truncated === true || asset.truncated === true) {
      drift.push({
        asset: "plugin",
        id,
        change: "changed",
        field: "hash incomplete",
        severity: "high",
        message: `plugin ${id}: package too large to hash completely; reduce it or inspect manually`,
      });
      continue;
    }
    if (
      before.dependencyLockHash !== undefined &&
      before.dependencyLockHash !== asset.dependencyLockHash
    ) {
      drift.push({
        asset: "plugin",
        id,
        change: "changed",
        field: "dependencies",
        severity: "high",
        message: `plugin ${id}: installed dependency closure (package-lock.json) changed`,
      });
    }
    if (before.contentHash !== asset.contentHash || before.packageHash !== asset.packageHash) {
      const fields: string[] = [];
      if (before.version !== asset.version)
        fields.push(`version ${before.version ?? "?"} -> ${asset.version ?? "?"}`);
      if (before.contentHash !== asset.contentHash) fields.push("package content changed");
      drift.push({
        asset: "plugin",
        id,
        change: "changed",
        field: fields.join(", "),
        severity: "high",
        message: `plugin ${id}: ${fields.join(", ") || "content changed"}`,
      });
    }
    const added = (asset.capabilities ?? []).filter(
      (capability) => !(before.capabilities ?? []).includes(capability)
    );
    if (added.length > 0) {
      drift.push({
        asset: "plugin",
        id,
        change: "changed",
        field: `capabilities +${added.join(",")}`,
        severity: "high",
        message: `plugin ${id}: new capabilities ${added.join(", ")}`,
      });
    }
  }
  for (const id of Object.keys(locked.plugins)) {
    if (own(current.plugins, id) === undefined) {
      drift.push({
        asset: "plugin",
        id,
        change: "removed",
        severity: "low",
        message: `plugin ${id} removed`,
      });
    }
  }

  for (const [id, asset] of Object.entries(current.mcp)) {
    const before = own(locked.mcp, id);
    if (before === undefined) {
      drift.push({
        asset: "mcp",
        id,
        change: "added",
        severity: "high",
        message: `new MCP server ${id}`,
      });
      continue;
    }
    if (before.configHash !== asset.configHash) {
      drift.push({
        asset: "mcp",
        id,
        change: "changed",
        field: "config",
        severity: "medium",
        message: `MCP server ${id}: command, URL or environment changed`,
      });
    }
    if (!compareTools) continue;
    const beforeTools = before.tools ?? {};
    const currentTools = asset.tools ?? {};
    for (const [tool, toolAsset] of Object.entries(currentTools)) {
      const previous = own(beforeTools, tool);
      if (previous === undefined) {
        drift.push({
          asset: "mcp-tool",
          id: tool,
          parent: id,
          change: "added",
          severity: "high",
          message: `MCP server ${id}: new tool ${tool}${(toolAsset.suspicious ?? []).length > 0 ? ` [suspicious: ${(toolAsset.suspicious ?? []).join(", ")}]` : ""}`,
        });
        continue;
      }
      const fields: string[] = [];
      if (previous.descriptionHash !== toolAsset.descriptionHash) fields.push("description");
      if (previous.inputHash !== toolAsset.inputHash) fields.push("input schema");
      if (fields.length > 0 || previous.descriptorHash !== toolAsset.descriptorHash) {
        drift.push({
          asset: "mcp-tool",
          id: tool,
          parent: id,
          change: "changed",
          field: fields.join(", ") || "descriptor",
          severity: "high",
          message: `MCP server ${id}: tool ${tool} changed (${fields.join(", ") || "descriptor"})${(toolAsset.suspicious ?? []).length > 0 ? ` [suspicious: ${(toolAsset.suspicious ?? []).join(", ")}]` : ""}`,
        });
      }
    }
    for (const tool of Object.keys(beforeTools)) {
      if (own(currentTools, tool) === undefined) {
        drift.push({
          asset: "mcp-tool",
          id: tool,
          parent: id,
          change: "removed",
          severity: "medium",
          message: `MCP server ${id}: tool ${tool} removed`,
        });
      }
    }
  }
  for (const id of Object.keys(locked.mcp)) {
    if (own(current.mcp, id) === undefined) {
      drift.push({
        asset: "mcp",
        id,
        change: "removed",
        severity: "medium",
        message: `MCP server ${id} removed`,
      });
    }
  }

  for (const [id, asset] of Object.entries(current.skills)) {
    if (asset.scanIncomplete === true) {
      drift.push({
        asset: "skill",
        id,
        change: "changed",
        field: "truncated",
        severity: "high",
        message: `skill scan of ${asset.path} stopped at its directory limit; skills beyond it were not verified (remove the directory padding or inspect manually)`,
      });
      continue;
    }
    if ((asset.duplicates ?? []).length > 0) {
      drift.push({
        asset: "skill",
        id,
        change: "changed",
        field: "duplicate",
        severity: "high",
        message: `skill ${id}: defined in more than one location (${[asset.path, ...(asset.duplicates ?? [])].join(", ")}); only one is loaded`,
      });
    }
    const before = own(locked.skills, id);
    if (before === undefined) {
      drift.push({
        asset: "skill",
        id,
        change: "added",
        severity: "high",
        message: `new skill ${id}`,
      });
      continue;
    }
    if (before.truncated === true || asset.truncated === true) {
      drift.push({
        asset: "skill",
        id,
        change: "changed",
        field: "hash incomplete",
        severity: "high",
        message: `skill ${id}: directory too large to hash completely; inspect manually`,
      });
      continue;
    }
    if (
      before.contentHash !== asset.contentHash ||
      before.path !== asset.path ||
      before.directoryHash !== asset.directoryHash
    ) {
      const field =
        before.contentHash !== asset.contentHash
          ? "content"
          : before.path !== asset.path
            ? "path"
            : "files";
      drift.push({
        asset: "skill",
        id,
        change: "changed",
        field,
        severity: "high",
        message: `skill ${id}: ${field} changed${(asset.suspicious ?? []).length > 0 ? ` [suspicious: ${(asset.suspicious ?? []).join(", ")}]` : ""}`,
      });
    }
  }
  for (const [id, asset] of Object.entries(locked.skills)) {
    if (asset.scanIncomplete === true) continue;
    if (own(current.skills, id) === undefined) {
      drift.push({
        asset: "skill",
        id,
        change: "removed",
        severity: "low",
        message: `skill ${id} removed`,
      });
    }
  }

  return drift.sort((a, b) => compareStrings(a.asset, b.asset) || compareStrings(a.id, b.id));
}

export function audit(
  locked: Assets | undefined,
  current: Assets,
  warnings: readonly string[],
  compareTools = true,
  lockStatus?: LockStatus
): AuditResult {
  if (locked === undefined) {
    return {
      locked: false,
      lockStatus: lockStatus ?? "missing",
      ok: true,
      drift: [],
      warnings,
      assets: current,
    };
  }
  const drift = diffAssets(locked, current, compareTools);
  return {
    locked: true,
    lockStatus: "ok",
    ok: drift.length === 0,
    drift,
    warnings,
    assets: current,
    lockedAssets: locked,
  };
}

export function formatDrift(drift: readonly DriftEntry[]): string {
  if (drift.length === 0) return "no drift";
  return drift
    .map((entry) => {
      const icon = entry.change === "added" ? "+" : entry.change === "removed" ? "-" : "~";
      return `${icon} [${entry.severity}] ${entry.message}`;
    })
    .join("\n");
}

export function severityCounts(drift: readonly DriftEntry[]): Record<string, number> {
  const output: Record<string, number> = { high: 0, medium: 0, low: 0 };
  for (const entry of drift) output[entry.severity] = (output[entry.severity] ?? 0) + 1;
  return output;
}
