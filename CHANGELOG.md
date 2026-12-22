# Changelog

## 0.3.0

Security fixes from an internal audit. Behavior changes; relock after
upgrading (skill ids, sorting and config substitution affect hashes).

- **MCP policy command/env bypass (P0).** A bare `localCommands` entry such as
  `node` no longer matches `./tools/node` or `/tmp/evil/node`; relative command
  paths are rejected; path entries must be absolute, exact after symlink
  resolution and outside the workspace. Environment keys that redirect
  execution (`PATH`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `BUN_*`, `PYTHONPATH`,
  …) fail the policy unless listed in the new `allowEnv`.
- **`enforce` fails closed without a trusted lockfile (P0).** Missing,
  invalid or tampered locks disable project MCP servers, quarantine their
  tools, remove project skills and deny Code Mode (V2), or block project MCP
  servers and skills (V1). New `allowUnlocked` option opts out. The V2
  adapter keeps a startup snapshot; deleting or rewriting the file mid-session
  fails closed instead of unlocking. File-tool edits to the lockfile and
  `mcpPolicy` are denied in `enforce` and asked in `warn`.
- **Real quarantine (P0).** New or changed MCP tool descriptors are removed
  from the tool list via `ctx.tool.transform` before the model sees them;
  new/changed project skills via `ctx.skill.transform`, re-registered after
  OpenCode 2.6's late skill discovery (previously filesystem skills were never
  removed on 2.6). `/integrity lock` pins quarantined descriptors after review
  and reloads the registries.
- **Discovery parity (P1).** Skills from `.opencode/skills`, `.opencode/skill`,
  `.claude/skills`, `.agents/skills` from the session directory up to the
  repository root; project config from each of those directories. Skills are
  keyed by directory name like OpenCode; duplicate ids are high drift.
- **Skill file discovery.** The scan follows directory symlinks (cycle
  guard), treats root-level `*.md` files as skills (V2), and also covers what
  V1 loads (nested `SKILL.md`, `node_modules`, no depth cap, dot directories
  under `.claude`/`.agents`). Rules checked against OpenCode 2.6.6 and 1.19.5.
- **Bounded skill scan fails closed.** The walk is capped at 20,000
  directories per root; an exhausted scan is reported as high drift
  (`skill-scan:<root>`, never written to the lock), so `check` exits 1 and V1
  `enforce` denies every skill call instead of trusting a partial scan.
- **V1 skill aliases.** The frontmatter `name` is recorded per skill and V1
  calls match by id or name, so a new `helper/SKILL.md` with `name: deploy`
  is blocked instead of allowed.
- **Consistent skill hashes.** V2 hashes the skill file bytes like the CLI (it
  used OpenCode's parsed body, so a CLI lock quarantined every skill on V2); a
  file that no longer contains the loaded body never matches. Root-level
  `*.md` skills hash the file only.
- **Scope (P1).** Global, home and above-repository skills and MCP servers are
  reported as unverified and no longer removed/disabled unless
  `includeGlobal`. Fail-closed enforcement without a lockfile also leaves
  global MCP servers and their tools alone.
- **Substitutions (P1).** `{env:}`/`{file:}` are applied like OpenCode instead
  of failing the MCP policy closed; the V2 runtime hashes and decides on
  OpenCode's resolved config, so lock and startup hashes match.
- **Prototype-safe maps (P1/P2).** Asset maps are null-prototype and lookups
  use own properties (`__proto__`, `constructor` names).
- **`ignore` (P1)** now applies to V1 enforcement and V2 setup transforms.
- **Plugins (P1).** Package plugins resolve from OpenCode's cache install
  directory; the install's `package-lock.json` is hashed as the dependency
  closure. Load-before-hash and hoisted-dependency limits are documented.
- **Performance (P2).** Built-in tool calls skip inspection; guarded calls use
  a short-lived cached audit. Directory hashing keeps digests, not contents.
- **Correctness (P2).** Tool-to-server attribution prefers the tool namespace
  and the longest prefix; own tools are never attributed; locale-independent
  sorting; relocking keeps reviewed tool hashes for a server that reports no
  tools; injected reports strip control/bidi characters and are capped.
- **Policy hardening.** An allowlisted command path that cannot be resolved
  (dangling symlink) is denied; `GCONV_PATH`, `LUA_*`, `ELECTRON_RUN_AS_NODE`,
  `YARN_*`, `PNPM_*`, `PIP_*`, `CARGO_*` and similar keys join the
  (non-exhaustive) environment denylist. Lockfile/policy edit protection also
  matches paths relative to the worktree root. Re-registered transforms are
  added before the old registration is disposed.
- **Release (P2).** The release workflow fails when `NPM_TOKEN` is missing
  (before creating the GitHub release) and publishes with npm provenance.
- README comparison table updated (snyk-agent-scan, formerly mcp-scan);
  `scripts/` is no longer shipped in the npm package.

## 0.2.0

- Add an optional trusted MCP transport policy for V2. Set `mcpPolicy` to a
  JSON file outside the workspace; `ctx.mcp.transform` removes disallowed
  remote hosts or local commands before the server can connect. A missing,
  unreadable or invalid policy fails closed in `enforce` mode.
- Add `mcp-policy` to the CLI: validate a policy file against the configured
  project MCP servers and exit `1` when an enabled server is blocked. It
  prints project config warnings and adds global MCP config with
  `--include-global`.
- MCP config normalization matches OpenCode's dialect semantics: native
  `mcp.servers` entries disable only with `disabled: true`, legacy direct
  entries only with `enabled: false`, native entries win duplicates, and
  `servers`/`timeout` are containers only when they are not direct legacy
  server configs. Static audits use the same normalized enablement. Server
  maps use own-property definitions so names like `constructor` are preserved.
- The policy fails closed on own `__proto__` keys under `mcp`, configs using
  OpenCode `{file:...}`/`{env:...}` substitutions, and unreadable or invalid
  project/global configs: `mcp-policy` blocks every server and exits `1`, and
  the V2 runtime policy blocks all enabled servers. Malformed entries, missing
  types/URLs/commands and inherited server fields are rejected instead of
  falling back to unrestricted local servers.
- The policy applies whenever `mcpPolicy` is set, even when `include` excludes
  `mcp`; unknown server types and hosts outside `remoteHosts` are rejected.
  Only the bare remote hostname is compared (not port, path or query).
- The policy is deliberately separate from the lockfile: a workspace controls
  its own lockfile, but it must not be able to grant itself a new MCP host or
  command. `warn` mode reports would-be blocks; `enforce` removes them.
- Document the limits: this is a transport gate, not a sandbox or a check of
  server behavior, and broad basename entries such as `node` allow any script
  that interpreter runs.

## 0.1.2

- `policy --deny-unlisted` turns the generated statements into a real
  allowlist. Policies default to allow, so the previous output restricted
  nothing on its own.
- Fix plugin policy resources for unscoped versioned packages (`pkg@1.2.3` now
  becomes `pkg`, matching OpenCode's policy target).
- Resolve `./`/`../` local plugin targets against the config file directory, as
  OpenCode does, so their allow statements actually match at runtime.
- Keep `@hamzaabili/opencode-integrity` explicitly allowed when plugin denies
  are enabled, so a globally installed runtime plugin is not disabled by its
  own policy.
- Add `--include` to the CLI.
- Local plugin lock keys are now project-relative and realpath-stable. Re-run
  `lock` after upgrading from 0.1.1 if the project uses local plugins.
- Lockfiles created without an explicit version now use the package version.

## 0.1.1

- First npm-published build. 0.1.0 was superseded before publication because
  npm 9 created an unapprovable staged placeholder during the initial release.
- No functional changes from 0.1.0.

## 0.1.0

First release.

- Audit, lock, check, diff and policy CLI with JSON and SARIF output.
- Lockfile (`opencode.lock.json`) for plugins, MCP configuration, MCP tool
  descriptors and skills.
- Runtime capture of live MCP tool descriptions and input schemas, including
  remote servers and Code Mode.
- Warn/enforce modes: disable changed MCP servers, remove changed skills, deny
  changed MCP tools and skills before execution.
- Plugin content hashing, detected capabilities and version/source pinning.
- Deterministic suspicious-content checks (zero-width, bidi, HTML comments,
  hidden instructions, exfiltration language).
- `integrity_status` and `integrity_lock` tools plus `/integrity` command.
- V1 static audit adapter; V2 full runtime adapter.
- Zero runtime dependencies; local only; no telemetry.
