#!/usr/bin/env node
import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import {
  collectStaticAssets,
  describeAudit,
  filterAssets,
  filterIgnored,
  mergeRuntimeTools,
} from "./audit.ts";
import {
  loadGlobalMcpConfig,
  loadOutsideMcpConfig,
  loadProjectConfig,
  mergeMcpMaps,
} from "./config.ts";
import {
  audit,
  createLockfile,
  formatDrift,
  loadLockfile,
  severityCounts,
  writeLockfile,
} from "./lockfile.ts";
import { decideMcpServer, loadMcpPolicy, mcpServerDisabled } from "./mcp-policy.ts";
import { expandPath, parseOptions } from "./options.ts";
import { generatePolicy } from "./policy.ts";
import { toSarif } from "./sarif.ts";
import { compareStrings, realPath } from "./util.ts";
import { VERSION } from "./version.ts";

type Command = "audit" | "lock" | "check" | "diff" | "policy" | "mcp-policy" | "version";

interface Args {
  command: Command;
  directory: string;
  home: string;
  lockfile?: string;
  policy?: string;
  format: "text" | "json" | "sarif";
  strict: boolean;
  ignore: string[];
  includeGlobal: boolean;
  denyUnlisted: boolean;
  include?: string;
}

function parseArgs(argv: readonly string[]): Args {
  const output: Args = {
    command: "audit",
    directory: process.cwd(),
    home: homedir(),
    format: "text",
    strict: false,
    ignore: [],
    includeGlobal: false,
    denyUnlisted: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const next = (): string => {
      index += 1;
      return argv[index] ?? "";
    };
    if (["audit", "lock", "check", "diff", "policy", "mcp-policy", "version"].includes(arg)) {
      output.command = arg as Command;
      continue;
    }
    switch (arg) {
      case "--directory":
      case "-C":
        output.directory = resolve(next());
        break;
      case "--home":
        output.home = resolve(next());
        break;
      case "--lockfile":
        output.lockfile = next();
        break;
      case "--policy":
        output.policy = next();
        break;
      case "--json":
        output.format = "json";
        break;
      case "--format": {
        const value = next();
        output.format = value === "json" || value === "sarif" ? value : "text";
        break;
      }
      case "--strict":
        output.strict = true;
        break;
      case "--ignore":
        output.ignore.push(next());
        break;
      case "--include-global":
        output.includeGlobal = true;
        break;
      case "--deny-unlisted":
        output.denyUnlisted = true;
        break;
      case "--include":
        output.include = next();
        break;
      case "--version":
      case "-v":
        output.command = "version";
        break;
      default:
        break;
    }
  }
  return output;
}

function usage(): string {
  return [
    "opencode-integrity <audit|lock|check|diff|policy|mcp-policy|version> [options]",
    "",
    "  audit       show loaded assets and drift (exit 0)",
    "  lock        write opencode.lock.json from the current project",
    "  check       compare against the lockfile (exit 1 on drift)",
    "  diff        print the drift report (exit 0)",
    "  policy      emit OpenCode policy allow statements from the lockfile",
    "  mcp-policy  check configured MCP servers against a trusted policy file",
    "",
    "  --directory, -C <path>  project directory (default: cwd)",
    "  --home <path>           home directory (default: $HOME)",
    "  --lockfile <path>       lockfile path (default: <project>/opencode.lock.json)",
    "  --policy <path>         mcp-policy: trusted policy file outside the workspace",
    "  --format text|json|sarif",
    "  --strict                audit exits 1 on drift or an unlocked project",
    "  --ignore <pattern>      ignore an asset id (repeatable)",
    "  --include-global        include global MCP config (runtime also plugins/skills)",
    "  --deny-unlisted         policy: prepend deny * so the output is a real allowlist",
    "  --include <classes>     policy: comma-separated plugins,mcp,skills",
  ].join("\n");
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "version") {
    console.log(`opencode-integrity ${VERSION}`);
    return 0;
  }
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(usage());
    return 0;
  }

  const options = parseOptions(
    {
      lockfile: args.lockfile,
      ignore: args.ignore,
      include:
        args.command === "policy" && args.include !== undefined
          ? args.include.split(",")
          : undefined,
      includeGlobal: args.includeGlobal,
      mode: "warn",
    },
    args.directory,
    args.home
  );

  if (args.command === "mcp-policy") {
    if (args.policy === undefined || args.policy.trim().length === 0) {
      console.error("mcp-policy requires --policy <path>");
      return 1;
    }
    const policyPath = expandPath(args.policy, args.directory, args.home);
    const loaded = await loadMcpPolicy(policyPath, args.directory);
    if (loaded.error !== undefined) {
      console.error(`MCP policy ${loaded.path}: ${loaded.error}`);
      return 1;
    }
    const policy = loaded.policy;
    if (policy === undefined) {
      console.error(`MCP policy ${loaded.path}: no policy loaded`);
      return 1;
    }
    const context = { home: args.home };
    const config = await loadProjectConfig(args.directory, context);
    for (const warning of config.warnings) console.error(`warning: ${warning}`);
    const globalConfig = args.includeGlobal
      ? await loadGlobalMcpConfig(args.home, context)
      : undefined;
    const outsideConfig = args.includeGlobal
      ? await loadOutsideMcpConfig(args.directory, context)
      : undefined;
    for (const warning of [...(globalConfig?.warnings ?? []), ...(outsideConfig?.warnings ?? [])])
      console.error(`warning: ${warning}`);
    const unsafeMcp =
      config.unsafeMcp || globalConfig?.unsafeMcp === true || outsideConfig?.unsafeMcp === true;
    const mcp =
      globalConfig === undefined
        ? config.mcp
        : mergeMcpMaps(globalConfig.mcp, outsideConfig?.mcp, config.mcp);
    const servers = Object.entries(mcp)
      .map(([name, value]) => {
        const decision = unsafeMcp
          ? {
              allowed: false,
              reason: "MCP configuration is unsafe or unreadable; failing closed",
            }
          : decideMcpServer(value, policy, { workspace: args.directory });
        return {
          name,
          disabled: mcpServerDisabled(value),
          allowed: decision.allowed,
          reason: decision.reason,
        };
      })
      .sort((a, b) => compareStrings(a.name, b.name));
    const blocked = servers.filter((entry) => !entry.allowed && !entry.disabled);
    if (args.format === "json") {
      console.log(JSON.stringify({ policy: loaded.path, unsafeMcp, servers }, null, 2));
    } else {
      console.log(`MCP policy ${loaded.path}`);
      for (const server of servers) {
        const state = server.disabled ? "disabled" : server.allowed ? "allow" : "block";
        console.log(`  ${state.padEnd(8)} ${server.name}: ${server.reason}`);
      }
      if (blocked.length > 0) {
        console.log(`summary: ${blocked.length} server(s) blocked by policy`);
      }
      if (unsafeMcp) {
        console.log("summary: MCP configuration is unsafe or unreadable; failing closed");
      }
    }
    if (unsafeMcp) {
      console.error("mcp-policy: MCP configuration is unsafe or unreadable; failing closed");
    }
    return blocked.length > 0 || unsafeMcp ? 1 : 0;
  }

  const current = await collectStaticAssets(args.directory, args.home, options);
  const loaded = await loadLockfile(options.lockfile);
  const rawPrevious = loaded.lockfile;
  const previous =
    rawPrevious === undefined
      ? undefined
      : { ...rawPrevious, assets: filterAssets(rawPrevious.assets, options.include) };
  if (loaded.status === "invalid" && args.command !== "lock") {
    console.error(`error: lockfile ${options.lockfile} is invalid (JSON or schema)`);
  }

  if (args.command === "lock") {
    const merged = filterAssets(mergeRuntimeTools(current.assets, previous), options.include);
    const lockfile = createLockfile(merged, undefined, VERSION);
    await writeLockfile(options.lockfile, lockfile);
    if (args.format === "json") console.log(JSON.stringify(lockfile, null, 2));
    else {
      for (const warning of current.warnings) console.error(`warning: ${warning}`);
      console.log(`locked ${options.lockfile}`);
      console.log(
        `assets: ${Object.keys(merged.plugins).length} plugin(s), ${Object.keys(merged.mcp).length} MCP server(s), ${Object.keys(merged.skills).length} skill(s)`
      );
      const missing = Object.entries(merged.mcp)
        .filter(([, asset]) => Object.keys(asset.tools ?? {}).length === 0)
        .map(([name]) => name);
      if (missing.length > 0) {
        console.log(
          `warning: no runtime MCP tool descriptors for ${missing.join(", ")}; run /integrity lock inside OpenCode to pin tool definitions.`
        );
      }
    }
    return 0;
  }

  if (args.command === "policy") {
    const assets = previous?.assets ?? current.assets;
    console.log(
      JSON.stringify(
        generatePolicy(assets, {
          denyUnlisted: args.denyUnlisted,
          include: options.include,
          resolvePlugin: (source) => {
            const targets = current.policyTargets.get(source);
            if (targets !== undefined) return targets;
            if (source !== "." && !source.startsWith("./")) return source;
            const target = resolve(args.directory, source);
            const real = realPath(target);
            return real === target ? [target] : [target, real];
          },
        }),
        null,
        2
      )
    );
    return 0;
  }

  const merged = filterAssets(mergeRuntimeTools(current.assets, previous), options.include);
  const result = audit(previous?.assets, merged, current.warnings, false, loaded.status);
  const drift = filterIgnored(result.drift, options.ignore);
  const final = { ...result, drift, ok: drift.length === 0 };

  if (args.format === "sarif") {
    const uri = relative(args.directory, options.lockfile) || options.lockfile;
    console.log(JSON.stringify(toSarif(drift, VERSION, uri, !final.locked), null, 2));
  } else if (args.format === "json") {
    console.log(JSON.stringify(final, null, 2));
  } else if (args.command === "diff") {
    console.log(drift.length === 0 ? "no drift" : formatDrift(drift));
  } else {
    console.log(describeAudit(final, args.command === "audit"));
    if (final.locked && !final.ok) {
      const counts = severityCounts(drift);
      console.log(
        `summary: ${counts.high ?? 0} high, ${counts.medium ?? 0} medium, ${counts.low ?? 0} low`
      );
    }
  }

  if (args.command === "check") return final.ok && final.locked ? 0 : 1;
  if (args.command === "audit" && args.strict) return final.ok && final.locked ? 0 : 1;
  return 0;
}

process.exitCode = await main();
