# Architecture

## Pipeline

```text
project config ──▶ static assets ──┐
                                   ├─▶ diff ──▶ audit / check / SARIF
opencode.lock.json ────────────────┘
        ▲
        │  /integrity lock (V2)
        │
live OpenCode ──▶ plugins + MCP configs + MCP tool descriptors + skills
```

The CLI can only see project files and installed package content. MCP tool
descriptions and schemas exist only after a server connection, so they are
captured by the V2 adapter and written by `/integrity lock` or the
`integrity_lock` tool.

## Static assets

- **Scope**: the repository root (nearest `.git`, else the directory) down to
  the session directory. OpenCode also walks above the repository and reads
  global config/skills; those are outside the scope unless `includeGlobal`.
- **Plugins**: every `plugins`/`plugin` entry in `opencode.json(c)` and
  `.opencode/opencode.json(c)` of each project directory, plus direct
  files/directories under `.opencode/plugins/`. A package is resolved from
  project `node_modules`, Node resolution, or OpenCode's cache
  (`$XDG_CACHE_HOME/opencode/npm/<name>@<spec>/<n>/node_modules/<name>`,
  highest non-rejected `<n>`); its files are hashed, plus the cache install's
  `package-lock.json`.
- **MCP**: V2 `mcp.servers` and legacy direct `mcp.<name>` entries normalized
  with OpenCode's dialect enablement rules. Secret values are replaced before
  hashing; key names are kept. `{env:...}`/`{file:...}` substitutions are
  applied like OpenCode. Own `__proto__` keys and unreadable configs are
  flagged unsafe so policy checks fail closed.
- **Skills**: `SKILL.md` under `.opencode/skills`, `.opencode/skill`,
  `.claude/skills` and `.agents/skills` in each project directory, keyed by
  directory name (OpenCode's id) or, for a root-level `*.md`, file name.
  The walk is the union of V2's `SkillScan` (symlinks followed, root `*.md`,
  stop at `SKILL.md`, no dot/ignored dirs, depth 6) and V1's glob (symlinks,
  nested `SKILL.md`, ignored dirs, no depth cap, dot dirs under
  `.claude`/`.agents`), with a real-path cycle guard and a 20,000-directory
  budget per root; an exhausted budget adds a synthetic `skill-scan:<root>`
  entry that always drifts (high, `truncated`) and is never locked. The frontmatter `name`
  is recorded in `names` for V1, which keys skills by name. Duplicate ids are
  high drift. The V2 runtime takes OpenCode's skill list and adds on-disk
  skills it did not load, so CLI and runtime locks contain the same set.

## Runtime assets

- `ctx.plugin.list()` → package/local sources; project-scoped by default.
- `ctx.mcp.transform` → the resolved MCP configuration (hashed for both lock
  and enforcement, so the two always use the same input).
- `ctx.mcp.list()` → connected server names.
- `ctx.tool.list()` → live MCP tools as `<server>_<tool>`, including Code Mode.
- `ctx.skill.list()` → content and path; embedded `skill://` entries are
  excluded.

## Lockfile

`opencode.lock.json` is versioned JSON. It stores hashes, paths, versions,
capability labels and suspicious labels. It never stores tool descriptions,
skill bodies or environment values. Runtime tool hashes are preserved by a CLI
`lock` only when the MCP configuration hash is unchanged.

## Enforcement

`warn` injects a report. `enforce`:

0. With `mcpPolicy` set, removes MCP servers whose remote host or local
   command is not allowlisted before they connect (V2; fail-closed on a
   missing/invalid policy or unsafe MCP configuration). This is independent
   of `include`.
1. Snapshots the lockfile at startup. Missing/invalid/tampered → fail closed
   (unless `allowUnlocked`). File-tool edits to the lockfile/policy are denied.
2. Disables project MCP servers whose configuration is new or changed.
3. Quarantines MCP tools whose descriptor is new or changed in
   `ctx.tool.transform`, recording the descriptor so `/integrity lock` can
   pin it after review.
4. Removes new or changed project skills in `ctx.skill.transform`,
   re-registering after OpenCode's late skill discovery.
5. Denies quarantined/changed MCP tools, skills and (while drift exists) Code
   Mode in `execute.before`; built-in tools take a fast path.

A plugin is code already running when its hook is registered; a hook cannot
unload it. Plugin changes are reported and require a restart after review.

## Non-goals

- Not a malware scanner or signature verifier.
- Not a sandbox (use `opencode-sandbox` for command isolation).
- Not a network/egress monitor.
- Not a proof that a clean descriptor is safe.
