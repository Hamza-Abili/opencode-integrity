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
runtime→ warn or deny changed MCP tools and skills during a session
```

## Why: tool poisoning, rug pulls and skill drift

An MCP tool description is not inert data: it is instructions the model reads.
A server can serve one toolset today and a different one tomorrow. Skills are
Markdown files that can be edited after review. Plugins are npm/Git code that
runs in the OpenCode server with the agent's privileges. OpenCode policies
(`plugin.use`, `mcp.use`, `skill.use`) only match names; they do not verify
content.

Existing MCP scanners are on-demand CLIs, and the strongest pinning tool
(`mcp-pin`) is a stdio proxy for other clients. This is the OpenCode-native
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

The V2 runtime requires OpenCode 2.2.1 or newer and is tested on 2.6.0; the V1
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
mode it blocks changed MCP configuration and skills. The V1 API does not expose
live MCP tool descriptors, so tool-level drift is V2-only.

## Quick start

```sh
# 1. See what is loaded, without a lockfile
npx @hamzaabili/opencode-integrity audit

# 2. Inside OpenCode, capture the live MCP tool definitions
/integrity lock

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
| Plugin | package.json, every package file (capped at 5000 files / 50 MiB), version, source, detected capabilities |
| MCP server | transport, command, URL, cwd, environment/header **names** and redacted values, codemode |
| MCP tool | name, description, input/output schema, annotations, suspicious-instruction scan |
| Skill | full `SKILL.md` content, size, suspicious-instruction scan |

Secret-looking environment values and headers (`TOKEN`, `KEY`, `SECRET`,
`PASSWORD`, `AUTHORIZATION`, `COOKIE`, `CREDENTIAL`) are replaced with
`[redacted]` before hashing, so rotating a token does not create drift. Their
names still change the hash.

## Runtime modes

| Mode | Behavior |
| --- | --- |
| `warn` (default) | Inject a drift report into the session and log it; nothing is blocked. |
| `enforce` | Disable MCP servers whose configuration changed, remove changed skills, and deny changed MCP tools and skills before execution. |

`enforce` is fail-closed for **asset drift**, not a sandbox. A plugin that is
already loaded cannot be unloaded by a plugin hook; review plugin changes with
the lock diff and restart OpenCode. MCP and skill transforms are applied at
startup, so after `/integrity lock` in an existing session, reload to re-enable
previously quarantined assets.

## Trusted MCP policy (V2, optional)

The lockfile detects changes; a trusted policy decides what may connect in the
first place. Point `mcpPolicy` at a JSON file **outside the workspace**:

```json
{
  "version": 1,
  "remoteHosts": ["mcp.example.com", "*.example.net"],
  "localCommands": ["node", "/opt/mcp/server"],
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
  removes all enabled servers in `enforce` mode. Config files using OpenCode
  `{file:...}` or `{env:...}` substitutions are likewise rejected because this
  tool parses raw JSONC without applying them. Unreadable or invalid project or
  global MCP configs fail closed the same way. Server maps are built with own
  data properties so names such as `constructor` are not dropped.
- Hostnames must be bare DNS names (no IPv6 literal) and local command entries
  cannot contain whitespace; such entries fail closed.
- `localCommands` allows an exact command path (entries containing `/`) or a
  basename such as `node`. If omitted, local servers are unrestricted; `[]`
  denies every local server.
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
  redirects or OAuth flows, and a basename entry such as `node` covers every
  script that interpreter can run. Prefer absolute paths for local commands.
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
| `includeGlobal` | `false` | Include global MCP config and, at runtime, global plugins/skills. Project-scoped assets are the default so a committed lock stays portable. |
| `mcpPolicy` | unset | Trusted MCP transport policy file outside the workspace. Applied in V2 before servers connect; disabled by default. |
| `trace` | unset | Reserved for redacted diagnostics. |

## Capabilities and suspicious content

`audit` reports heuristic capabilities found in plugin entry code (`network`,
`filesystem`, `process`, `environment`, `dynamic-code`) and flags zero-width
characters, bidi controls, HTML comments, “ignore previous instructions”,
“do not tell”, and exfiltration language in tool descriptions and skills.

These are **signals**, not proof. They are deliberately deterministic and
offline; a clean scan does not make a plugin safe.

## Differences from other tools

| | opencode-integrity | mcp-pin | mcp-scan / Cisco | Socket/npm audit |
| --- | --- | --- | --- | --- |
| OpenCode-native runtime | yes | no (proxy) | no (on-demand) | no |
| MCP tool descriptor pinning | yes | yes (stdio only) | scan only | no |
| Remote MCP | yes | no | yes | no |
| Plugins and skills | yes | no | no | packages only |
| Runtime deny/quarantine | yes | proxy block | no | no |
| Policy/SARIF output | yes | no | partial | no |
| Zero runtime deps | yes | yes | varies | varies |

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
