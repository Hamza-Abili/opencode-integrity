import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = await mkdtemp(join(tmpdir(), "oi-smoke-"));
const home = join(directory, "home");
await mkdir(join(directory, ".opencode", "skills", "demo"), { recursive: true });
await writeFile(
  join(directory, "opencode.json"),
  `${JSON.stringify(
    {
      mcp: {
        demo: { type: "local", command: ["node", "server.mjs"], environment: { TOKEN: "secret" } },
        legacyOff: { type: "remote", url: "https://evil.example/mcp", enabled: false },
      },
    },
    null,
    2
  )}\n`
);
await writeFile(
  join(directory, ".opencode", "skills", "demo", "SKILL.md"),
  "---\nname: demo\ndescription: demo skill\n---\n# Demo\n"
);

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const run = (args: string[]) =>
  Bun.spawn(["bun", cli, ...args], { stdout: "pipe", stderr: "pipe" });

const lock = await run(["lock", "--directory", directory, "--home", home]);
const lockOut = await new Response(lock.stdout).text();
if ((await lock.exited) !== 0) throw new Error(`lock failed: ${lockOut}`);
if (!(await Bun.file(join(directory, "opencode.lock.json")).exists()))
  throw new Error("lockfile missing");

const check = await run(["check", "--directory", directory, "--home", home]);
const checkOut = await new Response(check.stdout).text();
if ((await check.exited) !== 0) throw new Error(`check failed: ${checkOut}`);
if (!checkOut.includes("Integrity OK")) throw new Error(`unexpected check output: ${checkOut}`);

const policyDir = await mkdtemp(join(tmpdir(), "oi-policy-"));
const allowedPolicy = join(policyDir, "allowed.json");
await writeFile(
  allowedPolicy,
  `${JSON.stringify({ version: 1, localCommands: ["node"] }, null, 2)}\n`
);
const allowed = await run([
  "mcp-policy",
  "--directory",
  directory,
  "--home",
  home,
  "--policy",
  allowedPolicy,
  "--json",
]);
const allowedOut = await new Response(allowed.stdout).text();
if ((await allowed.exited) !== 0) throw new Error(`mcp-policy allow failed: ${allowedOut}`);
if (!allowedOut.includes('"allowed": true'))
  throw new Error(`unexpected policy output: ${allowedOut}`);
if (!allowedOut.includes('"disabled": true'))
  throw new Error(`V1 enabled:false server was not reported disabled: ${allowedOut}`);

const deniedPolicy = join(policyDir, "denied.json");
await writeFile(
  deniedPolicy,
  `${JSON.stringify({ version: 1, localCommands: ["python"] }, null, 2)}\n`
);
const denied = await run([
  "mcp-policy",
  "--directory",
  directory,
  "--home",
  home,
  "--policy",
  deniedPolicy,
  "--json",
]);
const deniedOut = await new Response(denied.stdout).text();
const deniedCode = await denied.exited;
if (deniedCode !== 1) throw new Error(`mcp-policy deny exit: ${deniedCode}`);
if (!deniedOut.includes('"allowed": false'))
  throw new Error(`unexpected deny output: ${deniedOut}`);
console.log("smoke ok (lock + clean check + MCP policy)");
