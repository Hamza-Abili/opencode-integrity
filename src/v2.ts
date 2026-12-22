import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import {
  mcpConfigAsset,
  mcpToolAsset,
  normalizeSkillPath,
  serverForTool,
  skillContentHash,
  toolID,
  toolNamespaceOf,
} from "./assets.ts";
import { describeAudit } from "./audit.ts";
import { loadGlobalMcpConfig, loadOutsideMcpConfig, loadProjectConfig } from "./config.ts";
import { loadLockfile, lockfileDigest } from "./lockfile.ts";
import { decideMcpServer, loadMcpPolicy, mcpServerDisabled } from "./mcp-policy.ts";
import { parseOptions } from "./options.ts";
import {
  changedMCPServers,
  changedSkills,
  dataArray,
  inspectRuntime,
  lockRuntime,
  type RuntimeAudit,
  type RuntimeContext,
  skillDirectoryHashes,
} from "./runtime.ts";
import {
  INTEGRITY_COMMAND,
  LOCK_TOOL_DESCRIPTION,
  LOCK_TOOL_INPUT,
  LOCK_TOOL_NAME,
  STATUS_TOOL_DESCRIPTION,
  STATUS_TOOL_INPUT,
  STATUS_TOOL_NAME,
  statusTool,
} from "./tool.ts";
import type { Lockfile, LockStatus } from "./types.ts";
import { ignored, isInside, own, promptSafe, realPath } from "./util.ts";
import { VERSION } from "./version.ts";

type Json = Record<string, unknown>;
interface Disposable {
  dispose(): Promise<void> | void;
}

interface ToolEditor {
  list(): readonly Json[];
  add(tool: Json): void;
  remove?(id: string): void;
}

interface SkillEditor {
  list(): readonly Json[];
  remove(id: string): void;
}

interface McpEditor {
  list(): readonly [string, Json][];
  update(name: string, update: (value: Json) => void): void;
  remove(name: string): void;
}

interface V2Context extends RuntimeContext {
  readonly location?: { readonly directory?: string };
  readonly options?: unknown;
  readonly app?: { readonly version?: string };
  readonly permission?: {
    assert(input: Json): Promise<void>;
    hook?(name: "evaluate", callback: (event: Json) => Promise<void> | void): Promise<Disposable>;
  };
  readonly mcp?: {
    list(): Promise<unknown>;
    transform(callback: (editor: McpEditor) => void): Promise<Disposable>;
    reload?(): Promise<void>;
  };
  readonly skill?: {
    list(): Promise<unknown>;
    transform(callback: (editor: SkillEditor) => void): Promise<Disposable>;
    reload?(): Promise<void>;
  };
  readonly command?: {
    transform(callback: (editor: { add(command: Json): void }) => void): Promise<Disposable>;
  };
  readonly tool?: {
    list(): Promise<readonly unknown[]>;
    transform(callback: (editor: ToolEditor) => void): Promise<Disposable>;
    reload?(): Promise<void>;
    hook?(name: string, callback: (event: Json) => Promise<void> | void): Promise<Disposable>;
  };
  readonly session: {
    hook(name: string, callback: (event: Json) => Promise<void> | void): Promise<Disposable>;
    synthetic(input: { sessionID: string; text: string }): Promise<unknown>;
  };
}

interface LockState {
  readonly status: LockStatus;
  readonly lockfile?: Lockfile;
  readonly digest?: string;
}

function object(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function debug(...values: unknown[]): void {
  if (process.env.OPENCODE_INTEGRITY_DEBUG === "1") {
    console.error("[opencode-integrity:debug]", ...values);
  }
}

async function toolError(message: string): Promise<Error> {
  try {
    const specifier = "@opencode/plugin";
    const module = (await import(specifier)) as {
      Tool?: { Error?: new (input: { message: string }) => Error };
    };
    if (module.Tool?.Error !== undefined) return new module.Tool.Error({ message });
  } catch {
    // V1 or authoring package unavailable.
  }
  const error = new Error(message);
  error.name = "Tool.Error";
  return error;
}

function toolNameFromInput(input: unknown): string | undefined {
  const value = object(input);
  return typeof value.id === "string"
    ? value.id
    : typeof value.name === "string"
      ? value.name
      : undefined;
}

/** A transform-safe copy of a tool descriptor (no `execute`). */
function descriptor(tool: Json): Json {
  const options = object(tool.options);
  return {
    id: tool.id,
    name: tool.name,
    description: tool.description,
    input: tool.input,
    output: tool.output,
    annotations: tool.annotations,
    options: typeof options.namespace === "string" ? { namespace: options.namespace } : {},
  };
}

function clone(value: Json): Json {
  try {
    return JSON.parse(JSON.stringify(value)) as Json;
  } catch {
    return { ...value };
  }
}

const MAX_REPORT_LINES = 40;
const MAX_SESSIONS = 1000;
const AUDIT_TTL_MS = 2000;

export async function setup(
  input: unknown,
  environment: { home?: string; timers?: boolean } = {}
): Promise<() => Promise<void>> {
  const ctx = input as V2Context;
  const directory = ctx.location?.directory ?? process.cwd();
  const home = environment.home ?? homedir();
  const options = parseOptions(ctx.options, directory, home);
  const enforce = options.mode === "enforce";
  const disposables: Disposable[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  const canForceAsk = ctx.permission?.hook !== undefined;
  const project = await loadProjectConfig(directory, { home });
  const scopeRoot = project.scopeRoot;
  const projectServers = new Set(Object.keys(project.mcp));

  // Trusted lock snapshot: enforcement always uses these bytes. A later change
  // on disk that did not come from /integrity lock is tampering.
  const initial = await loadLockfile(options.lockfile);
  let lockState: LockState = initial;
  let fingerprint = await fileFingerprint(options.lockfile);
  if (initial.status === "invalid") {
    console.error(`[opencode-integrity] lockfile ${options.lockfile} is invalid (JSON or schema)`);
  }
  const failClosed = (): boolean => enforce && !options.allowUnlocked && lockState.status !== "ok";
  const lockAssets = () => (lockState.status === "ok" ? lockState.lockfile?.assets : undefined);

  const isIgnored = (asset: string, id: string): boolean =>
    options.ignore.length > 0 &&
    (ignored(id, options.ignore) || ignored(`${asset}:${id}`, options.ignore));
  const mcpInScope = (name: string): boolean => options.includeGlobal || projectServers.has(name);
  const skillInScope = (path: string): boolean =>
    options.includeGlobal || isInside(scopeRoot, path);

  // Session-visible state captured by the transforms.
  let resolvedMcp: Array<[string, Json]> | undefined;
  const observedTools = new Map<string, Json>();
  let quarantinedTools = new Set<string>();
  let toolsSeen = new Set<string>();
  let quarantinedSkills = new Set<string>();
  const observedSkills = new Map<string, Json>();
  let trusted: Lockfile | undefined = initial.lockfile;
  let skillsSeen = new Set<string>();
  let skillHashes = new Map<string, { hash: string; truncated: boolean }>();
  let cached: RuntimeAudit | undefined;
  let enforcement: { audit: RuntimeAudit; at: number } | undefined;
  const warnedSessions = new Set<string>();

  const serverNames = (): string[] =>
    resolvedMcp?.map(([name]) => name) ?? Object.keys(project.mcp);
  const overrides = () => ({
    mcpConfigs: resolvedMcp,
    tools: [...observedTools.values()],
    skills: [...observedSkills.values()],
  });
  const invalidate = () => {
    cached = undefined;
    enforcement = undefined;
  };

  const protectedPaths = (): string[] => {
    const paths = [
      options.lockfile,
      ...(options.mcpPolicy === undefined ? [] : [options.mcpPolicy]),
    ];
    return [
      ...new Set(
        paths.flatMap((path) => [
          resolve(path),
          resolve(realPath(dirname(path)), basename(path)),
          realPath(path),
        ])
      ),
    ];
  };
  const touchesProtected = (resource: string): boolean => {
    // Relative resources may be relative to the session directory or to the
    // worktree root (when the session runs in a subdirectory); check both.
    const bases = isAbsolute(resource) ? [""] : [directory, scopeRoot];
    const candidates = bases.flatMap((base) => {
      const absolute = base === "" ? resolve(resource) : resolve(base, resource);
      return [absolute, resolve(realPath(dirname(absolute)), basename(absolute))];
    });
    const targets = protectedPaths();
    return candidates.some((candidate) => targets.includes(candidate));
  };

  if (ctx.permission?.hook !== undefined) {
    disposables.push(
      await ctx.permission.hook("evaluate", (event) => {
        if (event.action === "integrity_lock") {
          event.effect = "ask";
          return;
        }
        // File tools (write/edit/patch, including deletes) use the `edit` action.
        if (event.action !== "edit" || event.effect === "deny") return;
        const resources = Array.isArray(event.resources) ? event.resources : [];
        const hit = resources.find(
          (resource): resource is string =>
            typeof resource === "string" && touchesProtected(resource)
        );
        if (hit === undefined) return;
        if (enforce) {
          event.effect = "deny";
          event.message = `opencode-integrity: ${hit} is protected; use /integrity lock`;
        } else {
          event.effect = "ask";
        }
      })
    );
  }

  async function checkTamper(): Promise<void> {
    if (lockState.status === "tampered") return;
    const next = await fileFingerprint(options.lockfile);
    if (next === fingerprint) return;
    fingerprint = next;
    const digest = await lockfileDigest(options.lockfile);
    if (digest === lockState.digest) return;
    lockState = { status: "tampered" };
    invalidate();
    console.error(
      `[opencode-integrity] ${options.lockfile} changed on disk outside /integrity lock; ${enforce ? "failing closed" : "reporting"} until reload`
    );
    if (enforce) await reloadTransforms();
  }

  // --- MCP: policy and lock enforcement on the resolved configuration -------
  let policy: Awaited<ReturnType<typeof loadMcpPolicy>> | undefined;
  let unsafeReason: string | undefined;
  if (options.mcpPolicy !== undefined) {
    policy = await loadMcpPolicy(options.mcpPolicy, directory);
    if (policy.error !== undefined) {
      console.error(`[opencode-integrity] MCP policy ${policy.path}: ${policy.error}`);
    }
    const global = await loadGlobalMcpConfig(home);
    const outside = await loadOutsideMcpConfig(directory, { home });
    // Substitutions are expanded by OpenCode before this transform sees the
    // config; only prototype keys and unreadable files are unfaithful.
    unsafeReason =
      project.unsafeMcp || global.unsafeMcp || outside.unsafeMcp
        ? "MCP configuration is unsafe or unreadable; policy is failing closed"
        : undefined;
    if (unsafeReason !== undefined) console.error(`[opencode-integrity] ${unsafeReason}`);
    if (ctx.mcp?.transform === undefined) {
      console.error(
        "[opencode-integrity] MCP policy cannot be applied: ctx.mcp.transform is unavailable"
      );
    }
  }
  if (ctx.mcp?.transform !== undefined) {
    disposables.push(
      await ctx.mcp.transform((editor) => {
        const entries = editor.list();
        resolvedMcp = entries.map(([name, config]) => [name, clone(config)]);
        invalidate();
        for (const [name, config] of entries) {
          if (policy !== undefined && !mcpServerDisabled(config, "v2")) {
            const loaded = policy;
            const decision =
              loaded.policy === undefined
                ? { allowed: false, reason: `policy invalid: ${loaded.error ?? "unreadable"}` }
                : unsafeReason !== undefined
                  ? { allowed: false, reason: unsafeReason }
                  : decideMcpServer(config, loaded.policy, { workspace: directory });
            if (!decision.allowed) {
              if (enforce) {
                editor.remove(name);
                console.error(
                  `[opencode-integrity] MCP policy blocked ${name}: ${decision.reason}`
                );
                continue;
              }
              console.error(
                `[opencode-integrity] MCP policy would block ${name}: ${decision.reason}`
              );
            }
          }
          if (!enforce || !options.include.includes("mcp")) continue;
          const current = mcpConfigAsset(name, config);
          if (current === undefined || isIgnored("mcp", name)) continue;
          if (!mcpInScope(name)) continue;
          let disable = failClosed();
          const assets = lockAssets();
          if (!disable && assets !== undefined) {
            const previous = own(assets.mcp, name);
            disable = previous === undefined || previous.configHash !== current.configHash;
          }
          if (disable) {
            editor.update(name, (value) => {
              value.disabled = true;
            });
          }
        }
      })
    );
  }

  // --- MCP tools: quarantine before the model sees the descriptor ----------
  const toolTransform = (editor: ToolEditor): void => {
    const seen = new Set<string>();
    const quarantine = new Set<string>();
    const servers = serverNames();
    for (const tool of editor.list()) {
      const id = toolID(tool);
      if (id.length === 0) continue;
      const server = serverForTool(id, servers, toolNamespaceOf(tool));
      if (server === undefined) continue;
      seen.add(id);
      observedTools.set(id, descriptor(tool));
      if (!enforce || !options.include.includes("mcp")) continue;
      if (isIgnored("mcp", server) || isIgnored("mcp-tool", `${server}:${id}`)) continue;
      if (!mcpInScope(server)) continue;
      let remove = failClosed();
      const assets = lockAssets();
      if (!remove && assets !== undefined) {
        const previous = own(assets.mcp, server);
        const locked = own(previous?.tools, id);
        remove =
          locked === undefined || locked.descriptorHash !== mcpToolAsset(tool)?.descriptorHash;
      }
      if (!remove) continue;
      quarantine.add(id);
      if (typeof editor.remove === "function") editor.remove(id);
    }
    toolsSeen = seen;
    if (quarantine.size > 0 && [...quarantine].some((id) => !quarantinedTools.has(id))) {
      console.error(
        `[opencode-integrity] quarantined ${quarantine.size} MCP tool(s) not matching the lock: ${[...quarantine].join(", ")}`
      );
    }
    quarantinedTools = quarantine;
    invalidate();
  };

  const skillTransform = (editor: SkillEditor): void => {
    const seen = new Set<string>();
    const quarantine = new Set<string>();
    for (const skill of editor.list()) {
      const id = typeof skill.id === "string" ? skill.id : undefined;
      if (id === undefined) continue;
      const path = typeof skill.path === "string" ? skill.path : "";
      seen.add(id);
      if (path.startsWith("skill://") || path.length === 0) continue;
      observedSkills.set(id, { id, path, content: skillContent(skill, path) });
      if (!enforce || !options.include.includes("skills") || isIgnored("skill", id)) continue;
      if (!skillInScope(path)) continue;
      let remove = failClosed();
      const assets = lockAssets();
      if (!remove && assets !== undefined) {
        const previous = own(assets.skills, id);
        const directoryHash = skillHashes.get(id);
        remove =
          previous === undefined ||
          previous.contentHash !==
            skillContentHash(path, typeof skill.content === "string" ? skill.content : undefined) ||
          previous.path !== normalizeSkillPath(directory, path) ||
          directoryHash?.truncated === true ||
          (directoryHash !== undefined && previous.directoryHash !== directoryHash.hash);
      }
      if (!remove) continue;
      quarantine.add(id);
      editor.remove(id);
    }
    skillsSeen = seen;
    quarantinedSkills = quarantine;
    invalidate();
  };

  let toolRegistration: Disposable | undefined;
  let skillRegistration: Disposable | undefined;
  if (ctx.tool?.transform !== undefined) {
    toolRegistration = await ctx.tool.transform(toolTransform);
  }
  if (ctx.skill?.transform !== undefined) {
    skillHashes = await skillDirectoryHashes(ctx).catch(() => new Map());
    skillRegistration = await ctx.skill.transform(skillTransform);
  }

  /**
   * Transforms run in registration order. OpenCode adds filesystem skills
   * (and could add MCP tools) through transforms registered after plugin
   * setup, which ours would not see. When the live list contains entries our
   * transform never saw, re-register at the end of the chain and reload.
   */
  async function ensureTransformsLast(): Promise<void> {
    if (ctx.tool?.transform !== undefined && ctx.tool.list !== undefined) {
      const live = await ctx.tool.list().catch(() => [] as readonly unknown[]);
      const servers = serverNames();
      const unseen = live.some((tool) => {
        const value = object(tool);
        const id = toolID(value);
        return (
          id.length > 0 &&
          !toolsSeen.has(id) &&
          serverForTool(id, servers, toolNamespaceOf(value)) !== undefined
        );
      });
      if (unseen) {
        // Register the replacement first so there is no window without it.
        const previous = toolRegistration;
        toolRegistration = await ctx.tool.transform(toolTransform);
        await previous?.dispose();
        await ctx.tool.reload?.();
      }
    }
    if (ctx.skill?.transform !== undefined) {
      const live = dataArray(await ctx.skill.list().catch(() => []));
      const unseen = live.some((skill) => {
        const id = object(skill).id;
        return typeof id === "string" && !skillsSeen.has(id);
      });
      if (unseen) {
        skillHashes = await skillDirectoryHashes(ctx).catch(() => skillHashes);
        const previous = skillRegistration;
        skillRegistration = await ctx.skill.transform(skillTransform);
        await previous?.dispose();
        await ctx.skill.reload?.();
      }
    }
  }

  async function reloadTransforms(): Promise<void> {
    try {
      if (ctx.skill !== undefined) skillHashes = await skillDirectoryHashes(ctx);
      await ctx.tool?.reload?.();
      await ctx.skill?.reload?.();
    } catch (error) {
      debug("reload failed", error);
    }
  }

  if (environment.timers !== false) {
    for (const delay of [500, 2000, 6000, 15000]) {
      const timer = setTimeout(() => {
        ensureTransformsLast().catch((error) => debug("ensureTransformsLast", error));
      }, delay);
      (timer as { unref?: () => void }).unref?.();
      timers.push(timer);
    }
  }

  const refresh = async (): Promise<RuntimeAudit> => {
    await checkTamper();
    cached = await inspectRuntime(ctx, options, directory, home, lockState, overrides());
    return cached;
  };

  const enforcementAudit = async (): Promise<RuntimeAudit> => {
    if (enforcement !== undefined && Date.now() - enforcement.at < AUDIT_TTL_MS) {
      return enforcement.audit;
    }
    const enforcementOptions = {
      ...options,
      include: options.include.filter((kind) => kind !== "plugins"),
    };
    const result = await inspectRuntime(
      ctx,
      enforcementOptions,
      directory,
      home,
      lockState,
      overrides()
    );
    enforcement = { audit: result, at: Date.now() };
    return result;
  };

  const report = (result: RuntimeAudit): string | undefined => {
    const lines: string[] = [];
    if (!result.locked) {
      const why =
        lockState.status === "missing"
          ? `no lockfile at ${options.lockfile}. Run /integrity lock to pin plugins, MCP tools and skills.`
          : `lockfile ${lockState.status} (${options.lockfile}).`;
      lines.push(
        `opencode-integrity: ${why}${failClosed() ? " enforce is failing closed: project MCP tools, skills and Code Mode are blocked." : ""}`
      );
    } else if (result.drift.length > 0 || quarantinedTools.size > 0 || quarantinedSkills.size > 0) {
      lines.push(`opencode-integrity: drift detected (${options.mode}).`);
      lines.push(...describeAudit(result, false).split("\n"));
      if (quarantinedTools.size > 0)
        lines.push(`quarantined MCP tools: ${[...quarantinedTools].join(", ")}`);
      if (quarantinedSkills.size > 0)
        lines.push(`quarantined skills: ${[...quarantinedSkills].join(", ")}`);
    } else {
      return undefined;
    }
    const capped = lines.slice(0, MAX_REPORT_LINES).map((line) => promptSafe(line, 300));
    if (lines.length > MAX_REPORT_LINES) capped.push(`… ${lines.length - MAX_REPORT_LINES} more`);
    return capped.join("\n");
  };

  // First context per session: refresh and inject a short, sanitized report.
  disposables.push(
    await ctx.session.hook("context", async (event) => {
      const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
      if (sessionID.length === 0 || warnedSessions.has(sessionID)) return;
      if (warnedSessions.size >= MAX_SESSIONS) warnedSessions.clear();
      warnedSessions.add(sessionID);
      await ensureTransformsLast().catch((error) => debug("ensureTransformsLast", error));
      const text = report(await refresh());
      if (text !== undefined && Array.isArray(event.system)) {
        event.system.push({ type: "text", text });
      }
    })
  );

  const isMcpTool = (tool: string): boolean =>
    observedTools.has(tool) || serverForTool(tool, serverNames()) !== undefined;

  const skillInfo = async (id: string): Promise<Json | undefined> => {
    if (ctx.skill === undefined) return undefined;
    const list = dataArray(await ctx.skill.list().catch(() => []));
    return list.map(object).find((skill) => skill.id === id);
  };

  if (ctx.tool?.hook !== undefined) {
    disposables.push(
      await ctx.tool.hook("execute.before", async (event) => {
        if (!enforce) return;
        const tool = typeof event.tool === "string" ? event.tool : "";
        const mcp = tool !== "execute" && tool !== "skill" && isMcpTool(tool);
        // Fast path: built-in and plugin tools are not integrity assets.
        if (tool !== "execute" && tool !== "skill" && !mcp) return;
        await checkTamper();
        await ensureTransformsLast().catch((error) => debug("ensureTransformsLast", error));
        const relock = "review and run /integrity lock";

        if (failClosed()) {
          const reason = `opencode-integrity enforce: lockfile ${lockState.status} (${options.lockfile})`;
          if (
            tool === "execute" &&
            (options.include.includes("mcp") || options.include.includes("skills"))
          )
            throw await toolError(`${reason}; Code Mode is blocked; ${relock}`);
          if (tool === "skill" && options.include.includes("skills")) {
            const id = toolNameFromInput(event.input);
            const info = id === undefined ? undefined : await skillInfo(id);
            const path = typeof info?.path === "string" ? info.path : "";
            if (
              id !== undefined &&
              !path.startsWith("skill://") &&
              (path.length === 0 || skillInScope(path)) &&
              !isIgnored("skill", id)
            )
              throw await toolError(`${reason}; skill ${id} is blocked; ${relock}`);
          }
          if (mcp && options.include.includes("mcp")) {
            const server = serverForTool(
              tool,
              serverNames(),
              toolNamespaceOf(observedTools.get(tool))
            );
            // Unattributable tools fail closed; servers outside the project
            // scope (global config) are not covered by the project lock.
            if (server === undefined || (mcpInScope(server) && !isIgnored("mcp", server)))
              throw await toolError(`${reason}; MCP tool ${tool} is blocked; ${relock}`);
          }
          return;
        }

        const result = await enforcementAudit();
        if (tool === "execute") {
          // Code Mode can reach any MCP tool or skill through property access
          // or aliases, so fail closed for the whole catalog while drift exists.
          if (
            (options.include.includes("mcp") &&
              (changedMCPServers(result).size > 0 || quarantinedTools.size > 0)) ||
            (options.include.includes("skills") &&
              (changedSkills(result).size > 0 || quarantinedSkills.size > 0))
          ) {
            throw await toolError(
              `MCP tools or skills changed since opencode.lock.json; ${relock}`
            );
          }
          return;
        }
        if (tool === "skill") {
          const name = toolNameFromInput(event.input);
          if (
            name !== undefined &&
            (quarantinedSkills.has(name) || changedSkills(result).has(name))
          ) {
            throw await toolError(`skill ${name} changed since opencode.lock.json; ${relock}`);
          }
          return;
        }
        if (quarantinedTools.has(tool)) {
          throw await toolError(`${tool} changed since opencode.lock.json; ${relock}`);
        }
        const server = serverForTool(tool, serverNames(), toolNamespaceOf(observedTools.get(tool)));
        if (server !== undefined && changedMCPServers(result).has(server)) {
          throw await toolError(`MCP server ${server} changed since opencode.lock.json; ${relock}`);
        }
        if (result.drift.some((entry) => entry.asset === "mcp-tool" && entry.id === tool)) {
          throw await toolError(`${tool} changed since opencode.lock.json; ${relock}`);
        }
      })
    );
  }

  const lock = async (): Promise<{ text: string }> => {
    const result = await lockRuntime(ctx, options, directory, home, overrides(), trusted ?? null);
    lockState = { status: "ok", lockfile: result.lockfile, digest: result.digest };
    trusted = result.lockfile;
    fingerprint = await fileFingerprint(options.lockfile);
    invalidate();
    await reloadTransforms();
    try {
      await ctx.mcp?.reload?.();
    } catch (error) {
      debug("mcp reload failed", error);
    }
    return {
      text: `locked ${result.path} (${Object.keys(result.lockfile.assets.plugins).length} plugins, ${Object.keys(result.lockfile.assets.mcp).length} MCP servers, ${Object.keys(result.lockfile.assets.skills).length} skills).`,
    };
  };

  if (ctx.command?.transform !== undefined) {
    disposables.push(
      await ctx.command.transform((editor) => {
        editor.add({
          name: INTEGRITY_COMMAND.name,
          description: INTEGRITY_COMMAND.description,
          execute: async (commandInput: Json) => {
            const sessionID =
              typeof commandInput.sessionID === "string" ? commandInput.sessionID : "";
            if (sessionID.length === 0) return;
            const prompt = object(commandInput.prompt);
            const text =
              typeof prompt.text === "string"
                ? prompt.text
                : typeof commandInput.text === "string"
                  ? commandInput.text
                  : "";
            const action = text.trim().split(/\s+/)[0] || "audit";
            try {
              if (action === "lock") {
                if (ctx.permission?.assert !== undefined) {
                  await ctx.permission.assert({
                    sessionID,
                    action: "integrity_lock",
                    resources: [options.lockfile],
                    save: [],
                    metadata: { source: "opencode-integrity" },
                  });
                }
                const locked = await lock();
                await ctx.session.synthetic({
                  sessionID,
                  text: `opencode-integrity: ${locked.text}`,
                });
                return;
              }
              const result = await refresh();
              await ctx.session.synthetic({
                sessionID,
                text: `opencode-integrity ${VERSION} (${action}):\n${describeAudit(result, true)}${quarantinedTools.size > 0 ? `\nquarantined MCP tools: ${[...quarantinedTools].join(", ")}` : ""}${quarantinedSkills.size > 0 ? `\nquarantined skills: ${[...quarantinedSkills].join(", ")}` : ""}`,
              });
            } catch (error) {
              await ctx.session.synthetic({
                sessionID,
                text: `opencode-integrity: ${error instanceof Error ? error.message : String(error)}`,
              });
            }
          },
        });
      })
    );
  }

  if (ctx.tool?.transform !== undefined) {
    disposables.push(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: STATUS_TOOL_NAME,
          description: STATUS_TOOL_DESCRIPTION,
          input: STATUS_TOOL_INPUT,
          execute: async (toolInput: unknown) => ({
            content: (await statusTool(refresh, toolInput)).content,
          }),
        });
        if (canForceAsk)
          editor.add({
            name: LOCK_TOOL_NAME,
            description: LOCK_TOOL_DESCRIPTION,
            input: LOCK_TOOL_INPUT,
            execute: async (_toolInput: unknown, context: Json) => {
              const sessionID =
                typeof context.sessionID === "string" ? context.sessionID : undefined;
              if (sessionID === undefined || ctx.permission?.assert === undefined) {
                throw await toolError("integrity_lock requires an interactive session approval");
              }
              await ctx.permission.assert({
                sessionID,
                action: "integrity_lock",
                resources: [options.lockfile],
                save: [],
                metadata: { source: "opencode-integrity" },
              });
              return { content: (await lock()).text };
            },
          });
      })
    );
  }

  debug("ready", directory, options.mode);
  console.error(
    `[opencode-integrity] ready (mode=${options.mode}, lock=${options.lockfile}${failClosed() ? `, failing closed: lockfile ${lockState.status}` : ""})`
  );

  return async () => {
    for (const timer of timers) clearTimeout(timer);
    const all = [...disposables, toolRegistration, skillRegistration].filter(
      (entry): entry is Disposable => entry !== undefined
    );
    for (const disposable of all.reverse()) {
      try {
        await disposable.dispose();
      } catch {
        // Unload must not throw.
      }
    }
  };
}

function skillContent(skill: Json, path: string): string {
  if (typeof skill.content === "string" && skill.content.length > 0) return skill.content;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

async function fileFingerprint(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch {
    return "missing";
  }
}
