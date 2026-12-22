import { mcpConfigAsset, pluginAsset, scanSkills } from "./assets.ts";
import {
  loadGlobalMcpConfig,
  loadOutsideMcpConfig,
  loadProjectConfig,
  localPluginTarget,
  mergeMcpMaps,
  pluginAssetKey,
} from "./config.ts";
import { formatDrift, severityCounts } from "./lockfile.ts";
import type { AssetKind, Assets, AuditResult, DriftEntry, Lockfile, Options } from "./types.ts";
import { ignored, nullRecord, own, realPath } from "./util.ts";

export interface StaticAudit {
  readonly assets: Assets;
  readonly warnings: readonly string[];
  readonly files: readonly string[];
  readonly policyTargets: ReadonlyMap<string, readonly string[]>;
}

export function filterAssets(assets: Assets, include: readonly AssetKind[]): Assets {
  return {
    plugins: include.includes("plugins") ? assets.plugins : nullRecord(),
    mcp: include.includes("mcp") ? assets.mcp : nullRecord(),
    skills: include.includes("skills") ? assets.skills : nullRecord(),
  };
}

export async function collectStaticAssets(
  directory: string,
  home: string,
  options?: Pick<Options, "include" | "includeGlobal">
): Promise<StaticAudit> {
  const config = await loadProjectConfig(directory, { home });
  const warnings = [...config.warnings];
  const includeGlobal = options?.includeGlobal === true;
  const plugins = nullRecord<Assets["plugins"][string]>();
  for (const ref of config.plugins) {
    const id = pluginAssetKey(ref, directory);
    const result = await pluginAsset(id, ref, directory, home, includeGlobal);
    if (result.asset !== undefined) plugins[id] = result.asset;
    if (result.warning !== undefined) warnings.push(result.warning);
  }
  const mcp = nullRecord<Assets["mcp"][string]>();
  let mcpConfig = config.mcp;
  if (includeGlobal) {
    const globalConfig = await loadGlobalMcpConfig(home);
    const outsideConfig = await loadOutsideMcpConfig(directory, { home });
    warnings.push(...globalConfig.warnings, ...outsideConfig.warnings);
    mcpConfig = mergeMcpMaps(globalConfig.mcp, outsideConfig.mcp, config.mcp);
  }
  for (const [name, value] of Object.entries(mcpConfig)) {
    const asset = mcpConfigAsset(name, value);
    if (asset !== undefined) mcp[name] = asset;
  }
  const policyTargets = new Map<string, readonly string[]>();
  for (const ref of config.plugins) {
    const id = pluginAssetKey(ref, directory);
    const target = localPluginTarget(ref, directory);
    if (target === undefined) continue;
    const real = realPath(target);
    policyTargets.set(id, real === target ? [target] : [target, real]);
  }
  const include = options?.include ?? ["plugins", "mcp", "skills"];
  const skills = include.includes("skills")
    ? await scanSkills(directory, warnings, { includeGlobal, home })
    : nullRecord<Assets["skills"][string]>();
  return {
    assets: filterAssets({ plugins, mcp, skills }, include),
    warnings,
    files: config.files,
    policyTargets,
  };
}

/**
 * Keep runtime-collected MCP tool descriptors when the server configuration did
 * not change. A CLI lock must not silently erase the tool fingerprints that
 * only OpenCode can observe.
 */
export function mergeRuntimeTools(current: Assets, previous?: Lockfile): Assets {
  if (previous === undefined) return current;
  const mcp = nullRecord<Assets["mcp"][string]>();
  for (const [name, asset] of Object.entries(current.mcp)) {
    const old = own(previous.assets.mcp, name);
    mcp[name] =
      old !== undefined && old.configHash === asset.configHash && old.tools !== undefined
        ? { ...asset, tools: old.tools, toolsSource: old.toolsSource ?? "runtime" }
        : asset;
  }
  return { ...current, mcp };
}

export function filterIgnored(
  drift: readonly DriftEntry[],
  patterns: readonly string[]
): DriftEntry[] {
  if (patterns.length === 0) return [...drift];
  return drift.filter((entry) => {
    const id = entry.asset === "mcp-tool" ? `${entry.parent}:${entry.id}` : entry.id;
    return !ignored(id, patterns) && !ignored(`${entry.asset}:${id}`, patterns);
  });
}

export function describeAudit(result: AuditResult, verbose = false): string {
  const lines: string[] = [];
  if (!result.locked) {
    lines.push(
      result.lockStatus === "invalid"
        ? "Lockfile is invalid (unreadable JSON or wrong schema)."
        : result.lockStatus === "tampered"
          ? "Lockfile changed on disk outside /integrity lock; it is not trusted this session."
          : "No lockfile found. This is an audit only."
    );
  } else if (result.ok) {
    lines.push("Integrity OK: no drift from opencode.lock.json.");
  } else {
    const counts = severityCounts(result.drift);
    lines.push(
      `Drift detected: ${result.drift.length} change(s) — ${counts.high ?? 0} high, ${counts.medium ?? 0} medium, ${counts.low ?? 0} low.`
    );
    lines.push(formatDrift(result.drift));
  }
  const pluginCount = Object.keys(result.assets.plugins).length;
  const mcpCount = Object.keys(result.assets.mcp).length;
  const toolCount = Object.values(result.assets.mcp).reduce(
    (sum, asset) => sum + Object.keys(asset.tools ?? {}).length,
    0
  );
  const skillCount = Object.keys(result.assets.skills).length;
  lines.push(
    `Assets: ${pluginCount} plugin(s), ${mcpCount} MCP server(s), ${toolCount} MCP tool(s), ${skillCount} skill(s).`
  );
  if (verbose) {
    for (const [id, asset] of Object.entries(result.assets.plugins)) {
      lines.push(
        `  plugin ${id}${asset.version === undefined ? "" : `@${asset.version}`} ${asset.files ?? 0} files [${(asset.capabilities ?? []).join(", ") || "no detected capabilities"}]`
      );
    }
    for (const [id, asset] of Object.entries(result.assets.mcp)) {
      lines.push(`  mcp ${id} (${asset.transport}) ${asset.command ?? asset.url ?? ""}`);
    }
    for (const [id, asset] of Object.entries(result.assets.skills)) {
      lines.push(
        `  skill ${id} ${asset.bytes} bytes${(asset.suspicious ?? []).length > 0 ? ` suspicious: ${(asset.suspicious ?? []).join(", ")}` : ""}`
      );
    }
  }
  for (const warning of result.warnings) lines.push(`warning: ${warning}`);
  return lines.join("\n");
}
