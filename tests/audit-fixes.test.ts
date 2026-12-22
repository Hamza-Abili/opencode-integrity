import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  mcpConfigAsset,
  mcpToolsForServer,
  opencodeCacheDir,
  pluginAsset,
  serverForTool,
} from "../src/assets.ts";
import { collectStaticAssets } from "../src/audit.ts";
import { loadProjectConfig } from "../src/config.ts";
import { createLockfile, diffAssets, loadLockfile, writeLockfile } from "../src/lockfile.ts";
import { parseOptions } from "../src/options.ts";
import { collectRuntime, lockRuntime } from "../src/runtime.ts";
import type { Assets } from "../src/types.ts";
import {
  compareStrings,
  hashDirectory,
  nullRecord,
  promptSafe,
  substituteConfigText,
} from "../src/util.ts";
import { project, tempDir, writeJson, writeText } from "./helpers.ts";

function assets(partial: Partial<Assets>): Assets {
  return {
    plugins: partial.plugins ?? nullRecord(),
    mcp: partial.mcp ?? nullRecord(),
    skills: partial.skills ?? nullRecord(),
  };
}

describe("P2-14: MCP tool attribution", () => {
  test("the longest server prefix wins and own tools are never attributed", () => {
    const servers = ["github", "github_enterprise", "integrity"];
    expect(serverForTool("github_enterprise_search", servers)).toBe("github_enterprise");
    expect(serverForTool("github_search", servers)).toBe("github");
    expect(serverForTool("integrity_status", servers)).toBeUndefined();
    expect(serverForTool("x_search", servers, "github")).toBe("github");
  });

  test("a namespaced tool belongs only to its namespace", () => {
    const tools = [
      {
        id: "github_enterprise_search",
        name: "search",
        options: { namespace: "github_enterprise" },
      },
      { id: "github_list", name: "list", options: { namespace: "github" } },
    ];
    const servers = ["github", "github_enterprise"];
    expect(Object.keys(mcpToolsForServer(tools, "github", servers))).toEqual(["github_list"]);
    expect(Object.keys(mcpToolsForServer(tools, "github_enterprise", servers))).toEqual([
      "github_enterprise_search",
    ]);
  });
});

describe("P2-15: prototype-named assets", () => {
  test("a new server named constructor is added/high, not changed", async () => {
    const current = assets({
      mcp: Object.assign(nullRecord<Assets["mcp"][string]>(), {
        constructor: { transport: "local" as const, configHash: "sha256:x" },
      }),
    });
    const drift = diffAssets(assets({}), current);
    expect(drift).toEqual([
      expect.objectContaining({ id: "constructor", change: "added", severity: "high" }),
    ]);
  });

  test("lockfile maps keep __proto__ as an own key", async () => {
    const directory = await tempDir();
    const path = join(directory, "lock.json");
    await writeText(
      path,
      '{"schemaVersion":1,"generatedBy":"x","assets":{"plugins":{},"mcp":{},"skills":{"__proto__":{"path":"a","contentHash":"h","bytes":1}}}}'
    );
    const loaded = await loadLockfile(path);
    expect(loaded.status).toBe("ok");
    expect(Object.keys(loaded.lockfile?.assets.skills ?? {})).toEqual(["__proto__"]);
  });
});

describe("P0-2: lockfile status", () => {
  test("missing, invalid and ok are distinguished", async () => {
    const directory = await tempDir();
    expect((await loadLockfile(join(directory, "none.json"))).status).toBe("missing");
    await writeText(join(directory, "bad.json"), "{");
    expect((await loadLockfile(join(directory, "bad.json"))).status).toBe("invalid");
    await writeText(join(directory, "schema.json"), '{"schemaVersion":99,"assets":{}}');
    expect((await loadLockfile(join(directory, "schema.json"))).status).toBe("invalid");
    const digest = await writeLockfile(join(directory, "ok.json"), createLockfile(assets({})));
    const ok = await loadLockfile(join(directory, "ok.json"));
    expect(ok.status).toBe("ok");
    expect(ok.digest).toBe(digest);
  });
});

describe("P2-13: locale-independent ordering", () => {
  test("compareStrings is code-unit order", () => {
    expect(["b", "B", "a", "_", "é"].sort(compareStrings)).toEqual(["B", "_", "a", "b", "é"]);
  });

  test("directory hashes do not depend on readdir order or locale", async () => {
    const a = await tempDir();
    const b = await tempDir();
    for (const name of ["README.md", "index.ts", "Zeta", "alpha"])
      await writeText(join(a, name), name);
    for (const name of ["alpha", "Zeta", "index.ts", "README.md"])
      await writeText(join(b, name), name);
    expect((await hashDirectory(a)).hash).toBe((await hashDirectory(b)).hash);
  });
});

describe("P1-6/P1-7: config substitutions", () => {
  test("mirrors OpenCode: env first, file relative and JSON-escaped, // lines skipped", async () => {
    const directory = await tempDir();
    await writeText(join(directory, "prompt.md"), 'line "one"\n');
    const text = [
      "{",
      "  // {file:./missing.md}",
      '  "a": "{file:./prompt.md}",',
      '  "b": "https://{env:OI_HOST}/mcp"',
      "}",
    ].join("\n");
    const out = await substituteConfigText(text, join(directory, "opencode.json"), {
      env: { OI_HOST: "mcp.example.com" },
    });
    expect(out).toContain("// {file:./missing.md}");
    expect(JSON.parse(out.replace(/\/\/.*\n/, ""))).toEqual({
      a: 'line "one"',
      b: "https://mcp.example.com/mcp",
    });
  });

  test("the CLI hash of an {env:} server equals the hash of OpenCode's expanded config", async () => {
    const { directory, home } = await project();
    process.env.OI_AUDIT_HOST = "mcp.example.com";
    await writeJson(join(directory, "opencode.json"), {
      mcp: { servers: { demo: { type: "remote", url: "https://{env:OI_AUDIT_HOST}/mcp" } } },
    });
    const staticAssets = await collectStaticAssets(directory, home);
    const expanded = mcpConfigAsset("demo", { type: "remote", url: "https://mcp.example.com/mcp" });
    expect(staticAssets.assets.mcp.demo?.configHash).toBe(expanded?.configHash ?? "missing");
    delete process.env.OI_AUDIT_HOST;
  });

  test("an unrelated {file:} no longer marks the config unsafe", async () => {
    const { directory } = await project();
    await writeJson(join(directory, "opencode.json"), {
      agent: { review: { prompt: "{file:./prompts/review.md}" } },
      mcp: { servers: { demo: { type: "local", command: ["node", "s.mjs"] } } },
    });
    const config = await loadProjectConfig(directory);
    expect(config.unsafeMcp).toBe(false);
    expect(Object.keys(config.mcp)).toEqual(["demo"]);
  });
});

describe("P1-10: package plugins from the OpenCode cache", () => {
  test("resolves <cache>/npm/<name>@<spec>/<n>/node_modules/<name> and hashes the closure lock", async () => {
    const { directory, home } = await project();
    const cache = opencodeCacheDir({ XDG_CACHE_HOME: join(home, "cache") }, home);
    const install = (n: string) => join(cache, "npm", "@scope/pkg@latest", n);
    for (const n of ["1", "20", "3"]) {
      await writeJson(join(install(n), "node_modules", "@scope", "pkg", "package.json"), {
        name: "@scope/pkg",
        version: `0.0.${n}`,
      });
      await writeText(join(install(n), "package-lock.json"), `lock ${n}`);
    }
    await writeText(join(cache, "npm", "@scope/pkg@latest", "20.rejected"), "");
    const result = await pluginAsset(
      "@scope/pkg",
      { target: "@scope/pkg" },
      directory,
      home,
      false,
      cache
    );
    expect(result.asset?.version).toBe("0.0.3");
    expect(result.asset?.dependencyLockHash).toBeDefined();

    const before = assets({ plugins: { "@scope/pkg": result.asset as never } });
    await writeText(join(install("3"), "package-lock.json"), "lock changed");
    const after = await pluginAsset(
      "@scope/pkg",
      { target: "@scope/pkg" },
      directory,
      home,
      false,
      cache
    );
    const drift = diffAssets(before, assets({ plugins: { "@scope/pkg": after.asset as never } }));
    expect(drift.some((entry) => entry.field === "dependencies")).toBe(true);
  });
});

describe("P2-11: unobserved MCP tools", () => {
  test("relocking while a server reports no tools keeps the reviewed tool hashes", async () => {
    const { directory, home } = await project();
    await writeJson(join(directory, "opencode.json"), {
      mcp: { servers: { demo: { type: "local", command: ["node", "s.mjs"] } } },
    });
    let tools: unknown[] = [{ id: "demo_search", name: "search", description: "d", input: {} }];
    const ctx = {
      mcp: { list: async () => ({ data: [{ name: "demo" }] }) },
      tool: { list: async () => tools },
      skill: { list: async () => ({ data: [] }) },
      plugin: { list: async () => ({ data: [] }) },
    };
    const options = parseOptions({}, directory, home);
    await lockRuntime(ctx, options, directory, home);
    tools = [];
    const second = await lockRuntime(ctx, options, directory, home);
    expect(Object.keys(second.lockfile.assets.mcp.demo?.tools ?? {})).toEqual(["demo_search"]);
  });

  test("runtime MCP inventory uses OpenCode's resolved configs and reports unscoped servers", async () => {
    const { directory, home } = await project();
    await writeJson(join(directory, "opencode.json"), {
      mcp: { servers: { demo: { type: "local", command: ["node", "s.mjs"] } } },
    });
    const ctx = { tool: { list: async () => [] }, mcp: { list: async () => ({ data: [] }) } };
    const snapshot = await collectRuntime(ctx, directory, home, undefined, {
      mcpConfigs: [
        ["demo", { type: "local", command: ["node", "s.mjs"] }],
        ["global", { type: "remote", url: "https://g.example/mcp" }],
      ],
    });
    expect(Object.keys(snapshot.assets.mcp)).toEqual(["demo"]);
    expect(snapshot.unscoped.mcp).toEqual(["global"]);
  });
});

describe("P3: prompt-safe report text", () => {
  test("strips control and bidi characters and caps length", () => {
    expect(promptSafe("a\u202eb\nc\u0000d")).toBe("a b c d");
    expect(promptSafe("x".repeat(500), 10)).toHaveLength(10);
  });
});
