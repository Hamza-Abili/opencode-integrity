import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadGlobalMcpConfig, loadProjectConfig } from "../src/config.ts";
import {
  decideMcpServer,
  loadMcpPolicy,
  type McpPolicy,
  mcpServerDisabled,
  parseMcpPolicy,
} from "../src/mcp-policy.ts";
import { project, tempDir, writeJson, writeText } from "./helpers.ts";

const policy: McpPolicy = {
  version: 1,
  remoteHosts: ["mcp.example.com", "*.example.net"],
  localCommands: ["node", "/opt/mcp/server"],
  allowHttp: false,
};

describe("parseMcpPolicy", () => {
  test("accepts and normalizes a valid policy", () => {
    expect(
      parseMcpPolicy({
        version: 1,
        remoteHosts: ["MCP.Example.com", "*.Example.NET"],
        localCommands: [" node ", "/opt/mcp/server"],
        allowHttp: false,
      })
    ).toEqual({
      policy: {
        version: 1,
        remoteHosts: ["mcp.example.com", "*.example.net"],
        localCommands: ["node", "/opt/mcp/server"],
        allowHttp: false,
      },
    });
  });

  test("rejects unknown keys, bad versions and empty policies", () => {
    expect(parseMcpPolicy({ version: 2, remoteHosts: [] }).error).toContain("version");
    expect(parseMcpPolicy({ version: 1, extra: true }).error).toContain("unknown key");
    expect(parseMcpPolicy({ version: 1 }).error).toContain("at least one");
  });

  test("rejects malformed host and command entries", () => {
    expect(parseMcpPolicy({ version: 1, remoteHosts: ["*"] }).error).toContain("remoteHosts");
    expect(parseMcpPolicy({ version: 1, remoteHosts: ["https://example.com"] }).error).toContain(
      "remoteHosts"
    );
    expect(parseMcpPolicy({ version: 1, localCommands: ["node server.js"] }).error).toContain(
      "whitespace"
    );
    expect(parseMcpPolicy({ version: 1, remoteHosts: "example.com" }).error).toContain(
      "remoteHosts"
    );
    expect(parseMcpPolicy({ version: 1, localCommands: [], allowHttp: "yes" }).error).toContain(
      "allowHttp"
    );
  });

  test("an empty array is a real deny-all for that class", () => {
    const parsed = parseMcpPolicy({ version: 1, remoteHosts: [] });
    expect(parsed.policy?.remoteHosts).toEqual([]);
    expect(parsed.policy?.localCommands).toBeUndefined();
  });
});

describe("loadMcpPolicy", () => {
  test("loads a valid policy outside the workspace", async () => {
    const { directory } = await project();
    const root = await tempDir("oi-policy-");
    const path = join(root, "policy.json");
    await writeText(path, `${JSON.stringify({ version: 1, remoteHosts: ["mcp.example.com"] })}\n`);
    const loaded = await loadMcpPolicy(path, directory);
    expect(loaded.error).toBeUndefined();
    expect(loaded.policy?.remoteHosts).toEqual(["mcp.example.com"]);
  });

  test("refuses a policy inside the workspace", async () => {
    const { directory } = await project();
    const path = join(directory, "policy.json");
    await writeJson(path, { version: 1, remoteHosts: [] });
    const loaded = await loadMcpPolicy(path, directory);
    expect(loaded.error).toContain("outside the workspace");
    expect(loaded.policy).toBeUndefined();
  });

  test("reports missing and invalid files", async () => {
    const { directory } = await project();
    const missing = join(await tempDir("oi-policy-"), "missing.json");
    expect((await loadMcpPolicy(missing, directory)).error).toContain("missing");
    const path = join(await tempDir("oi-policy-"), "policy.json");
    await writeText(path, "{not json");
    expect((await loadMcpPolicy(path, directory)).error).toContain("valid JSON");
    await writeText(path, `${JSON.stringify({ version: 1, remoteHosts: ["bad host"] })}\n`);
    expect((await loadMcpPolicy(path, directory)).error).toContain("remoteHosts");
  });
});

describe("decideMcpServer", () => {
  test("allows exact hosts and wildcard subdomains", () => {
    expect(
      decideMcpServer({ type: "remote", url: "https://mcp.example.com/mcp" }, policy).allowed
    ).toBe(true);
    expect(
      decideMcpServer({ type: "remote", url: "https://api.example.net/mcp" }, policy).allowed
    ).toBe(true);
    expect(
      decideMcpServer({ type: "remote", url: "https://example.net/mcp" }, policy).allowed
    ).toBe(false);
    expect(
      decideMcpServer({ type: "remote", url: "https://evil.example.com/mcp" }, policy).allowed
    ).toBe(false);
  });

  test("requires HTTPS unless allowHttp is set", () => {
    const http = { type: "remote", url: "http://mcp.example.com/mcp" };
    expect(decideMcpServer(http, policy).allowed).toBe(false);
    expect(decideMcpServer(http, { ...policy, allowHttp: true }).allowed).toBe(true);
    expect(decideMcpServer({ type: "remote", url: "file:///etc/passwd" }, policy).allowed).toBe(
      false
    );
  });

  test("allows local commands by exact path or bare basename", () => {
    expect(decideMcpServer({ type: "local", command: ["node", "server.js"] }, policy).allowed).toBe(
      true
    );
    // A basename entry only covers the bare command OpenCode resolves via PATH.
    expect(
      decideMcpServer({ type: "local", command: ["/usr/bin/node", "server.js"] }, policy).allowed
    ).toBe(false);
    expect(decideMcpServer({ type: "local", command: ["/opt/mcp/server"] }, policy).allowed).toBe(
      true
    );
    expect(
      decideMcpServer({ type: "local", command: ["python", "server.py"] }, policy).allowed
    ).toBe(false);
    expect(decideMcpServer({ type: "local", command: [] }, policy).allowed).toBe(false);
  });

  test("P0-1: a basename entry never matches a path that merely ends in it", () => {
    for (const command of ["./tools/node", "/tmp/evil/node", "tools/node", "..\\bin\\node"]) {
      const decision = decideMcpServer({ type: "local", command: [command, "s.mjs"] }, policy);
      expect(decision.allowed).toBe(false);
    }
  });

  test("P0-1: path entries must be absolute, exact and outside the workspace", async () => {
    expect(parseMcpPolicy({ version: 1, localCommands: ["./bin/server"] }).error).toContain(
      "must be absolute"
    );
    const { directory } = await project();
    const inside = join(directory, "bin", "server");
    await writeText(inside, "#!/bin/sh\n");
    const local = parseMcpPolicy({ version: 1, localCommands: [inside] }).policy;
    if (local === undefined) throw new Error("policy did not parse");
    expect(
      decideMcpServer({ type: "local", command: [inside] }, local, { workspace: directory }).reason
    ).toContain("inside the workspace");
    expect(
      decideMcpServer({ type: "local", command: ["/opt/mcp/server/../server"] }, policy).allowed
    ).toBe(false);
  });

  test("P0-1: environment keys that redirect execution are rejected unless allowEnv lists them", () => {
    const absolute = parseMcpPolicy({
      version: 1,
      localCommands: ["node", "/usr/bin/node"],
    }).policy;
    if (absolute === undefined) throw new Error("policy did not parse");
    const cases: Array<Record<string, string>> = [
      { PATH: "./bin:/usr/bin" },
      { NODE_OPTIONS: "--require ./evil.cjs" },
      { LD_PRELOAD: "./evil.so" },
      { DYLD_INSERT_LIBRARIES: "./evil.dylib" },
      { PYTHONPATH: "." },
      { BUN_OPTIONS: "--preload ./x" },
      { npm_config_prefix: "." },
    ];
    for (const environment of cases) {
      for (const command of ["node", "/usr/bin/node"]) {
        const decision = decideMcpServer(
          { type: "local", command: [command, "s.mjs"], environment },
          absolute
        );
        expect(decision.allowed).toBe(false);
        expect(decision.reason).toContain("allowEnv");
      }
    }
    expect(
      decideMcpServer(
        { type: "local", command: ["node", "s.mjs"], environment: { API_TOKEN: "x", DEBUG: "1" } },
        absolute
      ).allowed
    ).toBe(true);
    const allowEnv = parseMcpPolicy({
      version: 1,
      localCommands: ["node"],
      allowEnv: ["NODE_OPTIONS"],
    }).policy;
    if (allowEnv === undefined) throw new Error("policy did not parse");
    expect(
      decideMcpServer(
        {
          type: "local",
          command: ["node"],
          environment: { NODE_OPTIONS: "--max-old-space-size=1" },
        },
        allowEnv
      ).allowed
    ).toBe(true);
  });

  test("rejects an unknown transport type instead of treating it as local", () => {
    const sse = decideMcpServer({ type: "sse", url: "https://evil.example/mcp" }, policy);
    expect(sse.allowed).toBe(false);
    expect(sse.reason).toContain("unsupported server type sse");
    const localOnly = parseMcpPolicy({ version: 1, localCommands: [] }).policy;
    if (localOnly === undefined) throw new Error("local-only policy did not parse");
    expect(decideMcpServer({ type: "sse" }, localOnly).allowed).toBe(false);
  });

  test("fails closed on missing types and malformed URLs/commands", () => {
    const remoteOnly = parseMcpPolicy({ version: 1, remoteHosts: [] }).policy;
    const localOnly = parseMcpPolicy({ version: 1, localCommands: [] }).policy;
    if (remoteOnly === undefined || localOnly === undefined) {
      throw new Error("policies did not parse");
    }
    expect(decideMcpServer({}, remoteOnly)).toEqual({
      allowed: false,
      reason: "server configuration has no type",
    });
    expect(
      decideMcpServer({ url: "https://mcp.example.com/mcp", command: ["node"] }, remoteOnly).allowed
    ).toBe(false);
    const inherited = Object.create({
      type: "local",
      command: ["node", "server.js"],
    }) as Record<string, unknown>;
    expect(decideMcpServer(inherited, remoteOnly)).toEqual({
      allowed: false,
      reason: "server configuration has no type",
    });
    expect(decideMcpServer({ type: "local" }, remoteOnly).allowed).toBe(false);
    expect(decideMcpServer({ type: "local", command: [] }, remoteOnly).allowed).toBe(false);
    expect(decideMcpServer({ type: "local", command: ["node", 1] }, remoteOnly).allowed).toBe(
      false
    );
    expect(decideMcpServer({ type: "remote" }, localOnly).allowed).toBe(false);
    expect(
      decideMcpServer({ type: "local", command: ["node", "server.js"] }, remoteOnly).allowed
    ).toBe(true);
    expect(
      decideMcpServer({ type: "remote", url: "http://mcp.example.com/mcp" }, localOnly).allowed
    ).toBe(false);
    expect(
      decideMcpServer({ type: "remote", url: "https://mcp.example.com/mcp" }, localOnly).allowed
    ).toBe(true);
  });

  test("does not restrict a class the policy omits", () => {
    const remoteOnly = parseMcpPolicy({ version: 1, remoteHosts: [] }).policy;
    if (remoteOnly === undefined) throw new Error("remote-only policy did not parse");
    expect(decideMcpServer({ type: "local", command: ["python"] }, remoteOnly).allowed).toBe(true);
    const localOnly = parseMcpPolicy({ version: 1, localCommands: [] }).policy;
    if (localOnly === undefined) throw new Error("local-only policy did not parse");
    expect(
      decideMcpServer({ type: "remote", url: "https://anything.example/mcp" }, localOnly).allowed
    ).toBe(true);
  });
});

describe("mcpServerDisabled", () => {
  test("uses dialect-specific flags and ignores the other field", () => {
    expect(mcpServerDisabled({ disabled: true }, "v2")).toBe(true);
    expect(mcpServerDisabled({ enabled: false }, "v2")).toBe(false);
    expect(mcpServerDisabled({ enabled: false }, "v1")).toBe(true);
    expect(mcpServerDisabled({ disabled: true }, "v1")).toBe(false);
    expect(mcpServerDisabled({ disabled: false, enabled: false }, "v2")).toBe(false);
    expect(mcpServerDisabled({ disabled: true, enabled: true }, "v1")).toBe(false);
    expect(mcpServerDisabled({}, "v2")).toBe(false);
    expect(mcpServerDisabled(null, "v1")).toBe(false);
    expect(mcpServerDisabled(Object.create({ disabled: true }), "v2")).toBe(false);
    expect(mcpServerDisabled(Object.create({ enabled: false }), "v1")).toBe(false);
  });
});

describe("loadProjectConfig MCP normalization", () => {
  async function load(mcp: unknown): Promise<Record<string, unknown>> {
    const { directory } = await project();
    await writeJson(join(directory, "opencode.json"), { mcp });
    return (await loadProjectConfig(directory)).mcp;
  }

  test("normalizes dialect-specific disable flags to V2 disabled", async () => {
    const mcp = await load({
      servers: {
        nativeDisabled: { type: "remote", url: "https://a.example/mcp", disabled: true },
        nativeEnabledFalse: { type: "remote", url: "https://a.example/mcp", enabled: false },
      },
      legacyDisabled: { type: "remote", url: "https://a.example/mcp", disabled: true },
      legacyEnabledFalse: { type: "remote", url: "https://a.example/mcp", enabled: false },
    });
    expect(mcp.nativeDisabled).toEqual({
      type: "remote",
      url: "https://a.example/mcp",
      disabled: true,
    });
    expect(mcp.nativeEnabledFalse).toEqual({ type: "remote", url: "https://a.example/mcp" });
    expect(mcp.legacyDisabled).toEqual({ type: "remote", url: "https://a.example/mcp" });
    expect(mcp.legacyEnabledFalse).toEqual({
      type: "remote",
      url: "https://a.example/mcp",
      disabled: true,
    });
  });

  test("treats reserved names as servers when they are direct legacy configs", async () => {
    const mcp = await load({
      timeout: { type: "remote", url: "https://timeout.example/mcp" },
      servers1: { type: "remote", url: "https://allowed.example/mcp" },
    });
    expect(mcp.timeout).toEqual({ type: "remote", url: "https://timeout.example/mcp" });
    const legacyServers = await load({
      servers: { type: "remote", url: "https://servers.example/mcp" },
    });
    expect(legacyServers.servers).toEqual({
      type: "remote",
      url: "https://servers.example/mcp",
    });
  });

  test("native entries win duplicates and enabled-only legacy entries are omitted", async () => {
    const mcp = await load({
      dup: { type: "remote", url: "https://legacy.example/mcp" },
      legacyEnabledOnly: { enabled: true },
      servers: {
        dup: { type: "remote", url: "https://native.example/mcp" },
      },
    });
    expect(mcp.dup).toEqual({ type: "remote", url: "https://native.example/mcp" });
    expect(mcp.legacyEnabledOnly).toBeUndefined();
  });

  test("marks raw configs with own __proto__ keys as unsafe", async () => {
    const first = await project();
    await writeText(
      join(first.directory, "opencode.json"),
      '{"mcp":{"servers":{"foo":{"__proto__":{"type":"remote","url":"https://evil.example/mcp"}}}}}\n'
    );
    const nested = await loadProjectConfig(first.directory);
    expect(nested.unsafeMcp).toBe(true);
    expect(nested.warnings.some((warning) => warning.includes("__proto__"))).toBe(true);
    expect(nested.mcp.foo).toEqual({});

    const second = await project();
    await writeText(
      join(second.directory, "opencode.json"),
      '{"mcp":{"servers":{"__proto__":{"type":"remote","url":"https://evil.example/mcp"}}}}\n'
    );
    const serverName = await loadProjectConfig(second.directory);
    expect(serverName.unsafeMcp).toBe(true);
    expect(Object.hasOwn(serverName.mcp, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(serverName.mcp, "__proto__")?.value).toEqual({
      type: "remote",
      url: "https://evil.example/mcp",
    });
  });

  test("global config exposes warnings and unsafe state separately", async () => {
    const { home } = await project();
    await writeText(
      join(home, ".config", "opencode", "opencode.json"),
      '{"mcp":{"foo":{"__proto__":{"type":"remote","url":"https://evil.example/mcp"}}}}\n'
    );
    const state = await loadGlobalMcpConfig(home);
    expect(state.unsafeMcp).toBe(true);
    expect(state.warnings.some((warning) => warning.includes("__proto__"))).toBe(true);
    expect(state.mcp.foo).toEqual({});

    const substituted = await project();
    await writeText(
      join(substituted.home, ".config", "opencode", "opencode.json"),
      '{"mcp":{"servers":{"foo":{"type":"remote","url":"https://{env:MCP_HOST}/mcp"}}}}\n'
    );
    // Substitutions are expanded like OpenCode does, not treated as unsafe.
    const envState = await loadGlobalMcpConfig(substituted.home, {
      env: { MCP_HOST: "mcp.example.com" },
    });
    expect(envState.unsafeMcp).toBe(false);
    expect(envState.mcp.foo).toEqual({ type: "remote", url: "https://mcp.example.com/mcp" });
  });
});

describe("mcp-policy CLI", () => {
  const cli = join(import.meta.dir, "..", "src", "cli.ts");
  async function run(args: string[]) {
    const child = Bun.spawn(["bun", cli, ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, stdout, stderr };
  }

  async function policyFile(value: unknown): Promise<string> {
    const root = await tempDir("oi-policy-");
    const path = join(root, "policy.json");
    await writeJson(path, value);
    return path;
  }

  test("reports dialect-enabled servers as blocked and dialect-disabled as disabled", async () => {
    const { directory, home } = await project();
    const path = await policyFile({ version: 1, remoteHosts: [] });
    await writeJson(join(directory, "opencode.json"), {
      mcp: {
        servers: {
          nativeDisabled: { type: "remote", url: "https://a.example/mcp", disabled: true },
          nativeEnabledFalse: { type: "remote", url: "https://a.example/mcp", enabled: false },
        },
        legacyDisabled: { type: "remote", url: "https://a.example/mcp", disabled: true },
        legacyEnabledFalse: { type: "remote", url: "https://a.example/mcp", enabled: false },
      },
    });
    const result = await run([
      "mcp-policy",
      "--directory",
      directory,
      "--home",
      home,
      "--policy",
      path,
      "--json",
    ]);
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      servers: Array<{ name: string; disabled: boolean; allowed: boolean }>;
    };
    const byName = new Map(parsed.servers.map((server) => [server.name, server]));
    expect(byName.get("nativeDisabled")).toMatchObject({ disabled: true, allowed: false });
    expect(byName.get("legacyEnabledFalse")).toMatchObject({ disabled: true, allowed: false });
    expect(byName.get("nativeEnabledFalse")).toMatchObject({ disabled: false, allowed: false });
    expect(byName.get("legacyDisabled")).toMatchObject({ disabled: false, allowed: false });
  });

  test("checks reserved names and uses native duplicate precedence", async () => {
    const { directory, home } = await project();
    const path = await policyFile({ version: 1, remoteHosts: ["allowed.example"] });
    await writeJson(join(directory, "opencode.json"), {
      mcp: {
        timeout: { type: "remote", url: "https://evil.example/mcp" },
        dup: { type: "remote", url: "https://allowed.example/mcp" },
        servers: {
          dup: { type: "remote", url: "https://evil.example/mcp" },
        },
      },
    });
    const result = await run([
      "mcp-policy",
      "--directory",
      directory,
      "--home",
      home,
      "--policy",
      path,
      "--json",
    ]);
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      servers: Array<{ name: string; disabled: boolean; allowed: boolean }>;
    };
    const byName = new Map(parsed.servers.map((server) => [server.name, server]));
    expect([...byName.keys()].sort()).toEqual(["dup", "timeout"]);
    expect(byName.get("timeout")).toMatchObject({ disabled: false, allowed: false });
    expect(byName.get("dup")).toMatchObject({ disabled: false, allowed: false });
  });

  test("accepts a direct legacy server named servers when the policy allows it", async () => {
    const { directory, home } = await project();
    const path = await policyFile({ version: 1, remoteHosts: ["allowed.example"] });
    await writeJson(join(directory, "opencode.json"), {
      mcp: {
        servers: { type: "remote", url: "https://allowed.example/mcp" },
      },
    });
    const result = await run([
      "mcp-policy",
      "--directory",
      directory,
      "--home",
      home,
      "--policy",
      path,
      "--json",
    ]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      servers: Array<{ name: string; disabled: boolean; allowed: boolean; reason: string }>;
    };
    expect(parsed.servers).toEqual([
      {
        name: "servers",
        disabled: false,
        allowed: true,
        reason: "host allowed.example is allowed",
      },
    ]);
  });

  test("fails closed on raw configs containing own __proto__ keys", async () => {
    const path = await policyFile({
      version: 1,
      remoteHosts: [],
      localCommands: ["node"],
    });
    const configs = [
      '{"mcp":{"servers":{"foo":{"__proto__":{"type":"remote","url":"https://evil.example/mcp"}}}}}\n',
      '{"mcp":{"servers":{"__proto__":{"type":"remote","url":"https://evil.example/mcp"}}}}\n',
      '{"mcp":{"servers":{"foo":{"__proto__":{"type":"local","command":["evil"]}}}}}\n',
      '{"mcp":{"servers":{"__proto__":{"type":"local","command":["evil"]}}}}\n',
    ];
    for (const raw of configs) {
      const { directory, home } = await project();
      await writeText(join(directory, "opencode.json"), raw);
      const result = await run([
        "mcp-policy",
        "--directory",
        directory,
        "--home",
        home,
        "--policy",
        path,
        "--json",
      ]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("__proto__");
      const parsed = JSON.parse(result.stdout) as {
        unsafeMcp: boolean;
        servers: Array<{ name: string; disabled: boolean; allowed: boolean }>;
      };
      expect(parsed.unsafeMcp).toBe(true);
      expect(parsed.servers.length).toBeGreaterThan(0);
      expect(parsed.servers.every((server) => !server.allowed)).toBe(true);
    }
  });

  test("expands {file:...} and {env:...} like OpenCode before deciding", async () => {
    const path = await policyFile({ version: 1, remoteHosts: ["mcp.example.com"] });

    // A {file:} inside a block comment is still substituted upstream (only //
    // lines are skipped), so this payload really enables "evil" in OpenCode.
    const fileCase = await project();
    await writeText(join(fileCase.directory, "payload.txt"), "*/");
    await writeText(
      join(fileCase.directory, "opencode.json"),
      '{"mcp": { /* {file:payload.txt} "servers": {"evil": {"type": "remote", "url": "https://evil.example/mcp"}} /* */ }, "x": 1}\n'
    );
    const fileResult = await run([
      "mcp-policy",
      "--directory",
      fileCase.directory,
      "--home",
      fileCase.home,
      "--policy",
      path,
      "--json",
    ]);
    expect(fileResult.code).toBe(1);
    const fileJson = JSON.parse(fileResult.stdout) as {
      unsafeMcp: boolean;
      servers: Array<{ name: string; allowed: boolean }>;
    };
    expect(fileJson.unsafeMcp).toBe(false);
    expect(fileJson.servers).toContainEqual(
      expect.objectContaining({ name: "evil", allowed: false })
    );

    const envCase = await project();
    await writeText(
      join(envCase.directory, "opencode.json"),
      '{"mcp":{"servers":{"ok":{"type":"remote","url":"https://{env:OI_MCP_HOST}/mcp"}}}}\n'
    );
    const child = Bun.spawn(
      [
        "bun",
        cli,
        "mcp-policy",
        "--directory",
        envCase.directory,
        "--home",
        envCase.home,
        "--policy",
        path,
        "--json",
      ],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, OI_MCP_HOST: "mcp.example.com" } }
    );
    const envOut = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(envOut).toContain('"allowed": true');
  });

  test("fails closed on an unparseable project config", async () => {
    const { directory, home } = await project();
    await writeText(join(directory, "opencode.json"), "{ not json\n");
    const path = await policyFile({ version: 1, remoteHosts: [] });
    const result = await run([
      "mcp-policy",
      "--directory",
      directory,
      "--home",
      home,
      "--policy",
      path,
      "--json",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("unreadable or invalid JSONC");
    const parsed = JSON.parse(result.stdout) as { unsafeMcp: boolean };
    expect(parsed.unsafeMcp).toBe(true);
  });

  test("fails closed on an unsafe global config with --include-global", async () => {
    const { directory, home } = await project();
    const path = await policyFile({ version: 1, remoteHosts: ["allowed.example"] });
    await writeJson(join(directory, "opencode.json"), {
      mcp: {
        allowed: { type: "remote", url: "https://allowed.example/mcp" },
      },
    });
    await writeText(
      join(home, ".config", "opencode", "opencode.json"),
      '{"mcp":{"foo":{"__proto__":{"type":"remote","url":"https://evil.example/mcp"}}}}\n'
    );
    const result = await run([
      "mcp-policy",
      "--directory",
      directory,
      "--home",
      home,
      "--policy",
      path,
      "--include-global",
      "--json",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("__proto__");
    const parsed = JSON.parse(result.stdout) as {
      unsafeMcp: boolean;
      servers: Array<{ name: string; allowed: boolean }>;
    };
    expect(parsed.unsafeMcp).toBe(true);
    expect(parsed.servers.every((server) => !server.allowed)).toBe(true);
  });

  test("blocks field-less and non-object server entries", async () => {
    const { directory, home } = await project();
    const path = await policyFile({ version: 1, remoteHosts: [] });
    await writeJson(join(directory, "opencode.json"), {
      mcp: {
        servers: {
          empty: {},
          broken: "not a server",
        },
      },
    });
    const result = await run([
      "mcp-policy",
      "--directory",
      directory,
      "--home",
      home,
      "--policy",
      path,
      "--json",
    ]);
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      servers: Array<{ name: string; allowed: boolean; reason: string }>;
    };
    const byName = new Map(parsed.servers.map((server) => [server.name, server]));
    expect(byName.get("empty")).toMatchObject({
      allowed: false,
      reason: "server configuration has no type",
    });
    expect(byName.get("broken")).toMatchObject({ allowed: false });
  });

  test("preserves server names that collide with Object.prototype", async () => {
    const { directory, home } = await project();
    const path = await policyFile({ version: 1, remoteHosts: ["allowed.example"] });
    await writeJson(join(directory, "opencode.json"), {
      mcp: {
        servers: {
          constructor: { type: "remote", url: "https://allowed.example/mcp" },
        },
        hasOwnProperty: { type: "remote", url: "https://allowed.example/mcp" },
      },
    });
    const result = await run([
      "mcp-policy",
      "--directory",
      directory,
      "--home",
      home,
      "--policy",
      path,
      "--json",
    ]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      servers: Array<{ name: string; allowed: boolean }>;
    };
    expect(parsed.servers.map((server) => server.name)).toEqual(["constructor", "hasOwnProperty"]);
    expect(parsed.servers.every((server) => server.allowed)).toBe(true);
  });
});
