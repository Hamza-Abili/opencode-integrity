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
  change both the lockfile and the asset can approve the change.
- The model-callable `integrity_lock` tool is exposed only when an evaluate
  hook can force the dedicated `integrity_lock` action to `ask`; the
  user-invoked `/integrity lock` command asks for the same permission.
- `warn` mode never blocks; `enforce` mode blocks **changed** assets only.
- The optional `mcpPolicy` file is trusted user configuration, not project
  configuration. The V2 adapter refuses a policy inside the workspace and
  applies it regardless of `include`. A missing, unreadable or invalid policy
  fails closed in `enforce` mode by removing every enabled MCP server before
  connection; `warn` only logs. Project/global MCP configs containing an own
  `__proto__` key (which OpenCode's JSONC parser applies as a prototype),
  configs using `{file:...}`/`{env:...}` substitutions (which OpenCode expands
  before parsing), or unreadable JSONC also fail closed: `mcp-policy` exits `1`
  and V2 `enforce` removes all enabled servers. Malformed MCP entries and
  inherited server fields are rejected rather than treated as unrestricted
  local servers.
  A V2 build without `ctx.mcp.transform` logs that the policy cannot be
  applied. V1 cannot transform MCP config and logs that the policy is
  unenforced there.
- Runtime enforcement covers MCP tools and skills that the plugin can observe.
  A plugin that is already executing cannot be unloaded by a plugin hook.
- V1 enforces static MCP configuration and skill drift, but cannot verify live
  MCP tool descriptors; tool-level enforcement is V2-only.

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
- `enforce` disables changed MCP servers and skills at load time; a changed
  plugin is reported but cannot be unloaded by a hook.
- The MCP policy is a transport gate, not a sandbox. It matches remote
  hostnames only (bare DNS names, not port, path, IPv6 literals, redirects or
  OAuth authorization servers) and does not validate a server's behavior or
  tool output. A local command allowlist matches the executable only; an entry
  such as `node` covers every script that interpreter runs, and entries with
  whitespace are rejected.
- The lockfile is not signed. Protect the repository and review lockfile diffs.
- Windows is not tested. Use WSL.

## Reporting

Open a private advisory:
<https://github.com/Hamza-Abili/opencode-integrity/security/advisories/new>

Do not include live tokens, private MCP URLs or full environment dumps. A
minimal reproduction with fake values is enough.
