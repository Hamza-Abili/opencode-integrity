import {
  mcpConfigAsset,
  mcpToolsForServer,
  pluginAsset,
  scanSkills,
  skillAssetFromInfo,
  skillDirectory,
  toolID,
} from "./assets.ts";
import { filterAssets, filterIgnored } from "./audit.ts";
import {
  loadGlobalMcpConfig,
  loadOutsideMcpConfig,
  loadProjectConfig,
  mergeMcpMaps,
  pluginAssetKey,
} from "./config.ts";
import { audit, createLockfile, loadLockfile, writeLockfile } from "./lockfile.ts";
import type { Assets, AuditResult, Lockfile, LockStatus, Options } from "./types.ts";
import { hashDirectory, isInside, isInsideReal, nullRecord, own } from "./util.ts";
import { VERSION as PLUGIN_VERSION } from "./version.ts";

export interface RuntimeContext {
  readonly app?: { readonly version?: string };
  readonly plugin?: { list(): Promise<unknown> };
  readonly mcp?: { list(): Promise<unknown> };
  readonly skill?: { list(): Promise<unknown> };
  readonly tool?: { list(): Promise<readonly unknown[]> };
}

/**
 * Inputs only the V2 adapter can observe through its transforms: the MCP
 * configuration exactly as OpenCode resolved it (substitutions expanded,
 * global/parent/managed merged) and MCP tool descriptors seen before
 * quarantine removed them from `ctx.tool.list()`.
 */
export interface RuntimeOverrides {
  readonly mcpConfigs?: ReadonlyArray<readonly [string, unknown]>;
  readonly tools?: readonly unknown[];
  /** Skills seen by the skill transform before quarantine removed them. */
  readonly skills?: readonly unknown[];
}

interface RuntimeData {
  readonly plugins: readonly unknown[];
  readonly mcpNames: readonly string[];
  readonly skills: readonly unknown[];
  readonly tools: readonly unknown[];
  readonly version?: string;
}

export function dataArray(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "object" && value !== null) {
    const data = (value as { data?: unknown }).data;
    if (Array.isArray(data)) return data;
  }
  return [];
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function readRuntime(ctx: RuntimeContext, include: readonly string[]): Promise<RuntimeData> {
  const plugins =
    include.includes("plugins") && ctx.plugin !== undefined
      ? dataArray(await ctx.plugin.list())
      : [];
  const mcp =
    include.includes("mcp") && ctx.mcp !== undefined ? dataArray(await ctx.mcp.list()) : [];
  const skills =
    include.includes("skills") && ctx.skill !== undefined ? dataArray(await ctx.skill.list()) : [];
  const tools =
    include.includes("mcp") && ctx.tool !== undefined ? ((await ctx.tool.list()) ?? []) : [];
  const mcpNames = mcp
    .map((entry) =>
      typeof object(entry).name === "string" ? (object(entry).name as string) : undefined
    )
    .filter((entry): entry is string => entry !== undefined);
  return { plugins, mcpNames, skills, tools, version: ctx.app?.version };
}

export interface RuntimeSnapshot {
  readonly assets: Assets;
  readonly warnings: readonly string[];
  readonly version?: string;
  /** Assets OpenCode loaded that are outside the lock's scope (not verified). */
  readonly unscoped: { readonly mcp: readonly string[]; readonly skills: readonly string[] };
  /** Repository root used as the project scope. */
  readonly scopeRoot: string;
}

/** Merge live tools with descriptors observed before quarantine (observed wins). */
function mergeTools(live: readonly unknown[], observed: readonly unknown[] = []): unknown[] {
  const output = new Map<string, unknown>();
  for (const tool of live) {
    const id = toolID(object(tool));
    if (id.length > 0) output.set(id, tool);
  }
  for (const tool of observed) {
    const id = toolID(object(tool));
    if (id.length > 0) output.set(id, tool);
  }
  return [...output.values()];
}

/** Collect the assets OpenCode actually loaded, including live MCP tool descriptors. */
export async function collectRuntime(
  ctx: RuntimeContext,
  directory: string,
  home: string,
  options?: Pick<Options, "include" | "includeGlobal">,
  overrides: RuntimeOverrides = {}
): Promise<RuntimeSnapshot> {
  const include = options?.include ?? ["plugins", "mcp", "skills"];
  const runtime = await readRuntime(ctx, include);
  const config = await loadProjectConfig(directory, { home });
  const includeGlobal = options?.includeGlobal === true;
  const projectTargets = new Set(config.plugins.map((ref) => ref.target));
  const warnings = [...config.warnings];
  const plugins = nullRecord<Assets["plugins"][string]>();

  for (const entry of runtime.plugins) {
    const source = object(object(entry).source);
    const ref =
      source.type === "local" && typeof source.path === "string"
        ? { target: source.path, localPath: source.path }
        : source.type === "package" && typeof source.target === "string"
          ? {
              target: source.target,
              version: typeof source.version === "string" ? source.version : undefined,
            }
          : undefined;
    if (ref === undefined) continue;
    const id = pluginAssetKey(ref, directory);
    const included =
      includeGlobal ||
      projectTargets.has(ref.target) ||
      (source.type === "local" &&
        typeof source.path === "string" &&
        isInsideReal(config.scopeRoot, source.path));
    if (!included) continue;
    const result = await pluginAsset(id, ref, directory, home, includeGlobal);
    if (result.asset !== undefined) plugins[id] = result.asset;
    if (result.warning !== undefined) warnings.push(result.warning);
  }

  const mcp = nullRecord<Assets["mcp"][string]>();
  const unscopedMcp: string[] = [];
  const projectServers = new Set(Object.keys(config.mcp));
  let entries: ReadonlyArray<readonly [string, unknown]>;
  if (overrides.mcpConfigs !== undefined) {
    entries = overrides.mcpConfigs;
  } else {
    let mcpConfig = config.mcp;
    if (includeGlobal) {
      const globalConfig = await loadGlobalMcpConfig(home);
      const outsideConfig = await loadOutsideMcpConfig(directory, { home });
      warnings.push(...globalConfig.warnings, ...outsideConfig.warnings);
      mcpConfig = mergeMcpMaps(globalConfig.mcp, outsideConfig.mcp, config.mcp);
    }
    entries = Object.entries(mcpConfig).filter(
      ([name]) => runtime.mcpNames.length === 0 || runtime.mcpNames.includes(name)
    );
  }
  const tools = mergeTools(runtime.tools, overrides.tools);
  const servers = entries.map(([name]) => name);
  for (const [name, value] of entries) {
    const asset = mcpConfigAsset(name, value);
    if (asset === undefined) continue;
    if (!includeGlobal && !projectServers.has(name)) {
      unscopedMcp.push(name);
      continue;
    }
    const serverTools = mcpToolsForServer(tools, name, servers);
    mcp[name] = {
      ...asset,
      tools: serverTools,
      toolsSource: Object.keys(serverTools).length > 0 ? "runtime" : "none",
    };
  }

  const skills = nullRecord<Assets["skills"][string]>();
  const unscopedSkills: string[] = [];
  const skillEntries = new Map<string, unknown>();
  for (const entry of [...runtime.skills, ...(overrides.skills ?? [])]) {
    const id = object(entry).id;
    if (typeof id === "string") skillEntries.set(id, entry);
  }
  for (const entry of skillEntries.values()) {
    const value = object(entry);
    const entryPath = typeof value.path === "string" ? value.path : "";
    if (entryPath.startsWith("skill://")) continue;
    if (!includeGlobal && !isInside(config.scopeRoot, entryPath)) {
      if (typeof value.id === "string") unscopedSkills.push(value.id);
      continue;
    }
    const pair = await skillAssetFromInfo(entry, directory);
    if (pair !== undefined) skills[pair[0]] = pair[1];
  }
  if (include.includes("skills")) {
    // V1 loads skill files V2 skips (nested SKILL.md, dot directories under
    // .claude/.agents, ...). The static scan locks them, so keep them here too
    // and a CLI lock does not look "removed" on V2.
    const onDisk = await scanSkills(directory, [], { includeGlobal, home });
    for (const [id, asset] of Object.entries(onDisk)) {
      if (own(skills, id) === undefined && !unscopedSkills.includes(id)) skills[id] = asset;
    }
  }

  if (unscopedMcp.length > 0 || unscopedSkills.length > 0) {
    warnings.push(
      `outside the project scope and not verified (set includeGlobal to lock them): ${[
        ...unscopedMcp.map((name) => `mcp:${name}`),
        ...unscopedSkills.map((id) => `skill:${id}`),
      ].join(", ")}`
    );
  }

  return {
    assets: filterAssets({ plugins, mcp, skills }, include),
    warnings,
    version: runtime.version,
    unscoped: { mcp: unscopedMcp, skills: unscopedSkills },
    scopeRoot: config.scopeRoot,
  };
}

export interface RuntimeAudit extends AuditResult {
  readonly snapshot: RuntimeSnapshot;
  readonly lockfile?: Lockfile;
}

export async function inspectRuntime(
  ctx: RuntimeContext,
  options: Options,
  directory: string,
  home: string,
  lock?: { readonly lockfile?: Lockfile; readonly status: LockStatus },
  overrides: RuntimeOverrides = {}
): Promise<RuntimeAudit> {
  const snapshot = await collectRuntime(ctx, directory, home, options, overrides);
  const loaded: { lockfile?: Lockfile; status: LockStatus } =
    lock ?? (await loadLockfile(options.lockfile));
  const lockfile = loaded.status === "ok" ? loaded.lockfile : undefined;
  const filteredLock =
    lockfile === undefined ? undefined : filterAssets(lockfile.assets, options.include);
  const result = audit(filteredLock, snapshot.assets, snapshot.warnings, true, loaded.status);
  const drift = filterIgnored(result.drift, options.ignore);
  return {
    ...result,
    drift,
    ok: drift.length === 0,
    snapshot,
    lockfile,
  };
}

/**
 * Keep previously locked tool descriptors for a server whose configuration is
 * unchanged but which reported no tools now (not connected yet, or disabled
 * this session), instead of locking an empty set.
 */
function keepUnobservedTools(current: Assets, previous?: Lockfile): Assets {
  if (previous === undefined) return current;
  const mcp = nullRecord<Assets["mcp"][string]>();
  for (const [name, asset] of Object.entries(current.mcp)) {
    const old = own(previous.assets.mcp, name);
    mcp[name] =
      Object.keys(asset.tools ?? {}).length === 0 &&
      old !== undefined &&
      old.configHash === asset.configHash &&
      Object.keys(old.tools ?? {}).length > 0
        ? { ...asset, tools: old.tools, toolsSource: old.toolsSource ?? "runtime" }
        : asset;
  }
  return { ...current, mcp };
}

export async function lockRuntime(
  ctx: RuntimeContext,
  options: Options,
  directory: string,
  home: string,
  overrides: RuntimeOverrides = {},
  /** Trusted previous lock; `null` means none. Defaults to the on-disk file (CLI-style). */
  trusted?: Lockfile | null
): Promise<{ lockfile: Lockfile; path: string; snapshot: RuntimeSnapshot; digest: string }> {
  const snapshot = await collectRuntime(ctx, directory, home, options, overrides);
  const previous =
    trusted === null ? undefined : (trusted ?? (await loadLockfile(options.lockfile)).lockfile);
  const assets = keepUnobservedTools(snapshot.assets, previous);
  const lockfile = createLockfile(assets, snapshot.version, PLUGIN_VERSION);
  const digest = await writeLockfile(options.lockfile, lockfile);
  return { lockfile, path: options.lockfile, snapshot, digest };
}

export function changedMCPServers(result: AuditResult): Set<string> {
  return new Set(
    result.drift
      .filter((entry) => entry.asset === "mcp" || entry.asset === "mcp-tool")
      .map((entry) => (entry.asset === "mcp-tool" ? entry.parent : entry.id))
      .filter((entry): entry is string => entry !== undefined)
  );
}

export async function skillDirectoryHashes(
  ctx: RuntimeContext
): Promise<Map<string, { hash: string; truncated: boolean }>> {
  const output = new Map<string, { hash: string; truncated: boolean }>();
  if (ctx.skill === undefined) return output;
  for (const entry of dataArray(await ctx.skill.list())) {
    const value = object(entry);
    const id = typeof value.id === "string" ? value.id : undefined;
    const path = typeof value.path === "string" ? value.path : undefined;
    if (id === undefined || path === undefined || path.startsWith("skill://")) continue;
    const directory = skillDirectory(path);
    if (directory === undefined) continue;
    const hash = await hashDirectory(directory);
    output.set(id, { hash: hash.hash, truncated: hash.truncated });
  }
  return output;
}

export function changedSkills(result: AuditResult): Set<string> {
  return new Set(result.drift.filter((entry) => entry.asset === "skill").map((entry) => entry.id));
}
