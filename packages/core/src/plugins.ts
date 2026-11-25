// Plugins (ADR-0026): Claude Code's plugin layout, installed into teh's own home.
//   <plugin>/.claude-plugin/plugin.json      manifest ("name" is required)
//   <plugin>/commands/*.md  agents/*.md  skills/<name>/SKILL.md  hooks/hooks.json  .mcp.json
// Installed copies live in <tehHome>/plugins/<name>/, recorded in <tehHome>/plugins/installed.json.
// Nothing here reads a terminal or process globals: the environment is passed in.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { type HookConfig, type HookGroup, hookName, mergeHooks, parseHooks } from "./hooks";
import { entrySource, findInMarketplaces, openMarketplace, readMarketplaces } from "./marketplace";
import { type McpServerConfig, parseMcpServers } from "./mcp/config";
import {
  describeSource,
  type FetchOptions,
  fetchSource,
  GIT_URL,
  type GitRunner,
  githubBase,
  InstallError,
  isDir,
  parseSource,
  type Source,
} from "./source";

export class PluginError extends InstallError {}

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const PLUGIN_ROOT_VARS = ["CLAUDE_PLUGIN_ROOT", "TEH_PLUGIN_ROOT"] as const;

// --- Manifest ---------------------------------------------------------------------------

export type PluginManifest = {
  name: string;
  version?: string;
  description?: string;
  author?: string;
  // Extra locations on top of the default folders, relative to the plugin.
  commands: string[];
  agents: string[];
  skills: string[];
  // A path to a hooks file, or the hooks themselves.
  hooks: (string | Record<string, unknown>)[];
  mcpServers: (string | Record<string, unknown>)[];
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function parsePluginManifest(raw: unknown): { manifest?: PluginManifest; problems: string[] } {
  const problems: string[] = [];
  if (!isObject(raw)) return { problems: ["plugin.json must be a JSON object"] };
  if (typeof raw.name !== "string" || !raw.name) return { problems: ['plugin.json needs a "name"'] };
  if (!NAME.test(raw.name))
    return { problems: [`name "${raw.name}" must be lowercase letters, digits and hyphens (max 64)`] };
  const paths = (field: string): string[] => {
    const v = raw[field];
    if (v === undefined) return [];
    const list = Array.isArray(v) ? v : [v];
    if (list.some((p) => typeof p !== "string" || !p)) {
      problems.push(`"${field}" must be a path, or a list of paths, relative to the plugin`);
      return [];
    }
    return list.filter((p) => {
      if (isAbsolute(p) || p.split(/[\\/]/).includes("..")) {
        problems.push(`"${field}": ${p} must stay inside the plugin`);
        return false;
      }
      return true;
    });
  };
  const pathsOrInline = (field: string): (string | Record<string, unknown>)[] => {
    const v = raw[field];
    if (v === undefined) return [];
    if (isObject(v)) return [v];
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return paths(field);
    if (typeof v === "string") return paths(field);
    problems.push(`"${field}" must be a path, a list of paths, or an object`);
    return [];
  };
  const author = isObject(raw.author) ? raw.author.name : raw.author;
  const optional = (k: string, v: unknown) => (typeof v === "string" && v ? { [k]: v } : {});
  return {
    manifest: {
      name: raw.name,
      ...optional("version", raw.version),
      ...optional("description", raw.description),
      ...optional("author", author),
      commands: paths("commands"),
      agents: paths("agents"),
      skills: paths("skills"),
      hooks: pathsOrInline("hooks"),
      mcpServers: pathsOrInline("mcpServers"),
    },
    problems,
  };
}

export const manifestPath = (root: string) => join(root, ".claude-plugin", "plugin.json");

export function readPluginManifest(root: string): { manifest?: PluginManifest; problems: string[] } {
  const file = manifestPath(root);
  if (!existsSync(file)) return { problems: ["no .claude-plugin/plugin.json: this is not a plugin"] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { problems: [`plugin.json is not valid JSON: ${(e as Error).message}`] };
  }
  return parsePluginManifest(raw);
}

// --- What a plugin contains ---------------------------------------------------------------

export type PluginParts = {
  commandFiles: string[];
  skillFiles: string[];
  agentFiles: string[];
  hookSources: { path: string; raw: unknown }[];
  mcpSources: { path: string; raw: unknown }[];
  problems: { area: "hooks" | "mcp"; path: string; message: string }[];
};

function markdownIn(path: string): string[] {
  if (path.endsWith(".md") && existsSync(path)) return [path];
  if (!isDir(path)) return [];
  return readdirSync(path)
    .filter((n) => n.endsWith(".md"))
    .sort()
    .map((n) => join(path, n));
}

function skillFilesIn(path: string): string[] {
  if (existsSync(join(path, "SKILL.md"))) return [join(path, "SKILL.md")];
  if (!isDir(path)) return [];
  return readdirSync(path)
    .sort()
    .map((n) => join(path, n, "SKILL.md"))
    .filter((f) => existsSync(f));
}

const unique = (xs: string[]) => [...new Set(xs)];

export function pluginParts(root: string, manifest: PluginManifest): PluginParts {
  const at = (p: string) => resolve(root, p);
  const parts: PluginParts = {
    commandFiles: unique([join(root, "commands"), ...manifest.commands.map(at)].flatMap(markdownIn)),
    skillFiles: unique([join(root, "skills"), ...manifest.skills.map(at)].flatMap(skillFilesIn)),
    agentFiles: unique([join(root, "agents"), ...manifest.agents.map(at)].flatMap(markdownIn)),
    hookSources: [],
    mcpSources: [],
    problems: [],
  };
  const readJson = (area: "hooks" | "mcp", path: string, into: { path: string; raw: unknown }[]) => {
    try {
      into.push({ path, raw: JSON.parse(readFileSync(path, "utf8")) });
    } catch (e) {
      parts.problems.push({ area, path, message: `not valid JSON: ${(e as Error).message}` });
    }
  };
  const files = (area: "hooks" | "mcp", defaults: string, listed: (string | Record<string, unknown>)[]) => {
    const into = area === "hooks" ? parts.hookSources : parts.mcpSources;
    const seen = new Set<string>();
    for (const item of [defaults, ...listed]) {
      if (typeof item === "string") {
        const path = at(item);
        if (!seen.has(path) && existsSync(path)) readJson(area, path, into);
        seen.add(path);
      } else into.push({ path: manifestPath(root), raw: item });
    }
  };
  files("hooks", join("hooks", "hooks.json"), manifest.hooks);
  files("mcp", ".mcp.json", manifest.mcpServers);
  return parts;
}

// hooks.json may be {"hooks": {...}} (Claude Code's plugin files) or the bare event map.
function hooksOf(raw: unknown): unknown {
  return isObject(raw) && "hooks" in raw ? raw.hooks : raw;
}

// .mcp.json may be {"mcpServers": {...}} or the bare server map.
function serversOf(raw: unknown): unknown {
  return isObject(raw) && "mcpServers" in raw ? raw : { mcpServers: raw };
}

// "${CLAUDE_PLUGIN_ROOT}" in a hook command becomes the plugin's folder; the folder is also
// exported to the command, so scripts can read $CLAUDE_PLUGIN_ROOT.
export function substitutePluginRoot(text: string, root: string): string {
  return text.replace(/\$\{(?:CLAUDE|TEH)_PLUGIN_ROOT\}/g, root);
}

export function bindHooksToPlugin(config: HookConfig, root: string): HookConfig {
  const env = Object.fromEntries(PLUGIN_ROOT_VARS.map((v) => [v, root]));
  const out: HookConfig = {};
  for (const [event, groups] of Object.entries(config) as [keyof HookConfig, HookGroup[]][])
    out[event] = groups.map((g) => ({
      ...g,
      hooks: g.hooks.map((h) =>
        h.type === "http" || h.type === "prompt"
          ? h
          : { ...h, command: substitutePluginRoot(h.command, root), env: { ...h.env, ...env } },
      ),
    }));
  return out;
}

// --- Registry -----------------------------------------------------------------------------

export type RegistryEntry = {
  // What was given to `teh plugin install`: an absolute path, a git URL, or name@marketplace.
  source: string;
  // The normalised place it came from (url, ref, subpath and the commit installed), for updates.
  origin?: Source;
  installedAt: string;
  enabled: boolean;
  marketplace?: string;
};

export const pluginsDir = (tehHome: string) => join(tehHome, "plugins");
const registryFile = (tehHome: string) => join(pluginsDir(tehHome), "installed.json");

export function readRegistry(tehHome: string): { plugins: Record<string, RegistryEntry>; problem?: string } {
  const file = registryFile(tehHome);
  if (!existsSync(file)) return { plugins: {} };
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as { plugins?: unknown };
    const plugins: Record<string, RegistryEntry> = {};
    if (isObject(data.plugins))
      for (const [name, v] of Object.entries(data.plugins)) {
        if (!NAME.test(name) || !isObject(v) || typeof v.source !== "string") continue;
        plugins[name] = {
          source: v.source,
          ...(isObject(v.origin) && (v.origin.kind === "git" || v.origin.kind === "local")
            ? { origin: v.origin as Source }
            : {}),
          installedAt: typeof v.installedAt === "string" ? v.installedAt : "",
          enabled: v.enabled !== false,
          ...(typeof v.marketplace === "string" ? { marketplace: v.marketplace } : {}),
        };
      }
    return { plugins };
  } catch (e) {
    return { plugins: {}, problem: `${file}: not valid JSON: ${(e as Error).message}` };
  }
}

function writeRegistry(tehHome: string, plugins: Record<string, RegistryEntry>) {
  mkdirSync(pluginsDir(tehHome), { recursive: true });
  writeFileSync(registryFile(tehHome), `${JSON.stringify({ plugins }, null, 2)}\n`);
}

export function setPluginEnabled(tehHome: string, name: string, enabled: boolean): boolean {
  const { plugins } = readRegistry(tehHome);
  const entry = plugins[name];
  if (!entry) return false;
  plugins[name] = { ...entry, enabled };
  writeRegistry(tehHome, plugins);
  return true;
}

export function removePlugin(tehHome: string, name: string): boolean {
  const { plugins } = readRegistry(tehHome);
  if (!plugins[name]) return false;
  delete plugins[name];
  writeRegistry(tehHome, plugins);
  rmSync(join(pluginsDir(tehHome), name), { recursive: true, force: true });
  return true;
}

// "plugin <name>" when a file lives inside an installed plugin, for listings.
export function pluginLabel(tehHome: string, path: string): string | undefined {
  const base = pluginsDir(tehHome) + sep;
  if (!path.startsWith(base)) return undefined;
  const name = path.slice(base.length).split(sep)[0];
  return name ? `plugin ${name}` : undefined;
}

// --- Loading ------------------------------------------------------------------------------

export type LoadedPlugin = {
  name: string;
  root: string;
  enabled: boolean;
  entry: RegistryEntry;
  manifest?: PluginManifest;
  parts?: PluginParts;
  problems: string[];
};

// Every installed plugin, enabled or not, with its manifest and contents read.
export function installedPlugins(tehHome: string): { plugins: LoadedPlugin[]; problem?: string } {
  const reg = readRegistry(tehHome);
  const plugins = Object.entries(reg.plugins).map(([name, entry]): LoadedPlugin => {
    const root = join(pluginsDir(tehHome), name);
    const base = { name, root, enabled: entry.enabled, entry };
    if (!isDir(root)) return { ...base, problems: ["its folder is missing; reinstall or remove it"] };
    const m = readPluginManifest(root);
    if (!m.manifest) return { ...base, problems: m.problems };
    return { ...base, manifest: m.manifest, parts: pluginParts(root, m.manifest), problems: m.problems };
  });
  return { plugins, ...(reg.problem ? { problem: reg.problem } : {}) };
}

export type PluginSet = {
  plugins: LoadedPlugin[];
  hooks: HookConfig;
  mcpServers: McpServerConfig[];
  problems: { area: "manifest" | "hooks" | "mcp"; path: string; message: string }[];
};

// The enabled plugins' hooks and MCP servers, ready to merge at user level. Skills and commands
// are read by loadSkills from the same plugins. `env` expands ${VAR} in MCP server configs.
export function loadPlugins(tehHome: string, env: Record<string, string | undefined> = {}): PluginSet {
  const all = installedPlugins(tehHome);
  const out: PluginSet = { plugins: all.plugins.filter((p) => p.enabled), hooks: {}, mcpServers: [], problems: [] };
  if (all.problem) out.problems.push({ area: "manifest", path: pluginsDir(tehHome), message: all.problem });
  for (const p of out.plugins) {
    for (const message of p.problems) out.problems.push({ area: "manifest", path: p.root, message });
    if (!p.parts) continue;
    out.problems.push(...p.parts.problems);
    for (const src of p.parts.hookSources) {
      const h = parseHooks(hooksOf(src.raw), src.path);
      for (const message of h.problems) out.problems.push({ area: "hooks", path: src.path, message });
      out.hooks = mergeHooks(out.hooks, bindHooksToPlugin(h.config, p.root));
    }
    const vars = Object.fromEntries(PLUGIN_ROOT_VARS.map((v) => [v, p.root]));
    for (const src of p.parts.mcpSources) {
      const r = parseMcpServers(serversOf(src.raw), "user", src.path, { ...env, ...vars });
      for (const problem of r.problems) out.problems.push({ area: "mcp", ...problem });
      for (const s of r.servers) {
        out.mcpServers = out.mcpServers.filter((o) => o.name !== s.name);
        out.mcpServers.push(s.transport === "stdio" ? { ...s, env: { ...vars, ...s.env } } : s);
      }
    }
  }
  return out;
}

// --- Summary (shown before installing) --------------------------------------------------------

export type PluginSummary = {
  commands: string[];
  skills: string[];
  agents: string[];
  hooks: { event: string; what: string }[];
  mcpServers: { name: string; what: string }[];
  problems: string[];
};

export function summarizePlugin(root: string, manifest: PluginManifest): PluginSummary {
  const parts = pluginParts(root, manifest);
  const base = (f: string) => f.replace(/^.*[\\/]/, "").replace(/\.md$/, "");
  const out: PluginSummary = {
    commands: parts.commandFiles.map(base),
    skills: parts.skillFiles.map((f) => base(join(f, ".."))),
    agents: parts.agentFiles.map(base),
    hooks: [],
    mcpServers: [],
    problems: parts.problems.map((p) => `${p.path}: ${p.message}`),
  };
  for (const src of parts.hookSources) {
    const h = parseHooks(hooksOf(src.raw), src.path);
    out.problems.push(...h.problems.map((m) => `${src.path}: ${m}`));
    for (const [event, groups] of Object.entries(h.config))
      for (const g of groups ?? [])
        for (const hook of g.hooks)
          out.hooks.push({ event: g.matcher ? `${event}[${g.matcher}]` : event, what: hookName(hook) });
  }
  // The root is left unexpanded so the summary shows what the config says.
  const vars = Object.fromEntries(PLUGIN_ROOT_VARS.map((v) => [v, `\${${v}}`]));
  for (const src of parts.mcpSources) {
    const r = parseMcpServers(serversOf(src.raw), "user", src.path, vars);
    out.problems.push(...r.problems.map((p) => `${p.path}: ${p.message}`));
    for (const s of r.servers)
      out.mcpServers.push({
        name: s.name,
        what: s.transport === "stdio" ? [s.command, ...s.args].join(" ") : s.url,
      });
  }
  return out;
}

// --- Installing -------------------------------------------------------------------------------

export type { GitRunner };

export type InstallOptions = {
  tehHome: string;
  cwd: string;
  env: Record<string, string | undefined>;
  // For tests; the default runs `git`.
  git?: GitRunner;
  // Where staging folders go. Defaults to <tehHome>/plugins, so the final move stays on one filesystem.
  stagingParent?: string;
};

export type PreparedPlugin = {
  name: string;
  manifest: PluginManifest;
  summary: PluginSummary;
  // The staged plugin folder, moved into place by commitPlugin or removed by discard.
  root: string;
  // The whole staging folder; root may be a folder inside it.
  stagingRoot: string;
  source: string;
  // Where the plugin itself lives, with the commit SHA when known.
  origin: Source;
  marketplace?: string;
  discard(): void;
};

const fetchOptions = (o: InstallOptions): FetchOptions => ({
  stagingParent: o.stagingParent ?? pluginsDir(o.tehHome),
  env: o.env,
  ...(o.git ? { git: o.git } : {}),
});

const parseOptions = (o: InstallOptions) => ({
  cwd: o.cwd,
  ...(o.env.HOME || o.env.USERPROFILE ? { home: (o.env.HOME || o.env.USERPROFILE) as string } : {}),
  githubBase: githubBase(o.env),
});

// Reads a staged folder as a plugin. Throws PluginError when it cannot be one.
export function readStagedPlugin(
  fetched: { root: string; dir: string; source: Source; discard(): void },
  label: string,
  wanted?: string,
  marketplace?: string,
): PreparedPlugin {
  const read = readPluginManifest(fetched.dir);
  if (!read.manifest) {
    fetched.discard();
    throw new PluginError(`${label}: ${read.problems.join("; ")}`);
  }
  if (wanted && read.manifest.name !== wanted) {
    fetched.discard();
    throw new PluginError(`marketplace lists ${wanted}, but its plugin.json is named ${read.manifest.name}`);
  }
  const summary = summarizePlugin(fetched.dir, read.manifest);
  summary.problems.unshift(...read.problems);
  return {
    name: read.manifest.name,
    manifest: read.manifest,
    summary,
    root: fetched.dir,
    stagingRoot: fetched.root,
    source: label,
    origin: fetched.source,
    ...(marketplace ? { marketplace } : {}),
    discard: fetched.discard,
  };
}

// A plugin out of an opened marketplace (the person's own pick, by name).
export async function preparePluginFromMarketplace(
  name: string,
  market: Awaited<ReturnType<typeof openMarketplace>>,
  opts: InstallOptions,
): Promise<PreparedPlugin> {
  const entry = market.plugins.find((p) => p.name === name);
  if (!entry)
    throw new PluginError(
      `${market.label} has no plugin named ${name}${market.plugins.length ? `; it lists ${market.plugins.map((p) => p.name).join(", ")}` : ""}`,
    );
  let location: Source;
  try {
    location = entrySource(entry, market.origin, githubBase(opts.env));
  } catch (e) {
    throw new PluginError((e as Error).message);
  }
  const fetched = await fetchSource(location, fetchOptions(opts));
  return readStagedPlugin(fetched, `${name}@${market.label}`, name, market.label);
}

// Fetches a plugin and reads it, without installing. Throws PluginError when it cannot be a plugin.
// `spec` is anything parseSource takes, name@<marketplace: an added name or a source>, or a bare
// plugin name looked up in the marketplaces that were added.
export async function preparePlugin(spec: string, opts: InstallOptions): Promise<PreparedPlugin> {
  try {
    return await preparePluginUnwrapped(spec, opts);
  } catch (e) {
    if (e instanceof PluginError || !(e instanceof InstallError)) throw e;
    throw new PluginError(e.message);
  }
}

async function preparePluginUnwrapped(spec: string, opts: InstallOptions): Promise<PreparedPlugin> {
  const popts = parseOptions(opts);
  const exists = isDir(resolve(opts.cwd, spec));
  const at = !exists && !GIT_URL.test(spec) ? spec.match(/^([a-z0-9][a-z0-9-]*)@(.+)$/) : null;
  if (at?.[1] && at[2]) {
    let market: Awaited<ReturnType<typeof openMarketplace>>;
    try {
      market = await openMarketplace(at[2], { ...opts, ...fetchOptions(opts), ...popts });
    } catch (e) {
      if (e instanceof InstallError && /not a folder|no such folder|is not a folder, a git URL/.test(e.message))
        throw new PluginError(
          `${spec} is not a directory, a git URL, or <plugin>@<marketplace folder, repository or added name> (no such marketplace: ${at[2]})`,
        );
      throw e;
    }
    try {
      return await preparePluginFromMarketplace(at[1], market, opts);
    } finally {
      market.discard();
    }
  }
  if (!exists && /^[a-z0-9][a-z0-9-]*$/.test(spec)) {
    const hits = findInMarketplaces(opts.tehHome, spec);
    const names = Object.keys(readMarketplaces(opts.tehHome));
    if (hits.length === 0)
      throw new PluginError(
        names.length
          ? `no plugin named ${spec} in the marketplaces you added (${names.join(", ")}); \`teh plugin marketplace list\` shows what each has`
          : `${spec} is not a folder or a repository, and you have not added a marketplace to look it up in; add one with \`teh plugin marketplace add <source>\``,
      );
    if (hits.length > 1)
      throw new PluginError(
        `${spec} is in more than one marketplace; choose with ${hits.map((h) => `${spec}@${h.marketplace}`).join(" or ")}`,
      );
    const hit = hits[0] as (typeof hits)[number];
    const market = await openMarketplace(hit.marketplace, { ...opts, ...fetchOptions(opts), ...popts });
    try {
      return await preparePluginFromMarketplace(spec, market, opts);
    } finally {
      market.discard();
    }
  }
  const source = parseSource(spec, popts);
  const fetched = await fetchSource(source, fetchOptions(opts));
  return readStagedPlugin(fetched, describeSource(source));
}

// Moves a prepared plugin into <tehHome>/plugins/<name> and records it. An earlier copy of the
// same name is replaced, so installing again updates.
export function commitPlugin(p: PreparedPlugin, tehHome: string): { replaced: boolean } {
  const dest = join(pluginsDir(tehHome), p.name);
  const { plugins } = readRegistry(tehHome);
  const replaced = !!plugins[p.name];
  mkdirSync(pluginsDir(tehHome), { recursive: true });
  rmSync(dest, { recursive: true, force: true });
  renameSync(p.root, dest);
  rmSync(p.stagingRoot, { recursive: true, force: true });
  delete plugins[p.name];
  plugins[p.name] = {
    source: p.source,
    origin: p.origin,
    installedAt: new Date().toISOString(),
    enabled: true,
    ...(p.marketplace ? { marketplace: p.marketplace } : {}),
  };
  writeRegistry(tehHome, plugins);
  return { replaced };
}

// --- Updating -------------------------------------------------------------------------------------

export type PluginDiff = {
  added: { commands: string[]; skills: string[]; agents: string[]; hooks: string[]; mcpServers: string[] };
  removed: { commands: string[]; skills: string[]; agents: string[]; hooks: string[]; mcpServers: string[] };
  // A hook command or an MCP server command that was not there before: new code.
  codeChanged: boolean;
};

const hookKey = (h: { event: string; what: string }) => `${h.event}  ${h.what}`;
const mcpKey = (m: { name: string; what: string }) => `${m.name}  ${m.what}`;

export function diffSummaries(before: PluginSummary, after: PluginSummary): PluginDiff {
  const delta = (a: string[], b: string[]) => b.filter((x) => !a.includes(x));
  const sides = (a: PluginSummary, b: PluginSummary) => ({
    commands: delta(a.commands, b.commands),
    skills: delta(a.skills, b.skills),
    agents: delta(a.agents, b.agents),
    hooks: delta(a.hooks.map(hookKey), b.hooks.map(hookKey)),
    mcpServers: delta(a.mcpServers.map(mcpKey), b.mcpServers.map(mcpKey)),
  });
  const added = sides(before, after);
  return {
    added,
    removed: sides(after, before),
    codeChanged: added.hooks.length > 0 || added.mcpServers.length > 0,
  };
}

export type PreparedUpdate = {
  prepared: PreparedPlugin;
  diff: PluginDiff;
  fromSha?: string;
  toSha?: string;
  // The same commit is already installed.
  upToDate: boolean;
};

// Fetches the plugin again from where it was installed from and compares it with the installed copy.
export async function preparePluginUpdate(name: string, opts: InstallOptions): Promise<PreparedUpdate> {
  const entry = readRegistry(opts.tehHome).plugins[name];
  if (!entry) throw new PluginError(`no installed plugin named ${name}; \`teh plugin list\` lists them`);
  const root = join(pluginsDir(opts.tehHome), name);
  const installed = readPluginManifest(root);
  if (!installed.manifest) throw new PluginError(`${name}: ${installed.problems.join("; ")}`);
  const before = summarizePlugin(root, installed.manifest);
  let prepared: PreparedPlugin;
  if (entry.origin) {
    try {
      const fetched = await fetchSource(entry.origin, fetchOptions(opts));
      prepared = readStagedPlugin(fetched, entry.source, name, entry.marketplace);
    } catch (e) {
      if (e instanceof PluginError || !(e instanceof InstallError)) throw e;
      throw new PluginError(e.message);
    }
  } else prepared = await preparePlugin(entry.source, opts);
  if (prepared.name !== name) {
    prepared.discard();
    throw new PluginError(`${entry.source} now holds a plugin named ${prepared.name}, not ${name}; nothing changed`);
  }
  const fromSha = entry.origin?.kind === "git" ? entry.origin.sha : undefined;
  const toSha = prepared.origin.kind === "git" ? prepared.origin.sha : undefined;
  return {
    prepared,
    diff: diffSummaries(before, prepared.summary),
    ...(fromSha ? { fromSha } : {}),
    ...(toSha ? { toSha } : {}),
    upToDate: !!fromSha && fromSha === toSha,
  };
}
