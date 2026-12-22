import { homedir } from "node:os";
import { serverForTool } from "./assets.ts";
import { collectStaticAssets, describeAudit, filterAssets, filterIgnored } from "./audit.ts";
import { audit, loadLockfile } from "./lockfile.ts";
import { parseOptions } from "./options.ts";
import { changedMCPServers, changedSkills } from "./runtime.ts";
import type { AdapterEnvironment, AuditResult, Options } from "./types.ts";
import { ignored } from "./util.ts";

type Json = Record<string, unknown>;

interface V1Hooks {
  "tool.execute.before"?: (
    input: { tool: string; sessionID: string; callID: string },
    output: { args: unknown }
  ) => Promise<void>;
  "experimental.chat.system.transform"?: (
    input: { sessionID?: string },
    output: { system: string[] }
  ) => Promise<void>;
  event?: (input: { event: { type: string; properties?: Json } }) => Promise<void>;
  dispose?: () => Promise<void>;
}

function object(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function skillName(input: unknown): string | undefined {
  const value = object(input);
  return typeof value.name === "string"
    ? value.name
    : typeof value.id === "string"
      ? value.id
      : undefined;
}

export async function server(
  input: unknown,
  rawOptions?: unknown,
  environment: AdapterEnvironment = {}
): Promise<V1Hooks> {
  const plugin = object(input);
  const directory =
    typeof plugin.directory === "string"
      ? plugin.directory
      : typeof plugin.worktree === "string"
        ? plugin.worktree
        : process.cwd();
  const home = environment.home ?? homedir();
  const options: Options = parseOptions(rawOptions, directory, home);
  const staticAssets = await collectStaticAssets(directory, home, options);
  const lock = await loadLockfile(options.lockfile);
  const raw = audit(
    lock.lockfile === undefined ? undefined : filterAssets(lock.lockfile.assets, options.include),
    staticAssets.assets,
    staticAssets.warnings,
    false,
    lock.status
  );
  const drift = filterIgnored(raw.drift, options.ignore);
  const result: AuditResult = { ...raw, drift, ok: drift.length === 0 };
  // The lockfile is read once at startup, so a later rewrite or deletion
  // cannot relax this session. A missing/invalid lock fails closed in enforce.
  const failClosed = options.mode === "enforce" && !options.allowUnlocked && !result.locked;
  const isIgnored = (asset: string, id: string): boolean =>
    ignored(id, options.ignore) || ignored(`${asset}:${id}`, options.ignore);
  const warned = new Set<string>();
  const incompleteScan = options.include.includes("skills")
    ? Object.entries(result.assets.skills).find(
        ([id, asset]) => asset.scanIncomplete === true && !isIgnored("skill", id)
      )?.[1].path
    : undefined;
  /** Project skills (not ignored) a V1 skill name resolves to: by id or frontmatter name. */
  const projectSkills = (name: string): string[] =>
    Object.entries(result.assets.skills)
      .filter(([id, asset]) => id === name || (asset.names ?? []).includes(name))
      .map(([id]) => id)
      .filter((id) => !isIgnored("skill", id) && !isIgnored("skill", name));

  const log = (message: string): void => console.error(`[opencode-integrity] ${message}`);

  if (options.mcpPolicy !== undefined) {
    log("mcpPolicy is V2-only; V1 cannot remove an MCP server before it connects");
  }

  if (failClosed) {
    log(
      `lockfile ${lock.status} at ${options.lockfile}; enforce fails closed for project MCP servers and skills (V1)`
    );
  } else if (!result.locked) {
    log(`lockfile ${lock.status} at ${options.lockfile}; static audit only (V1)`);
  } else if (!result.ok) {
    log(`drift detected in enforce=${options.mode === "enforce"} mode:\n${describeAudit(result)}`);
  }

  const hooks: V1Hooks = {
    "tool.execute.before": async (event, output) => {
      if (options.mode !== "enforce") return;
      const server = options.include.includes("mcp")
        ? serverForTool(event.tool, Object.keys(result.assets.mcp))
        : undefined;
      const name =
        event.tool === "skill" && options.include.includes("skills")
          ? skillName(output.args)
          : undefined;
      // V1 identifies a skill by its frontmatter `name`; V2 and the lock by
      // directory id. Resolve the call to every project skill it can mean.
      const matches = name === undefined ? [] : projectSkills(name);
      if (name !== undefined && incompleteScan !== undefined) {
        // Skills past the scan limit are unknown, so no name can be cleared.
        throw new Error(
          `skill scan incomplete (${incompleteScan}); skill ${name} is blocked; inspect the skill directory`
        );
      }
      if (failClosed) {
        if (server !== undefined && !isIgnored("mcp", server)) {
          throw new Error(`lockfile ${lock.status}: MCP server ${server} is blocked; run lock`);
        }
        if (name !== undefined && matches.length > 0) {
          throw new Error(`lockfile ${lock.status}: skill ${name} is blocked; run lock`);
        }
        return;
      }
      if (!result.locked) return;
      if (server !== undefined && changedMCPServers(result).has(server)) {
        throw new Error(`MCP server ${server} changed since opencode.lock.json; review and relock`);
      }
      const changed = changedSkills(result);
      const hit = matches.find((id) => changed.has(id));
      if (name !== undefined && hit !== undefined) {
        throw new Error(
          `skill ${name}${hit === name ? "" : ` (${hit})`} changed since opencode.lock.json; review and relock`
        );
      }
    },

    "experimental.chat.system.transform": async (event, output) => {
      const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
      if (sessionID.length === 0 || warned.has(sessionID)) return;
      warned.add(sessionID);
      if (!result.locked) {
        output.system.push(
          failClosed
            ? `opencode-integrity: lockfile ${lock.status} at ${options.lockfile}; enforce blocks project MCP tools and skills. Run the CLI lock after review.`
            : `opencode-integrity: no lockfile at ${options.lockfile}. Audit only on V1; run the CLI to create one.`
        );
        return;
      }
      if (!result.ok) {
        output.system.push(`opencode-integrity: drift detected.\n${describeAudit(result, false)}`);
      }
    },

    event: async ({ event }) => {
      if (event.type === "session.created") {
        if (!result.locked) log("session started without a lockfile");
        else if (!result.ok) log(`session started with ${result.drift.length} drift entries`);
      }
    },

    dispose: async () => undefined,
  };

  return hooks;
}
