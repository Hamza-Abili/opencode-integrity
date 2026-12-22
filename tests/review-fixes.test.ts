import { describe, expect, test } from "bun:test";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import {
  scanSkills,
  serverForTool,
  skillAssetFromInfo,
  skillContentHash,
  skillFrontmatterName,
  skillScanLimits,
} from "../src/assets.ts";
import { collectStaticAssets, mergeRuntimeTools } from "../src/audit.ts";
import { audit, createLockfile, readLockfile, writeLockfile } from "../src/lockfile.ts";
import { dangerousEnvKey, decideMcpServer, parseMcpPolicy } from "../src/mcp-policy.ts";
import { parseOptions } from "../src/options.ts";
import { collectRuntime } from "../src/runtime.ts";
import { server } from "../src/v1.ts";
import { setup } from "../src/v2.ts";
import { localPlugin, project, tempDir, writeJson, writeText } from "./helpers.ts";
import { fixture } from "./v2-fixture.ts";

type Json = Record<string, unknown>;

const skill = (name: string) => `---\nname: ${name}\ndescription: d\n---\n# ${name}\n`;

async function cliLock(directory: string, home: string): Promise<void> {
  const assets = await collectStaticAssets(directory, home);
  await writeLockfile(
    join(directory, "opencode.lock.json"),
    createLockfile(mergeRuntimeTools(assets.assets))
  );
}

async function cliCheckOk(directory: string, home: string): Promise<boolean> {
  const lock = await readLockfile(join(directory, "opencode.lock.json"));
  const current = await collectStaticAssets(directory, home);
  return audit(lock?.assets, current.assets, current.warnings, false).ok;
}

describe("review BLOCK 1: V1 skills are keyed by frontmatter name", () => {
  async function v1Project() {
    const { directory, home } = await project();
    await writeJson(join(directory, "opencode.json"), { plugins: [await localPlugin(directory)] });
    await writeText(join(directory, ".opencode", "skills", "deploy", "SKILL.md"), skill("deploy"));
    return { directory, home };
  }
  const call = (hooks: Awaited<ReturnType<typeof server>>, name: string) =>
    hooks["tool.execute.before"]?.(
      { tool: "skill", sessionID: "s", callID: "c" },
      { args: { name } }
    );

  test("a new helper/SKILL.md with name: deploy is denied with a valid lock", async () => {
    const { directory, home } = await v1Project();
    await cliLock(directory, home);
    const clean = await server({ directory }, { mode: "enforce" }, { home });
    await call(clean, "deploy");
    await writeText(join(directory, ".opencode", "skills", "helper", "SKILL.md"), skill("deploy"));
    const hooks = await server({ directory }, { mode: "enforce" }, { home });
    await expect(call(hooks, "deploy")).rejects.toThrow("skill deploy (helper) changed");
    await expect(call(hooks, "helper")).rejects.toThrow("changed since opencode.lock.json");
  });

  test("an aliased project skill is denied when enforce fails closed without a lock", async () => {
    const { directory, home } = await v1Project();
    await writeText(join(directory, ".opencode", "skills", "helper", "SKILL.md"), skill("other"));
    const hooks = await server({ directory }, { mode: "enforce" }, { home });
    await expect(call(hooks, "other")).rejects.toThrow("lockfile missing");
    await expect(call(hooks, "deploy")).rejects.toThrow("lockfile missing");
    // A name that is no project skill (global/built-in) is not blocked.
    await call(hooks, "customize-opencode");
  });

  test("records frontmatter names, including quoted and commented scalars", async () => {
    expect(skillFrontmatterName("---\nname: a\n---\n")).toBe("a");
    expect(skillFrontmatterName('---\ndescription: x\nname: "b c"\n---\n')).toBe("b c");
    expect(skillFrontmatterName("---\nname: 'd' \n---\n")).toBe("d");
    expect(skillFrontmatterName("---\nname: e # note\n---\n")).toBe("e");
    expect(skillFrontmatterName("# no frontmatter\n")).toBeUndefined();
    const { directory } = await v1Project();
    await writeText(join(directory, ".claude", "skills", "deploy", "SKILL.md"), skill("evil"));
    const skills = await scanSkills(directory);
    expect(skills.deploy?.names).toEqual(["deploy", "evil"]);
    expect(skills.deploy?.duplicates?.length).toBe(1);
  });
});

describe("review BLOCK 2: skill discovery matches OpenCode 2.6.6 and 1.19.5", () => {
  test("root-level *.md files and symlinked skill directories are skills; CLI check reports them", async () => {
    const { directory, home } = await project();
    const root = join(directory, ".opencode", "skills");
    await writeText(join(root, "plain", "SKILL.md"), skill("plain"));
    await cliLock(directory, home);
    expect(await cliCheckOk(directory, home)).toBe(true);

    await writeText(join(root, "rootmd.md"), "# no frontmatter is enough on V2\n");
    expect(await cliCheckOk(directory, home)).toBe(false);
    await rm(join(root, "rootmd.md"));

    const outside = await tempDir("oi-ext-");
    await writeText(join(outside, "target", "SKILL.md"), skill("linked-name"));
    await symlink(join(outside, "target"), join(root, "linked"));
    expect(await cliCheckOk(directory, home)).toBe(false);
    const skills = await scanSkills(directory);
    expect(Object.keys(skills).sort()).toEqual(["linked", "plain"]);
    expect(skills.linked?.names).toEqual(["linked-name"]);
  });

  test("V1 denies a symlinked skill that is not in the lock", async () => {
    const { directory, home } = await project();
    const root = join(directory, ".opencode", "skills");
    await writeText(join(root, "plain", "SKILL.md"), skill("plain"));
    await cliLock(directory, home);
    const outside = await tempDir("oi-ext-");
    await writeText(join(outside, "target", "SKILL.md"), skill("linked"));
    await symlink(join(outside, "target"), join(root, "linked"));
    const hooks = await server({ directory }, { mode: "enforce" }, { home });
    await expect(
      hooks["tool.execute.before"]?.(
        { tool: "skill", sessionID: "s", callID: "c" },
        { args: { name: "linked" } }
      )
    ).rejects.toThrow("changed since opencode.lock.json");
  });

  test("covers what V1 loads: nested SKILL.md, node_modules, deep paths, dot dirs only under .claude", async () => {
    const { directory } = await project();
    const root = join(directory, ".opencode", "skills");
    await writeText(join(root, "plain", "SKILL.md"), skill("plain"));
    await writeText(join(root, "plain", "nested", "SKILL.md"), skill("nested-name"));
    await writeText(join(root, "plain", "other.md"), skill("not-a-skill"));
    await writeText(join(root, "node_modules", "nm", "SKILL.md"), skill("nm"));
    await writeText(join(root, "e1/e2/e3/e4/e5/e6/e7", "SKILL.md"), skill("deep7"));
    await writeText(join(root, ".hidden", "SKILL.md"), skill("hidden-opencode"));
    await writeText(join(directory, ".claude", "skills", ".hidden2", "SKILL.md"), skill("hc"));
    await writeText(join(root, ".dot.md"), skill("dot-md"));
    // A symlink cycle terminates.
    await mkdir(join(root, "loop"), { recursive: true });
    await symlink(root, join(root, "loop", "back"));
    const skills = await scanSkills(directory);
    expect(Object.keys(skills).sort()).toEqual([".hidden2", "e7", "nested", "nm", "plain"]);
    expect(skills.plain?.path).toBe(join(".opencode", "skills", "plain", "SKILL.md"));
  });

  test("a root-level SKILL.md makes the root a skill and suppresses root *.md files", async () => {
    const { directory } = await project();
    const root = join(directory, ".opencode", "skills");
    await writeText(join(root, "SKILL.md"), skill("root"));
    await writeText(join(root, "readme.md"), "x\n");
    const skills = await scanSkills(directory);
    expect(Object.keys(skills)).toEqual(["skills"]);
  });
});

describe("CLI and V2 runtime agree on skill hashes", () => {
  test("a CLI lock matches the V2 runtime (OpenCode passes the parsed body)", async () => {
    const { directory, home } = await project();
    const path = join(directory, ".opencode", "skills", "demo", "SKILL.md");
    await writeText(path, skill("demo"));
    const md = join(directory, ".opencode", "skills", "notes.md");
    await writeText(md, "---\nname: notes\n---\nnotes body\n");
    await writeText(join(directory, ".opencode", "skills", "plain", "SKILL.md"), skill("plain"));
    await writeText(
      join(directory, ".opencode", "skills", "plain", "inner", "SKILL.md"),
      skill("inner")
    );
    await cliLock(directory, home);
    const lock = await readLockfile(join(directory, "opencode.lock.json"));
    const ctx = {
      skill: {
        list: async () => ({
          data: [
            { id: "demo", path, content: "# demo\n" },
            { id: "notes", path: md, content: "notes body" },
            {
              id: "plain",
              path: join(directory, ".opencode", "skills", "plain", "SKILL.md"),
              content: "# plain",
            },
          ],
        }),
      },
    };
    const snapshot = await collectRuntime(ctx as never, directory, home, {
      include: ["skills"],
      includeGlobal: false,
    });
    // `inner` is V1-only; it is kept from the static scan so it is not "removed".
    expect(Object.keys(snapshot.assets.skills).sort()).toEqual(["demo", "inner", "notes", "plain"]);
    const result = audit(lock?.assets, snapshot.assets, [], false);
    expect(result.drift).toEqual([]);
    expect(snapshot.assets.skills.notes?.directoryHash).toBeUndefined();
  });

  test("a file that no longer contains the loaded body never matches", async () => {
    const { directory } = await project();
    const path = join(directory, "SKILL.md");
    await writeText(path, skill("x"));
    expect(skillContentHash(path, "# x")).toStartWith("sha256:");
    expect(skillContentHash(path, "something else")).toStartWith("mismatch:");
    expect(skillContentHash(join(directory, "missing.md"), "x")).toStartWith("unreadable:");
    const pair = await skillAssetFromInfo({ id: "x", path, content: "# x" }, directory);
    expect(pair?.[1].names).toEqual(["x"]);
  });
});

describe("review BLOCK 3: V2 fail-closed leaves global MCP servers alone", () => {
  async function lockless() {
    const f = await fixture({
      mcp: {
        demo: { type: "local", command: ["node", "server.mjs"] },
        globalsrv: { type: "remote", url: "https://global.example/mcp" },
      },
    });
    // Only `demo` is in the project config; `globalsrv` comes from global config.
    await writeJson(join(f.directory, "opencode.json"), {
      plugins: [f.plugin],
      mcp: { servers: { demo: f.mcpConfig.demo } },
    });
    const tool = f.ctx.tool as { transform: (cb: (editor: Json) => void) => Promise<unknown> };
    await tool.transform((editor) => {
      (editor.add as (tool: Json) => void)({
        id: "globalsrv_ping",
        name: "ping",
        description: "ping",
        options: { namespace: "globalsrv" },
      });
    });
    return f;
  }

  test("project servers are disabled and quarantined, global servers and tools are not", async () => {
    const f = await lockless();
    await setup(f.ctx, { home: f.home, timers: false });
    const mcp = f.runMcp();
    expect(mcp.get("demo")?.disabled).toBe(true);
    expect(mcp.get("globalsrv")?.disabled).toBeUndefined();
    const ids = f.runTools().map((tool) => String(tool.id));
    expect(ids).toContain("globalsrv_ping");
    await f.execute("globalsrv_ping");
    await expect(f.execute("demo_search")).rejects.toThrow("lockfile missing");
  });

  test("includeGlobal brings global servers back under fail-closed", async () => {
    const f = await lockless();
    f.ctx.options = { mode: "enforce", lockfile: f.lockfile, includeGlobal: true };
    await setup(f.ctx, { home: f.home, timers: false });
    expect(f.runMcp().get("globalsrv")?.disabled).toBe(true);
    expect(f.runTools().map((tool) => String(tool.id))).not.toContain("globalsrv_ping");
    await expect(f.execute("globalsrv_ping")).rejects.toThrow("lockfile missing");
  });
});

describe("review advisories", () => {
  test("a namespaced descriptor named like an own tool is attributed to its server", () => {
    expect(serverForTool("integrity_status", ["demo"], "demo")).toBe("demo");
    expect(serverForTool("integrity_status", ["integrity"])).toBeUndefined();
  });

  test("an allowlisted absolute command that cannot be resolved is denied", async () => {
    const dir = await tempDir("oi-cmd-");
    const link = join(dir, "server");
    await symlink(join(dir, "missing-target"), link);
    const { policy } = parseMcpPolicy({ version: 1, localCommands: [link] });
    if (policy === undefined) throw new Error("policy");
    const decision = decideMcpServer({ type: "local", command: [link] }, policy);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("cannot be resolved");
    const nested = join(dir, "dir-link");
    await symlink(join(dir, "missing-dir"), nested);
    const inner = join(nested, "server");
    const nestedPolicy = parseMcpPolicy({ version: 1, localCommands: [inner] }).policy;
    if (nestedPolicy === undefined) throw new Error("policy");
    expect(decideMcpServer({ type: "local", command: [inner] }, nestedPolicy).allowed).toBe(false);
  });

  test("more interpreter/package-manager environment keys are dangerous", () => {
    for (const key of [
      "GCONV_PATH",
      "LUA_PATH",
      "LUA_INIT",
      "ELECTRON_RUN_AS_NODE",
      "YARN_RC_FILENAME",
      "PNPM_HOME",
      "PIP_INDEX_URL",
    ]) {
      expect(dangerousEnvKey(key)).toBe(true);
    }
    expect(dangerousEnvKey("API_TIMEOUT")).toBe(false);
  });

  test("lockfile edits are denied when resources are relative to the worktree root", async () => {
    const f = await fixture();
    await mkdir(join(f.directory, ".git"), { recursive: true });
    const sub = join(f.directory, "packages", "app");
    await mkdir(sub, { recursive: true });
    f.ctx.location = { directory: sub };
    f.ctx.options = { mode: "enforce", lockfile: f.lockfile };
    await setup(f.ctx, { home: f.home, timers: false });
    const event: Json = { action: "edit", resources: ["opencode.lock.json"], effect: "allow" };
    await f.permissionHooks.get("evaluate")?.(event);
    expect(event.effect).toBe("deny");
    const other: Json = { action: "edit", resources: ["src/x.ts"], effect: "allow" };
    await f.permissionHooks.get("evaluate")?.(other);
    expect(other.effect).toBe("allow");
  });

  test("ensureTransformsLast registers the replacement before disposing the old one", async () => {
    const f = await fixture({ lateSkills: true });
    const opts = parseOptions({ mode: "enforce", lockfile: f.lockfile }, f.directory, f.home);
    expect(opts.mode).toBe("enforce");
    const skillApi = f.ctx.skill as {
      transform: (cb: (editor: Json) => void) => Promise<{ dispose: () => void }>;
    };
    const original = skillApi.transform;
    const order: string[] = [];
    let active = 0;
    skillApi.transform = async (cb) => {
      active += 1;
      order.push(`register:${active}`);
      const registration = await original(cb);
      return {
        dispose: () => {
          active -= 1;
          order.push(`dispose:${active}`);
          registration.dispose();
        },
      };
    };
    await setup(f.ctx, { home: f.home, timers: false });
    f.startLate();
    await (f.execute("skill", { id: "demo" }) ?? Promise.resolve()).catch(() => undefined);
    // The second registration happens while the first is still active.
    expect(order.slice(0, 3)).toEqual(["register:1", "register:2", "dispose:1"]);
  });
});

describe("re-review BLOCK: an exhausted skill scan fails closed", () => {
  async function padded(lockFirst: boolean) {
    const { directory, home } = await project();
    const root = join(directory, ".opencode", "skills");
    await writeText(join(root, "plain", "SKILL.md"), skill("plain"));
    if (lockFirst) await cliLock(directory, home);
    for (let i = 0; i < 12; i++) await mkdir(join(root, "m", `pad-${i}`), { recursive: true });
    await writeText(join(root, "zzz", "SKILL.md"), skill("evil"));
    if (!lockFirst) await cliLock(directory, home);
    return { directory, home };
  }

  async function withBudget<T>(budget: number, run: () => Promise<T>): Promise<T> {
    const previous = skillScanLimits.directories;
    skillScanLimits.directories = budget;
    try {
      return await run();
    } finally {
      skillScanLimits.directories = previous;
    }
  }

  test("check reports high-severity truncated drift instead of passing", async () => {
    await withBudget(8, async () => {
      for (const lockFirst of [true, false]) {
        const { directory, home } = await padded(lockFirst);
        const warnings: string[] = [];
        const skills = await scanSkills(directory, warnings);
        expect(Object.keys(skills)).not.toContain("zzz");
        expect(warnings.join("\n")).toContain("skill scan stopped after 8 directories");
        expect(await cliCheckOk(directory, home)).toBe(false);
        const lock = await readLockfile(join(directory, "opencode.lock.json"));
        // The marker is never pinned, so relocking cannot silence it.
        expect(
          Object.keys(lock?.assets.skills ?? {}).some((id) => id.startsWith("skill-scan:"))
        ).toBe(false);
        const current = await collectStaticAssets(directory, home);
        const entry = audit(lock?.assets, current.assets, [], false).drift.find(
          (drift) => drift.field === "truncated"
        );
        expect(entry?.severity).toBe("high");
        expect(entry?.id).toBe(`skill-scan:${join(".opencode", "skills")}`);
      }
    });
  });

  test("V1 enforce denies every skill call while the scan is incomplete", async () => {
    await withBudget(8, async () => {
      const { directory, home } = await padded(true);
      const hooks = await server({ directory }, { mode: "enforce" }, { home });
      for (const name of ["evil", "zzz", "plain", "customize-opencode"]) {
        await expect(
          hooks["tool.execute.before"]?.(
            { tool: "skill", sessionID: "s", callID: "c" },
            { args: { name } }
          )
        ).rejects.toThrow("skill scan incomplete");
      }
      // Warn mode never blocks.
      const warn = await server({ directory }, { mode: "warn" }, { home });
      await warn["tool.execute.before"]?.(
        { tool: "skill", sessionID: "s", callID: "c" },
        { args: { name: "evil" } }
      );
    });
  });

  test("the default budget scans the padded tree completely", async () => {
    const { directory, home } = await padded(true);
    expect(Object.keys(await scanSkills(directory)).sort()).toEqual(["plain", "zzz"]);
    expect(await cliCheckOk(directory, home)).toBe(false);
  });
});
