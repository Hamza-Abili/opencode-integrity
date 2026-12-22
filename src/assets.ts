import { type Dirent, readFileSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { ancestorDirectories, localPluginTarget, type PluginRef } from "./config.ts";
import type { McpAsset, McpToolAsset, PluginAsset, SkillAsset } from "./types.ts";
import {
  compareStrings,
  detectCapabilities,
  detectSuspicious,
  hashDirectory,
  hashObject,
  hashText,
  isDirectory,
  isInside,
  nullRecord,
  pathExists,
  readJsonFileCapped,
  readTextFile,
  readTextFileCapped,
  stableStringify,
} from "./util.ts";

/** Names of this plugin's own tools; never attributed to an MCP server. */
const OWN_TOOLS = new Set(["integrity_status", "integrity_lock"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function secretKey(key: string): boolean {
  return /(token|secret|password|api[-_]?key|authorization|cookie|credential)/i.test(key);
}

function redactValue(key: string, value: unknown): unknown {
  return secretKey(key) ? "[redacted]" : value;
}

function redactRecord(value: unknown): Record<string, unknown> {
  if (!isObject(value)) return {};
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) output[key] = redactValue(key, entry);
  return output;
}

function redactCommand(command: readonly string[]): string[] {
  return command.map((entry) =>
    entry.replace(/((?:token|secret|password|api[-_]?key)=)[^\s]+/gi, "$1[redacted]")
  );
}

function sanitizeUrl(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return "[invalid-url]";
  }
}

function packageJsonPath(root: string): string {
  return join(root, "package.json");
}

async function walkUpToPackage(start: string): Promise<string | undefined> {
  let current = resolve(start);
  for (let depth = 0; depth < 8; depth += 1) {
    if (await pathExists(packageJsonPath(current))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/** Split `pkg@spec` / `@scope/pkg@spec` into name and spec. */
export function packageNameAndSpec(target: string): { name: string; spec?: string } {
  const separator = target.lastIndexOf("@");
  if (separator <= 0) return { name: target };
  return { name: target.slice(0, separator), spec: target.slice(separator + 1) };
}

/** OpenCode's package cache: `$XDG_CACHE_HOME/opencode` (default `~/.cache/opencode`). */
export function opencodeCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir()
): string {
  const base = env.XDG_CACHE_HOME;
  return join(
    typeof base === "string" && base.length > 0 ? base : join(home, ".cache"),
    "opencode"
  );
}

/**
 * V2 installs package plugins into `<cache>/npm/<name>@<spec>/<n>/node_modules/<name>`
 * and uses the highest numeric install directory that is not `.rejected`.
 */
async function cachedPackageRoot(
  name: string,
  spec: string | undefined,
  cacheDir: string
): Promise<string | undefined> {
  const specs = spec === undefined ? ["latest"] : [spec];
  for (const candidate of specs) {
    const base = join(cacheDir, "npm", `${name}@${candidate}`);
    let entries: string[];
    try {
      entries = await readdir(base);
    } catch {
      continue;
    }
    const installs = entries
      .filter((entry) => /^\d+$/.test(entry) && !entries.includes(`${entry}.rejected`))
      .sort((a, b) => Number(a) - Number(b));
    const latest = installs.at(-1);
    if (latest === undefined) continue;
    const root = join(base, latest, "node_modules", name);
    if (await isDirectory(root)) return root;
  }
  return undefined;
}

/** Resolve a package or local plugin reference to its installed root. */
export async function resolvePluginRoot(
  ref: PluginRef,
  directory: string,
  cacheDir?: string
): Promise<string | undefined> {
  const local = localPluginTarget(ref, directory);
  if (local !== undefined) {
    if (await isDirectory(local)) return local;
    return await walkUpToPackage(dirname(local));
  }
  const { name, spec } = packageNameAndSpec(ref.target);
  const direct = join(directory, "node_modules", name);
  if (await isDirectory(direct)) return direct;
  try {
    const require = createRequire(join(directory, "package.json"));
    const entry = require.resolve(name);
    const root = await walkUpToPackage(dirname(entry));
    if (root !== undefined) return root;
  } catch {
    // Not resolvable from the project; try OpenCode's package cache.
  }
  if (cacheDir === undefined) return undefined;
  return await cachedPackageRoot(name, spec ?? ref.version, cacheDir);
}

async function entryText(root: string, realRoot: string): Promise<string> {
  const manifest = await readJsonFileCapped<Record<string, unknown>>(packageJsonPath(root));
  const candidates = new Set<string>();
  if (typeof manifest?.main === "string") candidates.add(manifest.main);
  if (typeof manifest?.module === "string") candidates.add(manifest.module);
  const exports = manifest?.exports;
  if (typeof exports === "string") candidates.add(exports);
  else if (isObject(exports)) {
    for (const value of Object.values(exports)) {
      if (typeof value === "string") candidates.add(value);
      else if (isObject(value)) {
        for (const nested of Object.values(value))
          if (typeof nested === "string") candidates.add(nested);
      }
    }
  }
  candidates.add("index.ts");
  candidates.add("index.js");
  for (const candidate of candidates) {
    const path = join(root, candidate);
    if (!isInside(root, path)) continue;
    const real = await realpath(path).catch(() => undefined);
    if (real === undefined || !isInside(realRoot, real)) continue;
    const text = await readTextFileCapped(real);
    if (text !== undefined) return text;
  }
  return "";
}

export async function pluginAsset(
  id: string,
  ref: PluginRef,
  directory: string,
  home: string,
  allowOutside = false,
  cacheDir: string = opencodeCacheDir(process.env, home)
): Promise<{ asset?: PluginAsset; warning?: string }> {
  const root = await resolvePluginRoot(ref, directory, cacheDir);
  if (root === undefined) {
    return {
      warning: `${id}: package not installed (${ref.target}); run the package manager first`,
    };
  }
  const realRoot = await realpath(root).catch(() => root);
  const realDirectory = await realpath(directory).catch(() => directory);
  const local = localPluginTarget(ref, directory) !== undefined;
  if (local && !allowOutside && !isInside(realDirectory, realRoot)) {
    return { warning: `${id}: local plugin resolves outside the project and was ignored` };
  }
  const manifest = await readJsonFileCapped<Record<string, unknown>>(packageJsonPath(realRoot));
  const version =
    ref.version ?? (typeof manifest?.version === "string" ? manifest.version : undefined);
  const content = await hashDirectory(root);
  const text = await entryText(root, realRoot);
  // An OpenCode cache install pins its dependency closure (with npm integrity
  // hashes) in the install directory's package-lock.json.
  let dependencyLockHash: string | undefined;
  // Compare canonical paths: the cache can sit behind a symlink (macOS
  // /var -> /private/var), while realRoot is already resolved.
  const realCache = await realpath(cacheDir).catch(() => cacheDir);
  if (!local && isInside(realCache, realRoot)) {
    const marker = join("node_modules", packageNameAndSpec(ref.target).name);
    if (root.endsWith(marker)) {
      const installDir = root.slice(0, root.length - marker.length - 1);
      const lock = await readTextFile(join(installDir, "package-lock.json"));
      if (lock !== undefined) dependencyLockHash = hashText(lock);
    }
  }
  return {
    asset: {
      source: id,
      version,
      packageHash: hashObject(manifest ?? {}),
      contentHash: content.hash,
      ...(dependencyLockHash === undefined ? {} : { dependencyLockHash }),
      files: content.files,
      bytes: content.bytes,
      capabilities: detectCapabilities(text),
      truncated: content.truncated,
    },
    warning: content.truncated ? `${id}: hash truncated at 5000 files / 50 MiB` : undefined,
  };
}

interface SkillFile {
  readonly path: string;
  readonly id: string;
}

/**
 * Upper bound on directories visited per skill root (symlink fan-out guard).
 * Mutable only so tests can inject a small budget. An exhausted budget makes
 * the scan incomplete, which is reported as high-severity drift (fail closed).
 */
export const skillScanLimits = { directories: 20_000 };

/** Id prefix of the synthetic entry that marks an incomplete skill root scan. */
export const SKILL_SCAN_INCOMPLETE_PREFIX = "skill-scan:";

async function entryKind(path: string, entry: Dirent): Promise<"file" | "directory" | undefined> {
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "directory";
  if (!entry.isSymbolicLink()) return undefined;
  try {
    const info = await stat(path);
    return info.isFile() ? "file" : info.isDirectory() ? "directory" : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Skill files OpenCode can load from one skill root. This is the union of the
 * two discovery rules verified against the binaries:
 *
 * - V2 (2.6.6 `SkillScan`): follows directory symlinks, skips dot entries and
 *   `node_modules`/`.git`/`.venv`/`venv`/`__pycache__`, takes the first
 *   `SKILL.md` in a directory and stops descending, accepts any `*.md` file
 *   directly in the root (id = file name without `.md`), depth cap 6.
 * - V1 (1.19.5): glob `**\/SKILL.md` with symlinks followed, no depth cap,
 *   keeps descending below a `SKILL.md`, includes ignored directories, and
 *   includes dot directories only under `.claude`/`.agents` roots.
 *
 * Scanning the union can only add entries, never miss one either engine
 * loads. Cycles are cut on the real path of the current directory chain.
 */
async function skillFiles(
  root: string,
  warnings: string[]
): Promise<{ files: SkillFile[]; complete: boolean }> {
  const parent = basename(dirname(root));
  const dotDirectories = parent === ".claude" || parent === ".agents";
  const output: SkillFile[] = [];
  const limit = skillScanLimits.directories;
  let budget = limit;
  let complete = true;
  async function walk(directory: string, depth: number, chain: ReadonlySet<string>): Promise<void> {
    if (budget-- <= 0) {
      if (complete)
        warnings.push(
          `${root}: skill scan stopped after ${limit} directories; skills beyond were not verified`
        );
      complete = false;
      return;
    }
    const real = await realpath(directory).catch(() => undefined);
    if (real === undefined || chain.has(real)) return;
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    const typed: Array<{ name: string; path: string; kind: "file" | "directory" }> = [];
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const kind = await entryKind(path, entry);
      if (kind !== undefined) typed.push({ name: entry.name, path, kind });
    }
    typed.sort((a, b) => compareStrings(a.name, b.name));
    const skill = typed.find((entry) => entry.kind === "file" && entry.name === "SKILL.md");
    if (skill !== undefined) {
      output.push({ path: skill.path, id: basename(directory) });
    } else if (depth === 0) {
      for (const entry of typed) {
        if (entry.kind === "file" && entry.name.endsWith(".md") && !entry.name.startsWith(".")) {
          output.push({ path: entry.path, id: basename(entry.name, ".md") });
        }
      }
    }
    const next = new Set(chain).add(real);
    for (const entry of typed) {
      if (entry.kind !== "directory") continue;
      if (entry.name.startsWith(".") && !dotDirectories) continue;
      await walk(entry.path, depth + 1, next);
    }
  }
  await walk(root, 0, new Set());
  return { files: output, complete };
}

/**
 * Frontmatter `name` of a skill file: the key V1 uses to identify a skill.
 * Plain, quoted and trailing-comment scalars are supported; anything else is
 * reported as undefined.
 */
export function skillFrontmatterName(text: string): string | undefined {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (match === null) return undefined;
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const field = /^name\s*:\s*(.*)$/.exec(line);
    if (field === null) continue;
    let value = (field[1] ?? "").trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length > 1) {
      const close = value.indexOf(quote, 1);
      value = close === -1 ? value.slice(1) : value.slice(1, close);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}

/**
 * Hash of a skill as locked: the file bytes, so the CLI (which reads files)
 * and V2 (which receives OpenCode's parsed body) agree. When the file no
 * longer contains the body OpenCode loaded, the hash cannot match any lock.
 */
export function skillContentHash(path: string, loaded?: string): string {
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = undefined;
  }
  if (text === undefined) return `unreadable:${hashText(loaded ?? "")}`;
  if (loaded !== undefined && loaded.trim().length > 0 && !text.includes(loaded.trim())) {
    return `mismatch:${hashText(loaded)}`;
  }
  return hashText(text);
}

/** A directory skill hashes its directory; a root-level `*.md` skill is just the file. */
export function skillDirectory(path: string): string | undefined {
  return basename(path) === "SKILL.md" ? dirname(path) : undefined;
}

/** OpenCode 2.6 skill roots inside one directory (verified live). */
export const SKILL_ROOTS = [
  [".opencode", "skills"],
  [".opencode", "skill"],
  [".claude", "skills"],
  [".agents", "skills"],
] as const;

export interface SkillScanOptions {
  /** Also scan directories above the repository and the user's global skill roots. */
  readonly includeGlobal?: boolean;
  readonly home?: string;
  readonly configHome?: string;
}

/** Directories OpenCode searches for skills, split into project and outside scope. */
export function skillSearchRoots(
  directory: string,
  options: SkillScanOptions = {}
): { project: string[]; outside: string[] } {
  const home = options.home ?? homedir();
  const configHome = options.configHome ?? join(home, ".config");
  const ancestors = ancestorDirectories(directory);
  const roots = (dirs: readonly string[]) =>
    dirs.flatMap((dir) => SKILL_ROOTS.map((parts) => join(dir, ...parts)));
  return {
    project: roots(ancestors.project),
    outside: [
      ...roots(ancestors.outside),
      join(home, ".claude", "skills"),
      join(home, ".agents", "skills"),
      join(configHome, "opencode", "skills"),
      join(configHome, "opencode", "skill"),
    ],
  };
}

export async function scanSkills(
  directory: string,
  warnings: string[] = [],
  options: SkillScanOptions = {}
): Promise<Record<string, SkillAsset>> {
  const search = skillSearchRoots(directory, options);
  const roots =
    options.includeGlobal === true ? [...search.project, ...search.outside] : search.project;
  const output = nullRecord<SkillAsset>();
  const seen = new Set<string>();
  for (const root of roots) {
    const scan = await skillFiles(root, warnings);
    if (!scan.complete) {
      // Anything past the budget is unverified: record a synthetic entry that
      // always produces high drift, so check fails and V1 fails closed.
      output[`${SKILL_SCAN_INCOMPLETE_PREFIX}${normalizeSkillPath(directory, root)}`] = {
        path: normalizeSkillPath(directory, root),
        contentHash: "incomplete",
        bytes: 0,
        truncated: true,
        scanIncomplete: true,
      };
    }
    for (const { path, id } of scan.files) {
      const real = await realpath(path).catch(() => path);
      if (seen.has(`${id}\0${real}`)) continue;
      seen.add(`${id}\0${real}`);
      const content = await readTextFileCapped(path);
      if (content === undefined) {
        warnings.push(`${path}: skill too large or unreadable; not hashed`);
        continue;
      }
      const name = skillFrontmatterName(content);
      const relativePath = normalizeSkillPath(directory, path);
      const existing = output[id];
      if (existing !== undefined) {
        warnings.push(`skill ${id}: defined more than once (${existing.path}, ${relativePath})`);
        output[id] = {
          ...existing,
          duplicates: [...(existing.duplicates ?? []), relativePath].sort(compareStrings),
          ...withNames(existing.names, name),
        };
        continue;
      }
      output[id] = {
        ...(await skillFileAsset(path, relativePath, content)),
        ...withNames([], name),
      };
      const asset = output[id];
      if (asset?.truncated === true)
        warnings.push(`${path}: skill directory too large to hash completely`);
    }
  }
  return output;
}

function withNames(
  names: readonly string[] | undefined,
  name: string | undefined
): { names?: readonly string[] } {
  const all = new Set(names ?? []);
  if (name !== undefined) all.add(name);
  return all.size === 0 ? {} : { names: [...all].sort(compareStrings) };
}

async function skillFileAsset(
  path: string,
  relativePath: string,
  content: string
): Promise<SkillAsset> {
  const directory = skillDirectory(path);
  const directoryHash = directory === undefined ? undefined : await hashDirectory(directory);
  return {
    path: relativePath,
    contentHash: hashText(content),
    ...(directoryHash === undefined
      ? { files: 1, bytes: Buffer.byteLength(content, "utf8") }
      : {
          directoryHash: directoryHash.hash,
          files: directoryHash.files,
          bytes: directoryHash.bytes,
          truncated: directoryHash.truncated,
        }),
    suspicious: detectSuspicious(content),
  };
}

export function mcpConfigAsset(_name: string, config: unknown): McpAsset | undefined {
  if (!isObject(config)) return undefined;
  const ownType = Object.hasOwn(config, "type") ? config.type : undefined;
  const ownUrl = Object.hasOwn(config, "url") ? config.url : undefined;
  const type =
    typeof ownType === "string" ? ownType : typeof ownUrl === "string" ? "remote" : "local";
  const transport = type === "remote" ? "remote" : "local";
  if (Object.hasOwn(config, "disabled") && config.disabled === true) return undefined;

  const commandValue = config.command;
  const command = Array.isArray(commandValue)
    ? commandValue.filter((entry): entry is string => typeof entry === "string")
    : typeof commandValue === "string"
      ? commandValue.trim().split(/\s+/)
      : [];
  const environment = redactRecord(config.environment ?? config.env);
  const headers = redactRecord(config.headers);
  const canonical = {
    type,
    command: redactCommand(command),
    cwd: typeof config.cwd === "string" ? config.cwd : undefined,
    url: typeof config.url === "string" ? config.url : undefined,
    environment,
    headers,
    codemode: config.codemode,
  };
  return {
    transport,
    configHash: hashObject(canonical),
    command: command[0] === undefined ? undefined : basename(command[0]),
    url: typeof config.url === "string" ? sanitizeUrl(config.url) : undefined,
    envKeys: Object.keys(environment).sort(),
    toolsSource: "none",
  };
}

function toolCanonical(tool: Record<string, unknown>): unknown {
  return {
    name: tool.name,
    description: tool.description,
    input: tool.input,
    output: tool.output,
    annotations: tool.annotations,
  };
}

export function mcpToolAsset(tool: unknown): McpToolAsset | undefined {
  if (!isObject(tool)) return undefined;
  return {
    descriptorHash: hashObject(toolCanonical(tool)),
    descriptionHash: hashText(typeof tool.description === "string" ? tool.description : ""),
    inputHash: hashObject(tool.input ?? {}),
    suspicious: detectSuspicious(
      `${typeof tool.name === "string" ? tool.name : ""}\n${typeof tool.description === "string" ? tool.description : ""}\n${stableStringify(tool.input ?? {})}`
    ),
  };
}

/** Project-relative path (also for skills above `directory` inside the repository). */
export function normalizeSkillPath(directory: string, path: string): string {
  if (path.startsWith("skill://")) return path;
  const scope = ancestorDirectories(directory).project[0] ?? directory;
  return isInside(scope, path) ? relative(directory, path) : path;
}

export async function skillAssetFromInfo(
  skill: unknown,
  directory?: string
): Promise<[string, SkillAsset] | undefined> {
  if (!isObject(skill) || typeof skill.id !== "string" || typeof skill.content !== "string") {
    return undefined;
  }
  // A filesystem skill must carry its own path; never hash the process cwd.
  if (typeof skill.path !== "string" || skill.path.length === 0) return undefined;
  if (skill.path.startsWith("skill://")) return undefined;
  if (Buffer.byteLength(skill.content, "utf8") > 2 * 1024 * 1024) return undefined;
  const absolutePath = skill.path;
  const path = directory === undefined ? absolutePath : normalizeSkillPath(directory, absolutePath);
  const text = await readTextFileCapped(absolutePath);
  const skillDir = skillDirectory(absolutePath);
  const directoryHash = skillDir === undefined ? undefined : await hashDirectory(skillDir);
  const name = text === undefined ? undefined : skillFrontmatterName(text);
  return [
    skill.id,
    {
      path,
      contentHash: skillContentHash(absolutePath, skill.content),
      ...(directoryHash === undefined
        ? { files: 1, bytes: Buffer.byteLength(text ?? skill.content, "utf8") }
        : {
            directoryHash: directoryHash.hash,
            files: directoryHash.files,
            bytes: directoryHash.bytes,
            truncated: directoryHash.truncated,
          }),
      suspicious: detectSuspicious(text ?? skill.content),
      ...withNames([], name),
    },
  ];
}

/** OpenCode tool-id form of an MCP server name. */
export function normalizeServerName(server: string): string {
  return server.replace(/[^A-Za-z0-9_-]/g, "_");
}

function toolNamespace(tool: Record<string, unknown>): string | undefined {
  const options = isObject(tool.options) ? tool.options : undefined;
  return options !== undefined && typeof options.namespace === "string"
    ? options.namespace
    : undefined;
}

/**
 * Attribute a tool to an MCP server. A live V2 MCP tool carries its server in
 * `options.namespace`; otherwise the longest `<server>_` prefix wins so
 * `github` never claims `github_enterprise_*`. This plugin's own tools are
 * never attributed.
 */
export function serverForTool(
  tool: string,
  servers: readonly string[],
  namespace?: string
): string | undefined {
  if (namespace !== undefined) {
    // A namespaced descriptor comes from that MCP server, whatever its name.
    return (
      servers.find((server) => server === namespace) ??
      servers.find((server) => normalizeServerName(server) === namespace)
    );
  }
  if (OWN_TOOLS.has(tool)) return undefined;
  let best: string | undefined;
  let bestLength = -1;
  for (const server of servers) {
    const normalized = normalizeServerName(server);
    if (
      (tool.startsWith(`${normalized}_`) || tool.startsWith(`mcp__${normalized}__`)) &&
      normalized.length > bestLength
    ) {
      best = server;
      bestLength = normalized.length;
    }
  }
  return best;
}

export function toolID(value: Record<string, unknown>): string {
  return typeof value.id === "string" ? value.id : typeof value.name === "string" ? value.name : "";
}

export function mcpToolsForServer(
  tools: readonly unknown[],
  server: string,
  servers: readonly string[] = [server]
): Record<string, McpToolAsset> {
  const output = nullRecord<McpToolAsset>();
  const all = servers.includes(server) ? servers : [...servers, server];
  for (const value of tools) {
    if (!isObject(value)) continue;
    const id = toolID(value);
    if (id.length === 0) continue;
    if (serverForTool(id, all, toolNamespace(value)) !== server) continue;
    const asset = mcpToolAsset(value);
    if (asset !== undefined) output[id] = asset;
  }
  return output;
}

export function toolNamespaceOf(value: unknown): string | undefined {
  return isObject(value) ? toolNamespace(value) : undefined;
}
