# Security

## What this tool is

`opencode-integrity` records SHA-256 hashes of OpenCode plugin content, MCP
server configuration, MCP tool descriptors and skill files, then compares them
with the running environment. It is a **drift detector**, not a malware
scanner, sandbox, signature verifier or proof of safety.

A lockfile catches the classic rug pull: the plugin/MCP/skill you reviewed is
not the one now loaded. It cannot tell whether the reviewed version was
malicious.

## Trust model

- `opencode.lock.json` is committed and reviewed like code. Anyone who can
  change both the lockfile and the asset before OpenCode starts can approve
  the change; review lockfile diffs. During a session the V2 adapter trusts
  only the lock bytes it read at startup (or wrote through `/integrity lock`):
  a deletion or rewrite on disk marks the lock as tampered and `enforce` fails
  closed. V2 file tools (`write`/`edit`/`patch`) are denied on the lockfile and
  the `mcpPolicy` file in `enforce` (forced to `ask` in `warn`). Shell writes
  are not visible to that hook; use opencode-sandbox with the lockfile
  read-only, or keep the lockfile outside the workspace.
- The model-callable `integrity_lock` tool is exposed only when an evaluate
  hook can force the dedicated `integrity_lock` action to `ask`; the
  user-invoked `/integrity lock` command asks for the same permission.
- `warn` mode never blocks. `enforce` blocks new and changed project assets,
  and fails closed (project MCP servers disabled, their tools quarantined,
  project skills removed, Code Mode denied) when the lockfile is missing,
  invalid or tampered, unless `allowUnlocked: true`.
- On V2, a new or changed MCP tool descriptor is removed from the tool list
  through `ctx.tool.transform` before the model sees it, and new or changed
  project skills through `ctx.skill.transform`; calls are also denied in
  `tool.execute.before`. Assets outside the project scope (global/home skills,
  global or above-repository MCP config) are reported as unverified and left
  alone unless `includeGlobal: true`.
- The optional `mcpPolicy` file is trusted user configuration, not project
  configuration. The V2 adapter refuses a policy inside the workspace and
  applies it regardless of `include`. A missing, unreadable or invalid policy
  fails closed in `enforce` mode by removing every enabled MCP server before
  connection; `warn` only logs. Project/global MCP configs containing an own
  `__proto__` key (which OpenCode's JSONC parser applies as a prototype) or
  unreadable JSONC also fail closed: `mcp-policy` exits `1` and V2 `enforce`
  removes all enabled servers. `{file:...}`/`{env:...}` substitutions are
  applied like OpenCode (the V2 runtime decides on OpenCode's resolved
  config). A bare `localCommands` entry matches only a bare command; path
  entries must be absolute, exact (also after symlinks) and outside the
  workspace; environment keys that redirect execution (`PATH`, `LD_*`,
  `NODE_OPTIONS`, …) are rejected unless listed in `allowEnv`. Malformed MCP entries and
  inherited server fields are rejected rather than treated as unrestricted
  local servers.
  A V2 build without `ctx.mcp.transform` logs that the policy cannot be
  applied. V1 cannot transform MCP config and logs that the policy is
  unenforced there.
- Runtime enforcement covers MCP tools and skills that the plugin can observe.
  A plugin that is already executing cannot be unloaded by a plugin hook.
- V1 enforces static MCP configuration and skill drift (and fails closed
  without a valid lockfile). V1 keys skills by frontmatter `name`; the adapter
  resolves a call by id or recorded name and denies it when any matching
  project skill is new, changed, duplicated or unlocked. A skill scan that
  hits its directory limit is incomplete and fails closed (high drift; V1
  denies every skill call). It but cannot verify live MCP tool descriptors or
  hide tools from the model; tool-level enforcement is V2-only.

## Secrets

Config hashes replace values of secret-looking keys (`TOKEN`, `SECRET`,
`PASSWORD`, `API_KEY`, `AUTHORIZATION`, `COOKIE`, `CREDENTIAL`) with
`[redacted]`. The keys still affect the hash; rotating a token does not.

The lockfile contains hashes, paths, versions, capability labels and
suspicious-content labels. It never stores tool descriptions, skill bodies or
environment values.

## Capability and poisoning heuristics

Capability detection and suspicious-instruction labels are deterministic text
heuristics. They produce false positives and false negatives. A clean report is
not a safety guarantee; a suspicious label is a reason to review, not proof of
malice.

## Limitations

- MCP tool descriptors are only visible at runtime. A CLI `check` verifies
  configuration and files, not what a server returns today.
- A server can change behavior without changing names, descriptions or schemas.
- A tool can be malicious while its descriptor is clean.
- `enforce` disables changed MCP servers, quarantines changed tools and
  removes changed skills; a changed plugin is reported but cannot be unloaded
  by a hook. Plugins are hashed after OpenCode imported them, so a malicious
  plugin can restore its files after loading. Hoisted dependency files are not
  walked (V2 cache installs are pinned through their `package-lock.json`).
- Quarantine depends on OpenCode running this plugin's transforms after the
  ones that add MCP tools and skills. OpenCode 2.6.6 adds filesystem skills
  after plugin setup; the adapter detects entries its transform has not seen
  and re-registers at the end of the chain, at startup, on each new session
  and before guarded calls. There can be a short window before the first
  re-registration; the first session report and call checks run after it.
- The plugin itself can be removed by project config (`plugins`), so put it
  and its options in global or managed config.
- The MCP policy is a transport gate, not a sandbox. It matches remote
  hostnames only (bare DNS names, not port, path, IPv6 literals, redirects or
  OAuth authorization servers) and does not validate a server's behavior or
  tool output. A local command allowlist matches the executable only; an entry
  such as `node` covers every script that interpreter runs, and entries with
  whitespace are rejected. `cwd` is not restricted and an allowed interpreter
  runs whatever script it is given.
- The lockfile is not signed. Protect the repository and review lockfile diffs.
- Windows is not tested. Use WSL.

## Reporting

Open a private advisory:
<https://github.com/Hamza-Abili/opencode-integrity/security/advisories/new>

Do not include live tokens, private MCP URLs or full environment dumps. A
minimal reproduction with fake values is enough.
