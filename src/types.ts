export const SCHEMA_VERSION = 1 as const;

export type AssetKind = "plugins" | "mcp" | "skills";

export interface PluginAsset {
  readonly source: string;
  readonly version?: string;
  readonly contentHash?: string;
  readonly packageHash?: string;
  /** Hash of the OpenCode cache install's package-lock.json (dependency closure + npm integrity). */
  readonly dependencyLockHash?: string;
  readonly files?: number;
  readonly bytes?: number;
  readonly capabilities?: readonly string[];
  readonly truncated?: boolean;
}

export interface McpToolAsset {
  readonly descriptorHash: string;
  readonly descriptionHash: string;
  readonly inputHash: string;
  readonly suspicious?: readonly string[];
}

export interface McpAsset {
  readonly transport: "local" | "remote";
  readonly configHash: string;
  readonly command?: string;
  readonly url?: string;
  readonly envKeys?: readonly string[];
  readonly tools?: Readonly<Record<string, McpToolAsset>>;
  readonly toolsSource?: "runtime" | "none";
}

export interface SkillAsset {
  readonly path: string;
  readonly contentHash: string;
  readonly directoryHash?: string;
  readonly files?: number;
  readonly bytes: number;
  readonly truncated?: boolean;
  readonly suspicious?: readonly string[];
  /** Other paths that define a skill with the same id (OpenCode loads only one). */
  readonly duplicates?: readonly string[];
  /** Frontmatter `name` values of the definitions (V1 keys skills by name). */
  readonly names?: readonly string[];
  /** Synthetic entry: the skill root scan hit its directory budget. */
  readonly scanIncomplete?: boolean;
}

export interface Assets {
  readonly plugins: Readonly<Record<string, PluginAsset>>;
  readonly mcp: Readonly<Record<string, McpAsset>>;
  readonly skills: Readonly<Record<string, SkillAsset>>;
}

export interface Lockfile {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly generatedBy: string;
  readonly opencode?: string;
  readonly assets: Assets;
}

export type Change = "added" | "removed" | "changed";
export type Severity = "high" | "medium" | "low";

export interface DriftEntry {
  readonly asset: "plugin" | "mcp" | "mcp-tool" | "skill";
  readonly id: string;
  readonly parent?: string;
  readonly change: Change;
  readonly field?: string;
  readonly severity: Severity;
  readonly message: string;
}

export type LockStatus = "ok" | "missing" | "invalid" | "tampered";

export interface AuditResult {
  readonly locked: boolean;
  /** Why the result is unlocked: missing file, invalid JSON/schema, or changed on disk. */
  readonly lockStatus?: LockStatus;
  readonly ok: boolean;
  readonly drift: readonly DriftEntry[];
  readonly warnings: readonly string[];
  readonly assets: Assets;
  readonly lockedAssets?: Assets;
}

export interface Options {
  readonly lockfile: string;
  readonly mode: "warn" | "enforce";
  readonly include: readonly AssetKind[];
  readonly ignore: readonly string[];
  readonly includeGlobal: boolean;
  /** enforce only: run without a valid lockfile instead of failing closed. */
  readonly allowUnlocked: boolean;
  readonly mcpPolicy?: string;
  readonly trace?: string;
}

export interface Host {
  readonly directory: string;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly version?: string;
  readonly status?: (message: string) => void;
}

/** Test seam: adapters fall back to the real home directory. */
export interface AdapterEnvironment {
  readonly home?: string;
}

export function emptyAssets(): Assets {
  return {
    plugins: Object.create(null),
    mcp: Object.create(null),
    skills: Object.create(null),
  };
}
