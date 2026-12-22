# opencode-integrity

[![CI](https://github.com/Hamza-Abili/opencode-integrity/actions/workflows/ci.yml/badge.svg)](https://github.com/Hamza-Abili/opencode-integrity/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40hamzaabili%2Fopencode-integrity)](https://www.npmjs.com/package/@hamzaabili/opencode-integrity)
[![npm downloads](https://img.shields.io/npm/dt/%40hamzaabili%2Fopencode-integrity)](https://www.npmjs.com/package/@hamzaabili/opencode-integrity)
[![GitHub stars](https://img.shields.io/github/stars/Hamza-Abili/opencode-integrity?style=social)](https://github.com/Hamza-Abili/opencode-integrity/stargazers)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**The tool you approved is not the tool you are running.**

`opencode-integrity` locks what OpenCode can load — plugin content, MCP tool
descriptions and schemas, and skill files — and detects when any of them
change. No proxy, no config rewrite, no cloud. Local, zero runtime
dependencies, OpenCode V1 and V2.

```text
audit  → see plugins, MCP tools and skills with capabilities and hashes
lock   → write opencode.lock.json (commit it)
check  → fail CI when anything drifts
runtime→ warn, or quarantine changed MCP tools and skills before the model sees them
```

## Why: tool poisoning, rug pulls and skill drift

An MCP tool description is not inert data: it is instructions the model reads.
A server can serve one toolset today and a different one tomorrow. Skills are
Markdown files that can be edited after review. Plugins are npm/Git code that
runs in the OpenCode server with the agent's privileges. OpenCode policies
(`plugin.use`, `mcp.use`, `skill.use`) only match names; they do not verify
content.

Existing MCP scanners are on-demand CLIs (snyk-agent-scan, formerly
mcp-scan, sends component data to its cloud API), and pinning tools such as
`mcp-pin` are stdio proxies outside OpenCode. This is the OpenCode-native
layer: it sees what OpenCode actually loaded, including remote MCP servers and
Code Mode, and covers plugins and skills too.

## Install (OpenCode V2)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@hamzaabili/opencode-integrity",
      "options": { "mode": "warn" }
    }
  ]
}
```

The V2 runtime requires OpenCode 2.2.1 or newer and is tested on 2.6.7; the V1
adapter requires 1.19.5 or newer.

## Install (OpenCode V1)

```jsonc
{
  "plugin": [
    ["@hamzaabili/opencode-integrity", { "mode": "warn" }]
  ]
}
```

V1 can hash project plugins, MCP configuration and skills, and in `enforce`
mode it blocks changed MCP configuration and skills (and fails closed without a
valid lockfile). The V1 API does not expose
live MCP tool descriptors, so tool-level drift is V2-only.

## Quick start

```sh
# 1. See what is loaded, without a lockfile
npx @hamzaabili/opencode-integrity audit

# 2. Inside OpenCode (mode "warn"), capture the live MCP tool definitions
/integrity lock
#    then switch the plugin to "enforce"

# 3. Commit the lockfile
git add opencode.lock.json

# 4. In CI
npx @hamzaabili/opencode-integrity check --format sarif
```

`/integrity lock` is important: only the running OpenCode instance can see the
tool descriptions and schemas returned by MCP servers (local and remote, with
or without Code Mode). The CLI locks project plugins, MCP configuration and
skills; it preserves runtime tool hashes when the server configuration did not
change.

## What is hashed

| Asset | Fields |
| --- | --- |
| Plugin | package.json and the files under the plugin's package root, including `dist` and hidden files (capped at 5000 files / 50 MiB), version, source, detected capabilities; for V2 cache installs also the install's `package-lock.json` (dependency closure with npm integrity) |
| MCP server | transport, command, URL, cwd, environment/header **names** and redacted values, codemode — after `{env:}`/`{file:}` substitution, like OpenCode |
| MCP tool | name, description, input/output schema, annotations, suspicious-instruction scan |
| Skill | full file bytes (`SKILL.md` or a root-level `*.md`) plus a hash of the whole skill directory, path, size, suspicious-instruction scan; keyed by directory/file name (OpenCode V2's skill id), with the frontmatter `name` recorded as the V1 alias |

Plugin limits: hoisted dependency files outside the plugin root are not
walked (V2 cache installs pin them through `package-lock.json` integrity;
project `node_modules` installs do not); a plugin is hashed after OpenCode
imported it, so a malicious plugin could restore its files after loading
(review plugin diffs, do not rely on the hash alone); a plugin above the cap
reports a permanent "hash incomplete" drift.

## Scope

The project scope is the repository (nearest ancestor with `.git`, else the
session directory). Like OpenCode 2.6, skills are discovered in
`.opencode/skills`, `.opencode/skill`, `.claude/skills` and `.agents/skills`
in every directory from the session directory up to the repository root, and
project config is read from each of those directories (closest wins).
Within a skill root the scan is the union of both engines' rules (checked
against OpenCode 2.6.6 and 1.19.5): directory symlinks are followed (with a
cycle guard), any `*.md` directly in the root is a skill (V2), a directory
with `SKILL.md` is a skill, and the scan keeps descending below it, into
`node_modules`/`venv`, without a depth cap, and into dot directories under
`.claude`/`.agents` (V1). A file only one engine loads is still locked, so the
union can report drift for a file your engine ignores, but it never misses one.
The walk visits at most 20,000 directories per skill root. Past that limit
the scan is incomplete and is reported as high-severity drift
(`skill-scan:<root>`, field `truncated`) that relocking cannot clear: `check`
exits 1, V1 `enforce` denies every skill call, and V2 denies Code Mode (V2's
skill quarantine works on OpenCode's own list and is unaffected). V1 loads
skills from `node_modules` and `venv` even below another skill (verified on
1.19.5), so those trees are walked too; a skill that vendors large
dependency trees costs scan time and can reach the limit.
V1 calls a skill by its frontmatter `name`; the V1 adapter matches a call
against both the id and every recorded `name`, so `helper/SKILL.md` with
`name: deploy` cannot shadow a locked `deploy`. Exotic YAML for `name`
(block scalars, anchors) is not parsed. `skills.paths`/`skills.urls` from
config are not scanned.
OpenCode also loads assets from outside the project: `~/.claude/skills`,
`~/.agents/skills`, `~/.config/opencode/skills`, global/managed config and
config or skills in directories **above** the repository. Those are reported
as "outside the project scope and not verified" and are neither locked nor
removed unless `includeGlobal: true` (which makes the lock machine-specific).

Secret-looking environment values and headers (`TOKEN`, `KEY`, `SECRET`,
`PASSWORD`, `AUTHORIZATION`, `COOKIE`, `CREDENTIAL`) are replaced with
`[redacted]` before hashing, so rotating a token does not create drift. Their
names still change the hash.

## Runtime modes

| Mode | Behavior |
| --- | --- |
| `warn` (default) | Inject a drift report into the session and log it; nothing is blocked. |
| `enforce` | Disable project MCP servers whose configuration is new or changed, **quarantine** MCP tools whose descriptor is new or changed (removed from the tool list before the model sees the description), remove new or changed project skills, deny calls to them, and deny Code Mode `execute` while any of that drift exists. |

In `enforce`:

- **No valid lockfile fails closed.** A missing, unreadable or wrong-schema
  lockfile disables project MCP servers, quarantines their tools, removes
  project skills and denies Code Mode until you lock. Set
  `allowUnlocked: true` to opt out. Create the first lock in `warn` mode
  (servers must be connected for `/integrity lock` to capture tool
  descriptors), then switch to `enforce`.
- **The lock is a startup snapshot.** Deleting or rewriting
  `opencode.lock.json` during a session does not relax enforcement: a change
  that did not come from `/integrity lock` marks the lock as tampered and the
  session fails closed until restart.
- **The lockfile and `mcpPolicy` are protected from file tools.** Through the
  V2 permission hook, `write`/`edit`/`patch` (including deletes) on those paths
  are denied in `enforce` and forced to `ask` in `warn`. Shell commands cannot
  be gated by this hook; the tamper check catches them, and
  [opencode-sandbox](https://github.com/Hamza-Abili/opencode-sandbox) can mount
  the lockfile read-only. You can also point `lockfile` outside the workspace
  from trusted global config.
- `/integrity lock` asks for permission, rewrites the lock from what OpenCode
  loaded (including quarantined descriptors, which it observed before removing
  them) and reloads the tool, skill and MCP registries, so reviewed assets come
  back without a restart. If an MCP server that was disabled at startup does
  not reconnect, restart OpenCode.

`enforce` is fail-closed for **asset drift**, not a sandbox. A plugin that is
already loaded cannot be unloaded by a plugin hook; review plugin changes with
the lock diff and restart OpenCode. A server can still change behavior without
changing its descriptor. Quarantine relies on OpenCode's tool and skill
transforms; on a build whose tool editor has no `remove`, changed tools are
only denied at call time.

## Trusted MCP policy (V2, optional)

The lockfile detects changes; a trusted policy decides what may connect in the
first place. Point `mcpPolicy` at a JSON file **outside the workspace**:

```json
{
  "version": 1,
  "remoteHosts": ["mcp.example.com", "*.example.net"],
  "localCommands": ["node", "/opt/mcp/server"],
  "allowEnv": [],
  "allowHttp": false
}
```

```jsonc
{
  "plugins": [
    {
      "package": "@hamzaabili/opencode-integrity",
      "options": {
        "mode": "enforce",
        "mcpPolicy": "/etc/opencode/opencode-integrity-policy.json"
      }
    }
  ]
}
```

- `remoteHosts` allows exact hostnames or `*.suffix` subdomains. Only the
  hostname is compared; port, path and query are ignored. If the key is
  omitted, remote servers are unrestricted; `[]` denies every remote server.
- An unknown `type` is rejected instead of being treated as local.
- `type` and server fields must be own properties on the configuration object;
  missing types, URLs or commands and non-object entries are rejected instead
  of falling back to an unrestricted local server.
- Disablement is dialect-specific, matching OpenCode: V2 native entries use
  `disabled: true` and ignore `enabled`; legacy direct `mcp.<name>` entries use
  `enabled: false` and ignore `disabled`. Native `mcp.servers` entries win over
  legacy entries with the same name, and `mcp.servers`/`mcp.timeout` are treated
  as containers unless they are server configs themselves.
- An own `__proto__` key anywhere under `mcp` changes prototypes in OpenCode's
  JSONC parser and cannot be interpreted faithfully here, so it fails closed:
  `mcp-policy` blocks all servers and exits `1`, and the V2 runtime policy
  removes all enabled servers in `enforce` mode. At runtime the decision uses
  the configuration exactly as OpenCode resolved it (substitutions applied,
  global/parent config merged). The CLI applies `{env:...}` and `{file:...}`
  substitutions the same way OpenCode does (env first; files relative to the
  config file, trimmed and JSON-escaped; `{file:}` skipped on `//` lines).
  `{env:}` is expanded with the environment the CLI runs in, so a CI `check`
  can hash a different value than a developer's OpenCode; keep values that
  differ per machine out of hashed MCP fields, or lock in the same environment.
  Unreadable or invalid project or global MCP configs fail closed. Server maps are built with own
  data properties so names such as `constructor` are not dropped.
- Hostnames must be bare DNS names (no IPv6 literal) and local command entries
  cannot contain whitespace; such entries fail closed.
- `localCommands`: a bare entry such as `node` matches only a bare command
  (no `/` or `\`) that OpenCode resolves through `PATH`; it never matches
  `./tools/node` or `/tmp/evil/node`. A path entry must be absolute and match
  the command exactly, also after resolving symlinks, and an allowed path that
  resolves inside the workspace is rejected. Relative command paths are always
  rejected, and so is a path entry that cannot be resolved (missing file or
  dangling symlink). If omitted, local servers are unrestricted; `[]` denies
  every local server.
- Environment keys that change what code runs (`PATH`, `LD_*`, `DYLD_*`,
  `NODE_OPTIONS`, `NODE_PATH`, `BUN_*`, `NPM_CONFIG_*`, `UV_*`, `PYTHONPATH`,
  `PYTHONSTARTUP`, `PERL5LIB`, `RUBYOPT`, `BASH_ENV`, `JAVA_TOOL_OPTIONS`,
  `HOME`, `GIT_SSH*`, `GCONV_PATH`, `LUA_PATH`/`LUA_INIT`, `ELECTRON_RUN_AS_NODE`,
  `YARN_*`, `PNPM_*`, `PIP_*`, `CARGO_*`, …) make a local server fail the
  policy unless the key is listed in `allowEnv`. The list is a denylist and
  cannot be exhaustive: tools read many more variables. Treat `allowEnv` and
  any local server environment as code review surface.
- `allowHttp` defaults to `false`, so remote servers must use HTTPS.
- In `enforce` mode a missing, unreadable or invalid policy (or unsafe MCP
  configuration) removes every enabled MCP server before connection. In `warn`
  mode violations are logged and nothing is removed.
- The file must be outside the workspace. A project-owned policy would let the
  project grant itself a new host or command. Configure the plugin (and
  `mcpPolicy`) in global or managed config (`~/.config/opencode/opencode.json`
  or `/etc/opencode/opencode.json`) where you can: a project `opencode.json`
  can change plugin options, and can remove the plugin before it runs.
- The policy applies whenever `mcpPolicy` is set, regardless of `include`;
  `include` only scopes lockfile comparison. On a V2 build without
  `ctx.mcp.transform` the adapter logs that it cannot apply the policy.
- V1 has no MCP transform hook: with `mcpPolicy` set it logs that the policy is
  not enforced there. Use `mcp-policy` in CI for a V1 project.
- This is a transport gate, not a sandbox. It does not inspect server behavior,
  redirects or OAuth flows. An allowed interpreter (`node`, `python`) still
  runs whatever script the project passes it, `cwd` is not restricted, and a
  bare entry trusts the `PATH` OpenCode was started with. Prefer absolute
  paths to dedicated server binaries.
- A policy-blocked server is removed before OpenCode connects. The runtime
  integrity audit can then report it as removed from the lockfile; the two
  checks are independent by design. In `enforce` mode that removed entry can
  also count as MCP drift when the runtime lists servers, so a Code Mode
  `execute` call can be denied until you relock after intentionally dropping a
  server.

## CLI

```sh
npx @hamzaabili/opencode-integrity audit [--json] [--strict]
npx @hamzaabili/opencode-integrity lock
npx @hamzaabili/opencode-integrity check [--format text|json|sarif]
npx @hamzaabili/opencode-integrity diff
npx @hamzaabili/opencode-integrity policy [--deny-unlisted] [--include plugins,mcp,skills]
npx @hamzaabili/opencode-integrity mcp-policy --policy /etc/opencode/opencode-integrity-policy.json
```

- `check` exits `1` on drift or when no lockfile exists.
- CLI `check` verifies project files/configuration; live MCP tool descriptors are
  only verifiable by the running V2 adapter. Use `/integrity check` or the
  `integrity_status` tool inside OpenCode for the full check.
- `audit --strict` exits `1` on drift or an unlocked project.
- `mcp-policy` validates the trusted policy file and checks the configured
  project MCP servers without starting them. It exits `1` on an invalid policy
  or an enabled server that the policy blocks (V1 `enabled: false` and V2
  `disabled: true` are reported as disabled). `--json` is supported.
  `--include-global` adds the global MCP config from `~/.config/opencode`;
  without it only project config is checked. Project config warnings are
  printed to stderr.
- `policy` emits native OpenCode `mcp.use`, `skill.use` and `plugin.use`
  statements from the lockfile. Policies default to allow, so allow statements
  alone restrict nothing. `--deny-unlisted` prepends `deny *` for each included
  class, producing a real allowlist; review it because it also blocks global or
  newly added assets. A `plugin.use` deny keeps
  `@hamzaabili/opencode-integrity` allowed by package name so the runtime plugin
  is not blocked by its own policy; an absolute-path install needs an explicit
  allow. Local `./`/`../` plugin targets are resolved against the
  config file directory, like OpenCode does. OpenCode's built-in `opencode` and
  `report` skills are not in the lock, so `skill.use deny *` also hides them;
  add explicit allows if you need them. `--include` applies to `policy` only.
  It is not a hash check; pair it with `check`/runtime enforcement.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `lockfile` | `<project>/opencode.lock.json` | Lockfile path. |
| `mode` | `"warn"` | `warn` or `enforce`. |
| `include` | `["plugins","mcp","skills"]` | Asset classes to inspect. |
| `ignore` | `[]` | Asset ids or globs to ignore, e.g. `mcp:local-dev`, `skill:experimental-*`. |
| `includeGlobal` | `false` | Also lock and enforce assets outside the project scope (global, home and above-repository config/skills, global plugins). Project scope is the default so a committed lock stays portable. |
| `allowUnlocked` | `false` | `enforce` only: run without a valid lockfile instead of failing closed. |
| `mcpPolicy` | unset | Trusted MCP transport policy file outside the workspace. Applied in V2 before servers connect; disabled by default. |
| `trace` | unset | Reserved; currently unused. |

## Capabilities and suspicious content

`audit` reports heuristic capabilities found in plugin entry code (`network`,
`filesystem`, `process`, `environment`, `dynamic-code`) and flags zero-width
characters, bidi controls, HTML comments, “ignore previous instructions”,
“do not tell”, and exfiltration language in tool descriptions and skills.

These are **signals**, not proof. They are deliberately deterministic and
offline; a clean scan does not make a plugin safe.

## Differences from other tools

| | opencode-integrity | mcp-pin | snyk-agent-scan (formerly mcp-scan) | Socket/npm audit |
| --- | --- | --- | --- | --- |
| OpenCode-native runtime | yes | no (stdio proxy) | no (on-demand scan) | no |
| MCP tool descriptor pinning | yes | yes (stdio only) | detection-focused; keeps scan state | no |
| Remote MCP | yes | no | yes | no |
| Skills | yes (hash lock) | no | yes (content analysis) | no |
| OpenCode plugins | yes (content hash) | no | no | packages only |
| Runtime quarantine | yes (V2, before exposure) | proxy block | no | no |
| Prompt-injection detection | heuristics only | no | yes (cloud API) | no |
| Offline, no account | yes | yes | no (Snyk token, API) | varies |
| Policy/SARIF output | yes | no | JSON / CI exit codes | varies |

Other "lockfile for MCP" tools exist (for example mcp-lock); most pin MCP
descriptors outside the agent. This table reflects their public READMEs at
the time of writing; check them for current features.

## Security model

The lockfile is a review artifact, not a signature. It catches changes between
the version you reviewed and the version that runs; it does not prove that the
reviewed version was safe. Use it with code review, OpenCode permissions,
`opencode-sandbox`, and least-privilege MCP servers.

Read [SECURITY.md](SECURITY.md) before enabling `enforce` on a shared machine.

## Other OpenCode plugins by the same author

Same constraints: MIT, zero runtime dependencies, OpenCode V1 + V2.

- [opencode-sandbox](https://github.com/Hamza-Abili/opencode-sandbox) — native command sandbox: bubblewrap on Linux, Seatbelt on macOS, fail-closed, network denied by default.
- [opencode-telegram-notify](https://github.com/Hamza-Abili/opencode-telegram-notify) — Telegram notifications for permissions, questions and idle sessions, with tap-only inline buttons.
- [opencode-agent-plugins](https://github.com/Hamza-Abili/opencode-agent-plugins) — Agent Plugins 1.0 client: portable skills and MCP servers from standard directories and npm, trusted before enabled.
- [opencode-claude-hooks](https://github.com/Hamza-Abili/opencode-claude-hooks) — run existing Claude Code hooks natively in OpenCode, with trust, timeouts and a compatibility doctor.

## Support

- Bugs: [open an issue](https://github.com/Hamza-Abili/opencode-integrity/issues/new/choose)
  with `audit --json` and the relevant lock diff (redact secrets).
- Questions: [Discussions](https://github.com/Hamza-Abili/opencode-integrity/discussions).
- Security: [private advisory](https://github.com/Hamza-Abili/opencode-integrity/security/advisories/new),
  never a public issue.
- If this saves you time, a [star](https://github.com/Hamza-Abili/opencode-integrity/stargazers)
  helps other OpenCode users find it.

## Development

```sh
bun install
bun run ci        # biome + tsc + tests + build + smoke
bun run compat    # ci + live smoke against a real OpenCode binary
```

`bun run compat` starts an ephemeral `opencode serve` in an isolated
HOME/XDG, so it needs an OpenCode binary on `PATH` (`OPENCODE_BIN=/path`
overrides it) and no model or API key.

MIT. Zero runtime dependencies.
