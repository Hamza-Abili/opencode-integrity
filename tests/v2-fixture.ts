import { join } from "node:path";
import { localPlugin, project, writeJson, writeText } from "./helpers.ts";

type Json = Record<string, unknown>;
type Callback = (event: Json) => Promise<void> | void;

/**
 * A small model of OpenCode's V2 transform registries: transforms run in
 * registration order over a fresh state on every read/reload, disposed
 * transforms stop running, and the plugin-facing list is the result.
 */
export interface FixtureOptions {
  description?: string;
  skillContent?: string;
  /** Add MCP tools from a transform registered after plugin setup. */
  lateTools?: boolean;
  /** Add filesystem skills from a transform registered after plugin setup (2.6.6 behavior). */
  lateSkills?: boolean;
  mcp?: Json;
  extraSkills?: Array<{ id: string; path: string; content: string }>;
}

export async function fixture(input: FixtureOptions = {}) {
  const { directory, home } = await project();
  const plugin = await localPlugin(directory);
  const state = {
    description: input.description ?? "search docs",
    skillContent: input.skillContent ?? "---\nname: demo\n---\n# Demo\n",
    calls: { toolList: 0, skillList: 0, mcpList: 0 },
  };
  const mcpConfig: Json = input.mcp ?? { demo: { type: "local", command: ["node", "server.mjs"] } };
  await writeJson(join(directory, "opencode.json"), {
    plugins: [plugin],
    mcp: { servers: mcpConfig },
  });
  await writeText(join(directory, ".opencode", "skills", "demo", "SKILL.md"), state.skillContent);

  const hooks = new Map<string, Callback>();
  const commands: Json[] = [];
  const tools: Json[] = [];
  const synthetic: Json[] = [];
  const permissions: Json[] = [];
  const permissionHooks = new Map<string, Callback>();

  const mcpTools = (): Json[] => [
    {
      id: "demo_search",
      name: "search",
      description: state.description,
      input: { type: "object", properties: { q: { type: "string" } } },
      options: { namespace: "demo" },
    },
  ];
  const fsSkills = (): Json[] => [
    {
      id: "demo",
      name: "demo",
      path: join(directory, ".opencode", "skills", "demo", "SKILL.md"),
      content: state.skillContent,
    },
    ...(input.extraSkills ?? []),
  ];

  // --- MCP registry -------------------------------------------------------
  const mcpTransforms: Array<(editor: Json) => void> = [];
  const runMcp = () => {
    const entries = new Map<string, Json>(
      Object.entries(mcpConfig).map(([name, value]) => [name, structuredClone(value as Json)])
    );
    const editor = {
      list: () => [...entries.entries()],
      update: (name: string, update: (value: Json) => void) => {
        const value = entries.get(name);
        if (value !== undefined) update(value);
      },
      remove: (name: string) => entries.delete(name),
    };
    for (const transform of [...mcpTransforms]) transform(editor);
    return entries;
  };
  const connected = () =>
    [...runMcp().entries()].filter(([, value]) => value.disabled !== true).map(([name]) => name);

  // Run once so the plugin's transforms see the resolved config, like OpenCode's config load.
  const loadMcp = () => runMcp();

  // --- Tool registry ------------------------------------------------------
  const toolTransforms: Array<(editor: Json) => void> = [];
  const lateTool = (editor: Json) => {
    for (const tool of mcpTools()) (editor.add as (tool: Json) => void)(tool);
  };
  const runTools = () => {
    const map = new Map<string, Json>();
    if (input.lateTools !== true) {
      for (const tool of mcpTools())
        if (connected().includes("demo")) map.set(String(tool.id), tool);
    }
    const editor = {
      list: () => [...map.values()],
      add: (tool: Json) => {
        const id = String(tool.id ?? tool.name);
        if (tool.id === undefined && !tools.some((entry) => entry.name === tool.name))
          tools.push(tool);
        map.set(id, { ...tool, id });
      },
      remove: (id: string) => map.delete(id),
    };
    for (const transform of [...toolTransforms]) transform(editor);
    return [...map.values()];
  };

  // --- Skill registry -----------------------------------------------------
  const skillTransforms: Array<(editor: Json) => void> = [];
  const lateSkill = (editor: Json) => {
    for (const skill of fsSkills()) (editor.add as (skill: Json) => void)(skill);
  };
  const runSkills = () => {
    const map = new Map<string, Json>([
      ["opencode", { id: "opencode", path: "skill://opencode/SKILL.md", content: "x" }],
    ]);
    if (input.lateSkills !== true) for (const skill of fsSkills()) map.set(String(skill.id), skill);
    const editor = {
      list: () => [...map.values()],
      add: (skill: Json) => map.set(String(skill.id), skill),
      remove: (id: string) => map.delete(id),
    };
    for (const transform of [...skillTransforms]) transform(editor);
    return [...map.values()];
  };

  const register =
    (list: Array<(editor: Json) => void>) => async (callback: (editor: Json) => void) => {
      list.push(callback);
      return {
        dispose: () => {
          const index = list.indexOf(callback);
          if (index >= 0) list.splice(index, 1);
        },
      };
    };

  const ctx: Json = {
    app: { version: "2.6.6" },
    location: { directory },
    options: { mode: "enforce", lockfile: join(directory, "opencode.lock.json") },
    plugin: { list: async () => ({ data: [{ source: { type: "local", path: plugin } }] }) },
    mcp: {
      list: async () => {
        state.calls.mcpList += 1;
        return { data: connected().map((name) => ({ name })) };
      },
      transform: register(mcpTransforms as Array<(editor: Json) => void>),
      reload: async () => undefined,
    },
    skill: {
      list: async () => {
        state.calls.skillList += 1;
        return { data: runSkills() };
      },
      transform: register(skillTransforms),
      reload: async () => undefined,
    },
    tool: {
      list: async () => {
        state.calls.toolList += 1;
        return runTools();
      },
      hook: async (name: string, callback: Callback) => {
        hooks.set(name, callback);
        return { dispose: () => undefined };
      },
      transform: register(toolTransforms),
      reload: async () => undefined,
    },
    session: {
      hook: async (name: string, callback: Callback) => {
        hooks.set(`session:${name}`, callback);
        return { dispose: () => undefined };
      },
      synthetic: async (value: Json) => {
        synthetic.push(value);
        return {};
      },
    },
    command: {
      transform: async (callback: (editor: { add: (command: Json) => void }) => void) => {
        callback({ add: (command) => commands.push(command) });
        return { dispose: () => undefined };
      },
    },
    permission: {
      hook: async (name: string, callback: Callback) => {
        permissionHooks.set(name, callback);
        return { dispose: () => undefined };
      },
      assert: async (value: Json) => {
        permissions.push(value);
      },
    },
  };

  /** Simulate OpenCode registering its own late transforms after plugin setup. */
  const startLate = () => {
    if (input.lateTools === true) toolTransforms.push(lateTool);
    if (input.lateSkills === true) skillTransforms.push(lateSkill);
  };

  const execute = (tool: string, args: Json = {}) =>
    hooks.get("execute.before")?.({ sessionID: "s", tool, input: args });
  const context = async (sessionID = "s") => {
    const event: Json = { sessionID, system: [] };
    await hooks.get("session:context")?.(event);
    return (event.system as Array<{ text: string }>).map((entry) => entry.text).join("\n");
  };

  return {
    directory,
    home,
    plugin,
    ctx,
    hooks,
    commands,
    tools,
    synthetic,
    permissions,
    permissionHooks,
    state,
    mcpConfig,
    runMcp,
    loadMcp,
    runTools,
    runSkills,
    startLate,
    execute,
    context,
    lockfile: join(directory, "opencode.lock.json"),
  };
}
