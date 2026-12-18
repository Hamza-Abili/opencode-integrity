# Changelog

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
