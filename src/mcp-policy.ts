import { basename, resolve } from "node:path";
import { isInsideReal, parseJsonc, readTextFileCapped } from "./util.ts";

/**
 * A trusted, user-owned MCP transport allowlist. It is deliberately separate
 * from the project lockfile: a workspace can edit its own lockfile, so it must
 * not be able to grant itself a new remote host or local command.
 */
export interface McpPolicy {
  readonly version: 1;
  readonly remoteHosts?: readonly string[];
  readonly localCommands?: readonly string[];
  readonly allowHttp: boolean;
}

export interface McpPolicyLoad {
  readonly path: string;
  readonly policy?: McpPolicy;
  readonly error?: string;
}

export interface McpPolicyDecision {
  readonly allowed: boolean;
  readonly reason: string;
}

const MAX_POLICY_BYTES = 256 * 1024;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type McpDialect = "v1" | "v2";

/**
 * V2 disables with `disabled: true` and ignores `enabled`; V1 legacy direct
 * entries disable with `enabled: false` and ignore `disabled`.
 */
export function mcpServerDisabled(config: unknown, dialect: McpDialect = "v2"): boolean {
  if (!isObject(config)) return false;
  if (dialect === "v1") return Object.hasOwn(config, "enabled") && config.enabled === false;
  return Object.hasOwn(config, "disabled") && config.disabled === true;
}

function stringArray(value: unknown, field: string): { values?: string[]; error?: string } {
  if (value === undefined) return {};
  if (!Array.isArray(value)) return { error: `${field} must be an array of strings` };
  const values: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return { error: `${field} must be an array of strings` };
    const trimmed = entry.trim();
    if (trimmed.length === 0) return { error: `${field} must not contain empty entries` };
    values.push(trimmed);
  }
  return { values };
}

function hostPattern(value: string): string | undefined {
  const host = value.toLowerCase();
  const wildcard = host.startsWith("*.");
  const suffix = wildcard ? host.slice(2) : host;
  if (suffix.length === 0 || suffix.length > 253) return undefined;
  if (!suffix.split(".").every((label) => HOST_LABEL.test(label))) return undefined;
  return wildcard ? `*.${suffix}` : suffix;
}

/** Validate and normalize a policy document. Unknown keys are rejected. */
export function parseMcpPolicy(value: unknown): { policy?: McpPolicy; error?: string } {
  if (!isObject(value)) return { error: "policy must be a JSON object" };
  const allowed = new Set(["version", "remoteHosts", "localCommands", "allowHttp"]);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) return { error: `unknown key(s): ${unknown.join(", ")}` };
  if (value.version !== 1) return { error: "version must be 1" };

  const remote = stringArray(value.remoteHosts, "remoteHosts");
  if (remote.error !== undefined) return { error: remote.error };
  const local = stringArray(value.localCommands, "localCommands");
  if (local.error !== undefined) return { error: local.error };
  if (remote.values === undefined && local.values === undefined) {
    return { error: "at least one of remoteHosts or localCommands is required" };
  }
  if (value.allowHttp !== undefined && typeof value.allowHttp !== "boolean") {
    return { error: "allowHttp must be a boolean" };
  }

  const remoteHosts: string[] = [];
  for (const entry of remote.values ?? []) {
    const normalized = hostPattern(entry);
    if (normalized === undefined) return { error: `invalid remoteHosts entry: ${entry}` };
    remoteHosts.push(normalized);
  }
  const localCommands: string[] = [];
  for (const entry of local.values ?? []) {
    if (/\s/.test(entry))
      return { error: `localCommands entries must not contain whitespace: ${entry}` };
    localCommands.push(entry);
  }

  return {
    policy: {
      version: 1,
      ...(remote.values === undefined ? {} : { remoteHosts }),
      ...(local.values === undefined ? {} : { localCommands }),
      allowHttp: value.allowHttp === true,
    },
  };
}

/**
 * Load a policy from a path that must stay outside the workspace. A missing,
 * unreadable, malformed or workspace-local file returns an error; callers in
 * enforce mode must fail closed.
 */
export async function loadMcpPolicy(path: string, directory: string): Promise<McpPolicyLoad> {
  const resolved = resolve(path);
  if (isInsideReal(directory, resolved)) {
    return { path: resolved, error: "policy file must be outside the workspace" };
  }
  const text = await readTextFileCapped(resolved, MAX_POLICY_BYTES);
  if (text === undefined) {
    return { path: resolved, error: "policy file is missing, unreadable or larger than 256 KiB" };
  }
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch {
    return { path: resolved, error: "policy file is not valid JSON" };
  }
  const result = parseMcpPolicy(parsed);
  return result.error === undefined
    ? { path: resolved, policy: result.policy }
    : { path: resolved, error: result.error };
}

function allowedHost(host: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      return host.endsWith(`.${suffix}`) && host !== suffix;
    }
    return host === pattern;
  });
}

function allowedCommand(command: string, patterns: readonly string[]): boolean {
  const name = basename(command);
  return patterns.some((pattern) =>
    pattern.includes("/") || pattern.includes("\\") ? pattern === command : pattern === name
  );
}

/** Decide whether one MCP server configuration is allowed by the policy. */
export function decideMcpServer(config: unknown, policy: McpPolicy): McpPolicyDecision {
  if (!isObject(config)) return { allowed: false, reason: "server configuration is not an object" };
  const type = Object.hasOwn(config, "type") ? config.type : undefined;
  if (type !== "local" && type !== "remote") {
    return {
      allowed: false,
      reason:
        type === undefined
          ? "server configuration has no type"
          : `unsupported server type ${String(type)}`,
    };
  }

  if (type === "remote") {
    const rawUrl = Object.hasOwn(config, "url") ? config.url : undefined;
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0)
      return { allowed: false, reason: "remote server has no URL" };
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: "remote URL is invalid" };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return { allowed: false, reason: `unsupported URL scheme ${url.protocol}` };
    }
    if (url.protocol === "http:" && !policy.allowHttp) {
      return { allowed: false, reason: "HTTP is not allowed; use HTTPS or set allowHttp" };
    }
    if (policy.remoteHosts === undefined)
      return { allowed: true, reason: "remote hosts are unrestricted" };
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return allowedHost(host, policy.remoteHosts)
      ? { allowed: true, reason: `host ${host} is allowed` }
      : { allowed: false, reason: `host ${host} is not in remoteHosts` };
  }

  const command = Object.hasOwn(config, "command") ? config.command : undefined;
  if (!Array.isArray(command) || command.length === 0) {
    return { allowed: false, reason: "local server has no valid command" };
  }
  const executable = command[0];
  if (typeof executable !== "string" || executable.trim().length === 0) {
    return { allowed: false, reason: "local server has no valid command" };
  }
  if (command.some((entry) => typeof entry !== "string")) {
    return { allowed: false, reason: "local server has a non-string command argument" };
  }
  if (policy.localCommands === undefined)
    return { allowed: true, reason: "local commands are unrestricted" };
  return allowedCommand(executable, policy.localCommands)
    ? { allowed: true, reason: `command ${basename(executable)} is allowed` }
    : { allowed: false, reason: `command ${basename(executable)} is not in localCommands` };
}
