// `teh install <source>` (the one front door) and `teh skill ...` (ADR-0015, ADR-0026).
// Everything is fetched with `git clone --depth 1`, so private repositories work with the
// person's own git credentials. Anything that would run code is shown first and needs a yes.
import { existsSync, readFileSync, rmdirSync } from "node:fs";
import { basename, join } from "node:path";
import {
  addMcpServers,
  commitPlugin,
  describeSource,
  type Fetched,
  fetchSource,
  findProjectRoot,
  findSkills,
  GIT_URL,
  githubBase,
  HARNESSES,
  type Harness,
  type HarnessScan,
  hasMcpServer,
  type ImportItem,
  InstallError,
  type InstalledSkill,
  importItems,
  installSkill,
  isDir,
  listInstalledSkills,
  McpConfigError,
  mcpFileFor,
  type OpenMarketplace,
  type ParseOptions,
  PluginError,
  parseMcpServers,
  parseSource,
  preparePlugin,
  preparePluginFromMarketplace,
  prepareSkillUpdate,
  readMarketplaceAt,
  readSkillRegistry,
  readStagedPlugin,
  removeSkill,
  type SkillCandidate,
  type Source,
  scanHarnesses,
  scriptsIn,
  skillClash,
  skillsDirFor,
  tehHome,
} from "@everything-harness/core";
import type { Io } from "./cli";
import { confirmAndCommit, installOptions, printSummary } from "./plugins";

export type InstallFlags = {
  yes: boolean;
  project: boolean;
  force: boolean;
  all: boolean;
  list: boolean;
  link: boolean;
};

const userHome = (io: Io) => io.env.HOME || io.env.USERPROFILE || "";

const parseOpts = (io: Io): ParseOptions => ({
  cwd: io.cwd,
  ...(userHome(io) ? { home: userHome(io) } : {}),
  githubBase: githubBase(io.env),
});

const stagingParent = (io: Io) => join(tehHome(io.env), ".staging");

// The staging folder's parent is removed again when it is empty.
function tidyStaging(io: Io) {
  try {
    rmdirSync(stagingParent(io));
  } catch {}
}

type Decision = "go" | "no" | "no-terminal";

async function decide(io: Io, yes: boolean, question: string): Promise<Decision> {
  if (yes) return "go";
  if (!io.confirm) return "no-terminal";
  return (await io.confirm(question)) ? "go" : "no";
}

// Exit code for a declined install.
function declined(io: Io, d: Decision): number {
  if (d === "no-terminal") {
    io.err("teh: nothing installed: there is no terminal to ask on; review the above, then pass --yes\n");
    return 2;
  }
  io.err("Not installed.\n");
  return 1;
}

const SERVER_FILES = [".mcp.json", "mcp.json"];

type McpFound = { file: string; servers: Record<string, unknown> };

function findMcpDefinition(dir: string): McpFound | undefined {
  for (const f of SERVER_FILES) {
    const path = join(dir, f);
    if (!existsSync(path)) continue;
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: unknown };
      const block = raw.mcpServers;
      if (block && typeof block === "object" && !Array.isArray(block) && Object.keys(block).length)
        return { file: f, servers: block as Record<string, unknown> };
    } catch {}
  }
  return undefined;
}

const LOOKED_FOR =
  'a plugin (.claude-plugin/plugin.json), a marketplace (.claude-plugin/marketplace.json), skills (folders with a SKILL.md, in the folder, its skills/ folder, or up to 3 levels down), or an MCP server definition (.mcp.json or mcp.json with "mcpServers")';

// What a repo or folder is called when it has to name itself (a skill at its root).
function fallbackName(src: Source): string {
  const last = src.kind === "local" ? basename(src.path) : basename(src.subpath || src.url.replace(/\.git$/, ""));
  return (
    last
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "skill"
  );
}

export type Only = "skill" | "mcp";

// teh install <source>: fetch, work out what it is, show it, ask, install.
export async function installCommand(
  io: Io,
  spec: string | undefined,
  flags: InstallFlags,
  only?: Only,
): Promise<number> {
  if (!spec) {
    io.err(
      "teh: usage: teh install <owner/repo[/path][#ref] | git-url | folder | plugin[@marketplace]> [--yes] [--project]\n",
    );
    return 2;
  }
  const home = tehHome(io.env);
  // A plugin by name, or name@marketplace: no repository to look inside first.
  const named = !only && !isDir(join(io.cwd, spec)) && !GIT_URL.test(spec) && /^[a-z0-9][a-z0-9-]*(@.+)?$/.test(spec);
  if (named) {
    if (flags.project) return planned(io, "plugins are user level (ADR-0026); drop --project");
    try {
      return confirmAndCommit(io, home, await preparePlugin(spec, installOptions(io, home)), flags.yes);
    } catch (e) {
      if (!(e instanceof PluginError)) throw e;
      io.err(`teh: cannot install ${spec}: ${e.message}\n`);
      return 1;
    }
  }
  let source: Source;
  let fetched: Fetched;
  try {
    source = parseSource(spec, parseOpts(io));
    fetched = await fetchSource(source, {
      stagingParent: stagingParent(io),
      env: io.env,
    });
  } catch (e) {
    if (!(e instanceof InstallError)) throw e;
    io.err(`teh: cannot install ${spec}: ${e.message}\n`);
    tidyStaging(io);
    return 1;
  }
  const label = describeSource(source);
  try {
    if (!only && existsSync(join(fetched.dir, ".claude-plugin", "plugin.json"))) {
      if (flags.project) {
        io.err("teh: plugins are user level (ADR-0026); drop --project\n");
        return 2;
      }
      let prepared: ReturnType<typeof readStagedPlugin>;
      try {
        prepared = readStagedPlugin(fetched, label);
      } catch (e) {
        if (!(e instanceof PluginError)) throw e;
        io.err(`teh: cannot install ${spec}: ${e.message}\n`);
        return 1;
      }
      // commitPlugin moves the staged folder, so the staging folder must not be discarded after.
      return await confirmAndCommit(io, home, prepared, flags.yes);
    }
    if (!only && existsSync(join(fetched.dir, ".claude-plugin", "marketplace.json")))
      return await installFromMarketplace(io, home, fetched, label, flags);
    const skills = findSkills(fetched.dir, fallbackName(source));
    if (skills.length && only !== "mcp") return await installSkills(io, skills, label, fetched, flags);
    if (only === "skill") {
      io.err(
        `teh: no skills found in ${label}: looked for folders with a SKILL.md, in the folder, its skills/ folder, or up to 3 levels down\n`,
      );
      return 1;
    }
    const mcp = findMcpDefinition(fetched.dir);
    if (mcp) return await installMcp(io, mcp, label, flags);
    io.err(`teh: nothing to install in ${label}. Looked for ${LOOKED_FOR}.\n`);
    return 1;
  } finally {
    fetched.discard();
    tidyStaging(io);
  }
}

function planned(io: Io, message: string): number {
  io.err(`teh: ${message}\n`);
  return 2;
}

// --- Marketplace -----------------------------------------------------------------------------------------

async function installFromMarketplace(
  io: Io,
  home: string,
  fetched: Fetched,
  label: string,
  flags: InstallFlags,
): Promise<number> {
  if (flags.project) return planned(io, "plugins are user level (ADR-0026); drop --project");
  let m: ReturnType<typeof readMarketplaceAt>;
  try {
    m = readMarketplaceAt(fetched.dir, label);
  } catch (e) {
    if (!(e instanceof InstallError)) throw e;
    io.err(`teh: ${e.message}\n`);
    return 1;
  }
  if (!m.plugins.length) {
    io.err(`teh: ${label} is a marketplace with no plugins\n`);
    return 1;
  }
  io.out(`${label} is a plugin marketplace${m.name ? ` (${m.name})` : ""}. Plugins:\n`);
  for (const [i, p] of m.plugins.entries())
    io.out(`  ${String(i + 1).padStart(2)}. ${p.name.padEnd(24)} ${p.description ?? ""}\n`);
  let chosen: string[];
  if (flags.all) chosen = m.plugins.map((p) => p.name);
  else if (io.ask) {
    const answer = (await io.ask("Install which? (number, name, several separated by spaces, or all)"))?.trim();
    if (!answer) {
      io.err("Not installed.\n");
      return 1;
    }
    chosen =
      answer === "all"
        ? m.plugins.map((p) => p.name)
        : answer.split(/[\s,]+/).map((t) => (/^\d+$/.test(t) ? (m.plugins[Number(t) - 1]?.name ?? t) : t));
    const unknown = chosen.filter((n) => !m.plugins.some((p) => p.name === n));
    if (unknown.length) {
      io.err(`teh: no such plugin: ${unknown.join(", ")}\n`);
      return 1;
    }
  } else {
    io.err(
      `teh: ${label} lists several plugins and there is no terminal to pick on: name one with <plugin>@${label}, or pass --all\n`,
    );
    return 2;
  }
  const market: OpenMarketplace = {
    ...m,
    root: fetched.dir,
    origin: fetched.source,
    label,
    discard() {},
  };
  const prepared: Awaited<ReturnType<typeof preparePluginFromMarketplace>>[] = [];
  try {
    for (const name of chosen)
      prepared.push(
        await preparePluginFromMarketplace(name, market, {
          ...installOptions(io, home),
          stagingParent: stagingParent(io),
        }),
      );
  } catch (e) {
    for (const p of prepared) p.discard();
    if (!(e instanceof InstallError)) throw e;
    io.err(`teh: cannot install: ${e.message}\n`);
    return 1;
  }
  for (const p of prepared) printSummary(io, p.manifest.name, p.manifest.version, p.manifest.description, p.summary);
  io.out(
    "A plugin is code: its hooks and MCP servers run on your machine with your rights, without asking, like your own.\n",
  );
  const d = await decide(io, flags.yes, `Install ${prepared.map((p) => p.manifest.name).join(", ")}?`);
  if (d !== "go") {
    for (const p of prepared) p.discard();
    return declined(io, d);
  }
  for (const p of prepared) {
    const { replaced } = commitPlugin(p, home);
    io.out(`${replaced ? "Updated" : "Installed"} ${p.manifest.name}.\n`);
  }
  return 0;
}

// --- Skills --------------------------------------------------------------------------------------------------

function scopeOf(flags: InstallFlags) {
  return flags.project ? ("project" as const) : ("user" as const);
}

function showScripts(io: Io, c: Pick<SkillCandidate, "scripts" | "allowedTools">, indent = "      ") {
  if (c.scripts.length) io.out(`${indent}scripts (code that can run): ${c.scripts.join(", ")}\n`);
  if (c.allowedTools.length)
    io.out(`${indent}allowed-tools: ${c.allowedTools.join(", ")} (granted while it is loaded)\n`);
}

async function installSkills(
  io: Io,
  candidates: SkillCandidate[],
  label: string,
  fetched: Fetched,
  flags: InstallFlags,
): Promise<number> {
  const home = tehHome(io.env);
  const root = findProjectRoot(io.cwd);
  const scope = scopeOf(flags);
  const dir = skillsDirFor(home, root, scope);
  const todo: SkillCandidate[] = [];
  io.out(`Skills in ${label}:\n`);
  for (const c of candidates) {
    const clash = c.problems.length ? undefined : skillClash(c.name, dir, label);
    const why = c.problems[0] ?? (clash && !flags.force ? `${clash}; --force replaces it` : undefined);
    io.out(`  ${c.name.padEnd(24)} ${why ? `skipped: ${why}` : c.description.replace(/\s+/g, " ").slice(0, 80)}\n`);
    if (why) continue;
    showScripts(io, c);
    todo.push(c);
  }
  if (!todo.length) {
    io.err("teh: no skill can be installed\n");
    return 1;
  }
  if (todo.some((c) => c.scripts.length))
    io.out("Scripts in a skill are code: the model may be told to run them, with your rights.\n");
  const d = await decide(io, flags.yes, `Install ${todo.length} skill(s) into ${dir}?`);
  if (d !== "go") return declined(io, d);
  for (const c of todo) {
    const { replaced } = installSkill(c, dir, fetched.source, label);
    io.out(`${replaced ? "Updated" : "Installed"} ${c.name} in ${join(dir, c.name)}.\n`);
  }
  return 0;
}

// --- MCP ------------------------------------------------------------------------------------------------------------

const describeServer = (s: ReturnType<typeof parseMcpServers>["servers"][number]) =>
  s.transport === "stdio" ? [s.command, ...s.args].join(" ") : s.url;

async function installMcp(io: Io, found: McpFound, label: string, flags: InstallFlags): Promise<number> {
  const home = tehHome(io.env);
  const root = findProjectRoot(io.cwd);
  const scope = scopeOf(flags);
  const file = mcpFileFor(scope, home, root);
  // Parsed only to show what would start; the entries are written as they are, ${VAR} included.
  const parsed = parseMcpServers({ mcpServers: found.servers }, scope, found.file, {});
  io.out(`MCP server(s) in ${label} (${found.file}):\n`);
  for (const s of parsed.servers) {
    io.out(`  ${s.name.padEnd(20)} ${s.transport.padEnd(6)} ${describeServer(s)}\n`);
    const keys = s.transport === "stdio" ? Object.keys(s.env) : Object.keys(s.headers);
    if (keys.length) io.out(`${" ".repeat(29)}${s.transport === "stdio" ? "env" : "headers"}: ${keys.join(", ")}\n`);
    if (
      s.transport === "stdio" &&
      /^\.{1,2}[\\/]/.test([s.command, ...s.args].find((a) => /^\.{1,2}[\\/]/.test(a)) ?? "")
    )
      io.out(
        `${" ".repeat(29)}note: refers to files in the repository, which are not copied; use a plugin or clone the repository\n`,
      );
  }
  const problems = parsed.problems.filter((p) => !/environment variable/.test(p.message));
  if (problems.length || !parsed.servers.length) {
    for (const p of problems) io.err(`teh: ${p.message}\n`);
    io.err("teh: nothing installed: the definition is not valid\n");
    return 1;
  }
  const clashes = parsed.servers.filter((s) => hasMcpServer(file, s.name)).map((s) => s.name);
  if (clashes.length && !flags.force) {
    io.err(`teh: ${clashes.join(", ")} already in ${file}; --force replaces it\n`);
    return 1;
  }
  io.out(
    `An MCP server is a program: it starts on your machine with your rights when you use teh. Target: ${file}${scope === "project" ? " (needs `teh trust` to run)" : ""}\n`,
  );
  io.out("Most servers are better added as an npx/uvx command: `teh mcp add <name> -- npx -y <package>`.\n");
  const d = await decide(io, flags.yes, `Add ${parsed.servers.length} MCP server(s) to ${file}?`);
  if (d !== "go") return declined(io, d);
  try {
    addMcpServers(file, found.servers, flags.force);
  } catch (e) {
    if (!(e instanceof McpConfigError)) throw e;
    io.err(`teh: ${e.message}\n`);
    return 1;
  }
  io.out(`Added ${parsed.servers.map((s) => s.name).join(", ")} to ${file}. \`teh mcp\` starts and lists them.\n`);
  return 0;
}

// --- teh skill ----------------------------------------------------------------------------------------------------------

const SKILL_USAGE =
  "teh: usage: teh skill install <source> [--project] [--yes] [--force] | list | update [name|--all] [--project] | remove <name> [--project] | import [harness…] [--all] [--list] [--link] [--force]\n";

export async function skillCommand(io: Io, args: string[], flags: InstallFlags): Promise<number> {
  const [verb, ...rest] = args;
  const home = tehHome(io.env);
  const root = findProjectRoot(io.cwd);
  if (verb === "install") return installCommand(io, rest[0], flags, "skill");
  if (verb === "import") return importCommand(io, rest, flags);
  if (verb === "list" || verb === undefined) return listSkills(io, home, root);
  const dir = skillsDirFor(home, root, scopeOf(flags));
  if (verb === "remove" || verb === "rm") {
    const name = rest[0];
    if (!name) {
      io.err(SKILL_USAGE);
      return 2;
    }
    const command = name.startsWith("/");
    const bare = command ? name.slice(1) : name;
    const done =
      removeSkill(bare, dir, command ? "command" : "skill") || (!command && removeSkill(bare, dir, "command"));
    if (!done) {
      io.err(
        `teh: no skill installed by teh named ${name}${flags.project ? " in this project" : ""}; \`teh skill list\` lists them\n`,
      );
      return 1;
    }
    io.out(`Removed ${name}.\n`);
    return 0;
  }
  if (verb === "update") return updateSkills(io, dir, rest[0], flags);
  io.err(SKILL_USAGE);
  return 2;
}

function listSkills(io: Io, home: string, root: string): number {
  const rows: InstalledSkill[] = [
    ...listInstalledSkills(skillsDirFor(home, root, "user"), "user"),
    ...listInstalledSkills(skillsDirFor(home, root, "project"), "project"),
  ];
  if (!rows.length) {
    io.out(
      "No skills installed. Install one with `teh skill install <owner/repo>`, or bring yours with `teh skill import --list`.\n",
    );
    return 0;
  }
  for (const r of rows) {
    const from = r.record
      ? `from ${r.record.source}${r.record.link ? " (linked)" : ""}`
      : "yours (not installed by teh)";
    io.out(`  ${`${r.kind === "command" ? "/" : ""}${r.name}`.padEnd(26)} ${r.scope.padEnd(8)} ${from}\n`);
    if (r.description) io.out(`    ${r.description.replace(/\s+/g, " ").slice(0, 100)}\n`);
  }
  return 0;
}

async function updateSkills(io: Io, dir: string, name: string | undefined, flags: InstallFlags): Promise<number> {
  const reg = readSkillRegistry(dir);
  const targets = name
    ? [name.startsWith("/") ? { n: name.slice(1), kind: "command" as const } : { n: name, kind: "skill" as const }]
    : [
        ...Object.keys(reg.skills).map((n) => ({ n, kind: "skill" as const })),
        ...Object.keys(reg.commands).map((n) => ({ n, kind: "command" as const })),
      ];
  if (!targets.length) {
    io.out("No skills installed by teh to update.\n");
    return 0;
  }
  let code = 0;
  for (const t of targets) {
    const u = await prepareSkillUpdate(t.n, t.kind, dir, { stagingParent: stagingParent(io), env: io.env });
    const shown = `${t.kind === "command" ? "/" : ""}${t.n}`;
    if (u.status === "problem") {
      io.err(`teh: ${shown}: ${u.message}\n`);
      code = Math.max(code, 1);
      continue;
    }
    if (u.status === "linked" || u.status === "up-to-date") {
      io.out(`${shown}: ${u.status === "linked" ? u.message : "up to date"}\n`);
      continue;
    }
    io.out(
      `${shown}: ${u.fromSha || u.toSha ? `${(u.fromSha ?? "").slice(0, 7)} -> ${(u.toSha ?? "").slice(0, 7)}` : "changed"}\n`,
    );
    if (u.newScripts.length) {
      io.out(`  new or changed scripts (code): ${u.newScripts.join(", ")}\n`);
      const d = await decide(io, flags.yes, `Update ${shown}?`);
      if (d !== "go") {
        u.discard();
        io.err(
          d === "no-terminal"
            ? `teh: ${shown} not updated: there is no terminal to ask on; review the above, then pass --yes\n`
            : `${shown}: not updated.\n`,
        );
        code = Math.max(code, d === "no-terminal" ? 2 : 1);
        continue;
      }
    }
    u.apply();
    io.out(`${shown}: updated.\n`);
  }
  return code;
}

// --- teh skill import --------------------------------------------------------------------------------------------

const ALIASES: Record<string, string> = {
  claude: "claude-code",
  claudecode: "claude-code",
  kilo: "kilo-code",
  kilocode: "kilo-code",
  gemini: "gemini-cli",
  opencode: "opencode",
  "agent-skills": "agents",
};

function findHarness(name: string): Harness | undefined {
  const key = name.toLowerCase();
  const id = ALIASES[key] ?? key;
  return HARNESSES.find((h) => h.id === id);
}

function printScans(io: Io, scans: HarnessScan[], home: string) {
  const short = (p: string) => (home && p.startsWith(home) ? `~${p.slice(home.length)}` : p);
  io.out(
    `${"harness".padEnd(16)} ${"folder".padEnd(30)} ${"skills".padStart(6)} ${"commands".padStart(8)} ${"agents".padStart(6)}\n`,
  );
  for (const s of scans)
    io.out(
      `${s.harness.id.padEnd(16)} ${short(s.base).padEnd(30)} ${String(s.skills.length).padStart(6)} ${String(s.commands.length).padStart(8)} ${String(s.agents.length).padStart(6)}\n`,
    );
}

async function importCommand(io: Io, names: string[], flags: InstallFlags): Promise<number> {
  const home = userHome(io);
  const scans = scanHarnesses(io.env, home);
  if (!scans.length) {
    io.out(
      `No skills, commands or agents found for ${HARNESSES.map((h) => h.id).join(", ")}. Install some with \`teh skill install <owner/repo>\`.\n`,
    );
    return flags.list ? 0 : 1;
  }
  printScans(io, scans, home);
  if (flags.list) return 0;
  let chosen: HarnessScan[];
  if (names.length) {
    chosen = [];
    for (const n of names) {
      const h = findHarness(n);
      if (!h) {
        io.err(`teh: unknown harness ${n}; known: ${HARNESSES.map((x) => x.id).join(", ")}\n`);
        return 2;
      }
      const s = scans.find((x) => x.harness.id === h.id);
      if (!s) io.err(`teh: nothing to import from ${h.id}\n`);
      else if (!chosen.includes(s)) chosen.push(s);
    }
    if (!chosen.length) return 1;
  } else if (flags.all) chosen = scans;
  else if (io.ask) {
    const answer = (await io.ask("Import from which? (names or numbers separated by spaces, or all)"))?.trim();
    if (!answer) {
      io.err("Nothing imported.\n");
      return 1;
    }
    chosen =
      answer === "all"
        ? scans
        : answer
            .split(/[\s,]+/)
            .map((t) =>
              /^\d+$/.test(t) ? scans[Number(t) - 1] : scans.find((s) => s.harness.id === findHarness(t)?.id),
            )
            .filter((s): s is HarnessScan => !!s);
    if (!chosen.length) {
      io.err("teh: none of those matched\n");
      return 1;
    }
  } else {
    io.err(
      "teh: there is no terminal to pick on: name the harness(es), e.g. `teh skill import claude-code codex`, or pass --all\n",
    );
    return 2;
  }
  const items: ImportItem[] = chosen.flatMap((s) => [...s.skills, ...s.commands]);
  const agents = chosen.reduce((n, s) => n + s.agents.length, 0);
  const skillsDir = join(tehHome(io.env), "skills");
  io.out(`\nWill ${flags.link ? "link" : "copy"} into ${tehHome(io.env)}:\n`);
  for (const it of items) {
    const source = `import:${it.harness}`;
    const clash =
      it.kind === "skill"
        ? skillClash(it.name, skillsDir, source)
        : existsSync(join(tehHome(io.env), "commands", `${it.name}.md`)) && !flags.force
          ? "a command of that name exists"
          : undefined;
    const why = it.problem ?? (clash && !flags.force ? `${clash}; --force replaces it` : undefined);
    io.out(
      `  ${`${it.kind === "command" ? "/" : ""}${it.name}`.padEnd(26)} ${it.harness.padEnd(12)} ${why ? `skipped: ${why}` : (it.description ?? "").replace(/\s+/g, " ").slice(0, 60)}\n`,
    );
    if (it.kind === "skill" && !why) {
      const scripts = isDir(it.path) ? scriptsIn(it.path) : [];
      if (scripts.length) io.out(`      scripts (code that can run): ${scripts.join(", ")}\n`);
    }
  }
  if (agents) io.out(`  (${agents} agent(s) are not imported: teh does not run agents yet)\n`);
  if (!items.length) {
    io.err("teh: nothing to import\n");
    return 1;
  }
  io.out("Skills, commands and the scripts in them are instructions and code that run with your rights.\n");
  const d = await decide(io, flags.yes, `Import ${items.length} item(s)?`);
  if (d === "no") {
    io.err("Nothing imported.\n");
    return 1;
  }
  if (d !== "go") return declined(io, d);
  const results = importItems(items, { tehHome: tehHome(io.env), force: flags.force, link: flags.link });
  let done = 0;
  for (const r of results) {
    if (r.status === "skipped") {
      if (r.item.kind !== "agent") io.out(`  skipped ${r.item.kind} ${r.item.name}: ${r.reason}\n`);
      continue;
    }
    done++;
    io.out(`  ${r.status === "linked" ? "linked" : "imported"} ${r.item.kind} ${r.item.name} (${r.item.harness})\n`);
  }
  io.out(
    `${done} item(s) ${flags.link ? "linked" : "imported"}. \`teh skill list\` shows them; \`teh skill update\` re-copies from the original.\n`,
  );
  return done ? 0 : 1;
}
