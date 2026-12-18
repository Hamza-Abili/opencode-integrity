import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { mcpServerDisabled } from "./mcp-policy.ts";
import { isDirectory, isInside, pathExists, readJsoncConfigFile, realPath } from "./util.ts";

export interface PluginRef {
  readonly target: string;
  readonly version?: string;
  readonly localPath?: string;
  /** Directory of the config file that declared this plugin. */
  readonly configDir?: string;
}

export interface McpConfigState {
  readonly mcp: Record<string, unknown>;
  readonly warnings: readonly string[];
  /** Existing MCP config was unreadable or contains an own `__proto__` key. */
  readonly unsafeMcp: boolean;
}

export interface ProjectConfig extends McpConfigState {
  readonly files: readonly string[];
  readonly plugins: readonly PluginRef[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Define an own data property without invoking Object.prototype.__proto__ setters. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Copy own entries safely so names such as `constructor` or `__proto__` cannot be dropped. */
export function mergeMcpMaps(
  ...sources: ReadonlyArray<Readonly<Record<string, unknown>> | undefined>
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const source of sources) {
    if (source === undefined) continue;
    for (const [name, value] of Object.entries(source)) setOwn(output, name, value);
  }
  return output;
}

/** jsonc-parser assigns `obj["__proto__"] = value`, so such a key changes prototypes upstream. */
function hasOwnProtoKey(value: unknown): boolean {
  const stack: unknown[] = [value];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      if (seen.has(current)) continue;
      seen.add(current);
      for (const item of current) stack.push(item);
      continue;
    }
    if (!isObject(current)) continue;
    if (seen.has(current)) continue;
    seen.add(current);
    if (Object.hasOwn(current, "__proto__")) return true;
    for (const key of Object.keys(current)) stack.push(current[key]);
  }
  return false;
}

function pluginRef(value: unknown): PluginRef | undefined {
  if (typeof value === "string") {
    return value.trim().length > 0 ? { target: value.trim() } : undefined;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    return { target: value[0] };
  }
  if (isObject(value) && typeof value.package === "string") {
    return { target: value.package };
  }
  return undefined;
}

function configPaths(directory: string): string[] {
  return [
    join(directory, "opencode.json"),
    join(directory, "opencode.jsonc"),
    join(directory, ".opencode", "opencode.json"),
    join(directory, ".opencode", "opencode.jsonc"),
  ];
}

/** V1/V2 treat `mcp.servers` and `mcp.timeout` as containers unless the value is a server config. */
function isDirectLegacyMcp(value: unknown): value is Record<string, unknown> {
  if (!isObject(value) || !Object.hasOwn(value, "type")) return false;
  return value.type === "local" || value.type === "remote";
}

/** Upstream omits legacy entries that only carry `enabled` and no `type`. */
function isEnabledOnlyMcp(value: unknown): boolean {
  return (
    isObject(value) &&
    !Object.hasOwn(value, "type") &&
    Object.hasOwn(value, "enabled") &&
    typeof value.enabled === "boolean"
  );
}

/**
 * Normalize one server entry to the V2 shape (`disabled` only), applying the
 * dialect's own flag semantics so a stray field cannot flip enablement.
 */
function normalizeMcpServer(
  config: Record<string, unknown>,
  dialect: "v1" | "v2"
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (key === "__proto__" || key === "enabled" || key === "disabled") continue;
    setOwn(output, key, value);
  }
  if (mcpServerDisabled(config, dialect)) setOwn(output, "disabled", true);
  return output;
}

interface ExtractedMcp {
  readonly mcp: Record<string, unknown>;
  readonly problems: readonly string[];
}

function mcpFromConfig(data: Record<string, unknown>): ExtractedMcp {
  if (!isObject(data.mcp)) return { mcp: {}, problems: [] };
  const problems: string[] = [];
  if (hasOwnProtoKey(data.mcp)) problems.push('MCP configuration contains an own "__proto__" key');
  const legacy: Record<string, unknown> = {};
  const native: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(data.mcp)) {
    if (name === "servers" && !isDirectLegacyMcp(value)) {
      if (isObject(value)) {
        for (const [serverName, server] of Object.entries(value)) {
          setOwn(native, serverName, isObject(server) ? normalizeMcpServer(server, "v2") : server);
        }
      } else {
        problems.push("MCP servers container is not an object");
      }
      continue;
    }
    if (name === "timeout" && !isDirectLegacyMcp(value)) continue;
    if (isEnabledOnlyMcp(value)) continue;
    setOwn(legacy, name, isObject(value) ? normalizeMcpServer(value, "v1") : value);
  }
  // Native `mcp.servers` entries take precedence over legacy entries on conflict.
  return { mcp: mergeMcpMaps(legacy, native), problems };
}

/** Global MCP servers and safety warnings; callers merge maps explicitly. */
export async function loadGlobalMcpConfig(home: string): Promise<McpConfigState> {
  const mcp: Record<string, unknown> = {};
  const warnings: string[] = [];
  let unsafeMcp = false;
  for (const path of [
    join(home, ".config", "opencode", "opencode.json"),
    join(home, ".config", "opencode", "opencode.jsonc"),
  ]) {
    if (!(await pathExists(path))) continue;
    const file = await readJsoncConfigFile(path);
    const data = file.data;
    if (!isObject(data)) {
      warnings.push(`${path}: unreadable or invalid JSONC`);
      unsafeMcp = true;
      continue;
    }
    if (file.hasSubstitutions) {
      warnings.push(
        `${path}: config uses {file:...} or {env:...} substitutions; MCP policy fails closed`
      );
      unsafeMcp = true;
      continue;
    }
    const extracted = mcpFromConfig(data);
    if (extracted.problems.length > 0) {
      unsafeMcp = true;
      for (const problem of extracted.problems) warnings.push(`${path}: ${problem}`);
    }
    for (const [name, value] of Object.entries(extracted.mcp)) setOwn(mcp, name, value);
  }
  return { mcp, warnings, unsafeMcp };
}

/** Global MCP servers, only used when `includeGlobal` is enabled. */
export async function loadGlobalMcp(home: string): Promise<Record<string, unknown>> {
  return (await loadGlobalMcpConfig(home)).mcp;
}

/** Read the project-scoped OpenCode configuration. Global config is intentionally excluded. */
export async function loadProjectConfig(directory: string): Promise<ProjectConfig> {
  const files: string[] = [];
  const plugins: PluginRef[] = [];
  const mcp: Record<string, unknown> = {};
  const warnings: string[] = [];
  let unsafeMcp = false;

  for (const path of configPaths(directory)) {
    if (!(await pathExists(path))) continue;
    const file = await readJsoncConfigFile(path);
    const data = file.data;
    if (!isObject(data)) {
      warnings.push(`${path}: unreadable or invalid JSONC`);
      unsafeMcp = true;
      continue;
    }
    files.push(path);
    const values = [
      ...(Array.isArray(data.plugins) ? data.plugins : []),
      ...(Array.isArray(data.plugin) ? data.plugin : []),
    ];
    for (const value of values) {
      const ref = pluginRef(value);
      if (ref !== undefined) plugins.push({ ...ref, configDir: dirname(path) });
    }
    if (file.hasSubstitutions) {
      warnings.push(
        `${path}: config uses {file:...} or {env:...} substitutions; MCP policy fails closed`
      );
      unsafeMcp = true;
      continue;
    }
    const extracted = mcpFromConfig(data);
    if (extracted.problems.length > 0) {
      unsafeMcp = true;
      for (const problem of extracted.problems) warnings.push(`${path}: ${problem}`);
    }
    for (const [name, value] of Object.entries(extracted.mcp)) setOwn(mcp, name, value);
  }

  // V2 loads direct plugin files/directories under .opencode/plugins.
  const pluginDirectory = join(directory, ".opencode", "plugins");
  if (await isDirectory(pluginDirectory)) {
    const { readdir } = await import("node:fs/promises");
    for (const entry of await readdir(pluginDirectory, { withFileTypes: true })) {
      if (entry.isDirectory())
        plugins.push({
          target: join(pluginDirectory, entry.name),
          localPath: join(pluginDirectory, entry.name),
        });
      else if (entry.isFile() && /\.(ts|js|mjs|cjs)$/.test(entry.name)) {
        plugins.push({
          target: join(pluginDirectory, entry.name),
          localPath: join(pluginDirectory, entry.name),
        });
      }
    }
  }

  return { files, plugins: dedupe(plugins), mcp, warnings, unsafeMcp };
}

/** Absolute path for a local plugin, or undefined for a package target. */
export function localPluginTarget(ref: PluginRef, directory: string): string | undefined {
  const target = ref.localPath ?? ref.target;
  if (target.startsWith("file://")) {
    try {
      return fileURLToPath(target);
    } catch {
      return undefined;
    }
  }
  if (isAbsolute(target)) return target;
  if (target.startsWith("./") || target.startsWith("../")) {
    return resolve(ref.configDir ?? directory, target);
  }
  return undefined;
}

/** Stable lockfile key: project-relative for local paths, raw target for packages. */
export function pluginAssetKey(ref: PluginRef, directory: string): string {
  const local = localPluginTarget(ref, directory);
  if (local === undefined) return ref.target;
  const realDirectory = realPath(directory);
  const realLocal = realPath(local);
  if (!isInside(realDirectory, realLocal)) return local;
  const path = relative(realDirectory, realLocal).split(sep).join("/");
  return path.length === 0 ? "." : `./${path}`;
}

function dedupe(values: readonly PluginRef[]): PluginRef[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = `${value.configDir ?? ""}\u0000${value.target}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
