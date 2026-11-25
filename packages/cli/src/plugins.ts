// `teh plugin install|update|list|enable|disable|remove|marketplace` (ADR-0026).
import {
  addMarketplace,
  commitPlugin,
  githubBase,
  InstallError,
  installedPlugins,
  marketplaceCache,
  PluginError,
  type PluginSummary,
  type PreparedPlugin,
  preparePlugin,
  preparePluginUpdate,
  readMarketplaceAt,
  readMarketplaces,
  readRegistry,
  removeMarketplace,
  removePlugin,
  setPluginEnabled,
  tehHome,
} from "@everything-harness/core";
import type { Io } from "./cli";

const USAGE =
  "teh: usage: teh plugin install <owner/repo[#ref] | git-url | dir | name | name@marketplace> [--yes] | update [name|--all] | list | enable <name> | disable <name> | remove <name> | marketplace add <source> | marketplace list | marketplace update [name] | marketplace remove <name>\n";

export type PluginFlags = { yes: boolean; all: boolean };

export async function pluginCommand(io: Io, args: string[], flags: PluginFlags | boolean): Promise<number> {
  const f: PluginFlags = typeof flags === "boolean" ? { yes: flags, all: false } : flags;
  const yes = f.yes;
  const [verb, arg] = args;
  const home = tehHome(io.env);
  if (verb === "list" || verb === undefined) return list(io, home);
  if (verb === "update") return update(io, home, arg, f);
  if (verb === "marketplace") return marketplace(io, home, args.slice(1));
  if (verb === "install") {
    if (!arg) {
      io.err(USAGE);
      return 2;
    }
    return install(io, home, arg, yes);
  }
  if (verb === "enable" || verb === "disable" || verb === "remove") {
    if (!arg) {
      io.err(USAGE);
      return 2;
    }
    const done = verb === "remove" ? removePlugin(home, arg) : setPluginEnabled(home, arg, verb === "enable");
    if (!done) {
      io.err(`teh: no installed plugin named ${arg}; \`teh plugin list\` lists them\n`);
      return 1;
    }
    io.out(
      verb === "remove"
        ? `Removed ${arg}.\n`
        : `${verb === "enable" ? "Enabled" : "Disabled"} ${arg}${verb === "enable" ? "" : "; its files stay, `teh plugin enable` brings it back"}.\n`,
    );
    return 0;
  }
  io.err(USAGE);
  return 2;
}

function counts(s: PluginSummary): string {
  const hooks = s.hooks.length;
  return [
    s.commands.length ? `${s.commands.length} command(s)` : "",
    s.skills.length ? `${s.skills.length} skill(s)` : "",
    s.agents.length ? `${s.agents.length} agent(s)` : "",
    hooks ? `${hooks} hook(s)` : "",
    s.mcpServers.length ? `${s.mcpServers.length} MCP server(s)` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

export function printSummary(
  io: Io,
  name: string,
  version: string | undefined,
  description: string | undefined,
  s: PluginSummary,
) {
  io.out(`Plugin ${name}${version ? ` ${version}` : ""}${description ? `: ${description}` : ""}\n`);
  const list = (label: string, items: string[]) =>
    items.length && io.out(`  ${label.padEnd(12)} ${items.join(", ")}\n`);
  list(
    "commands",
    s.commands.map((c) => `/${c}`),
  );
  list("skills", s.skills);
  list(
    "agents",
    s.agents.map((a) => `${a} (kept; used from a later release)`),
  );
  for (const h of s.hooks) io.out(`  hook         ${h.event.padEnd(20)} ${h.what}\n`);
  for (const m of s.mcpServers) io.out(`  MCP server   ${m.name.padEnd(20)} ${m.what}\n`);
  if (!counts(s)) io.out("  (nothing that teh loads)\n");
  for (const p of s.problems) io.out(`  problem      ${p}\n`);
}

const failure = (io: Io, what: string, e: unknown): number => {
  if (!(e instanceof InstallError)) throw e;
  io.err(`teh: ${what}: ${e.message}\n`);
  return 1;
};

// Shows what a prepared plugin contains and installs it if the person agrees (or --yes).
export async function confirmAndCommit(io: Io, home: string, prepared: PreparedPlugin, yes: boolean): Promise<number> {
  const { manifest, summary } = prepared;
  printSummary(io, manifest.name, manifest.version, manifest.description, summary);
  io.out(
    "A plugin is code: its hooks and MCP servers run on your machine with your rights, without asking, like your own.\n",
  );
  const ok = yes || (io.confirm ? await io.confirm(`Install ${manifest.name}?`) : false);
  if (!ok) {
    prepared.discard();
    if (io.confirm && !yes) io.err("Not installed.\n");
    else io.err(`teh: nothing installed: there is no terminal to ask on; review the above, then pass --yes\n`);
    return io.confirm && !yes ? 1 : 2;
  }
  const { replaced } = commitPlugin(prepared, home);
  io.out(
    `${replaced ? "Updated" : "Installed"} ${manifest.name} in ${home}/plugins/${manifest.name}. \`teh plugin list\` shows it.\n`,
  );
  return 0;
}

export const installOptions = (io: Io, home: string) => ({ tehHome: home, cwd: io.cwd, env: io.env });

async function install(io: Io, home: string, spec: string, yes: boolean): Promise<number> {
  let prepared: PreparedPlugin;
  try {
    prepared = await preparePlugin(spec, installOptions(io, home));
  } catch (e) {
    if (!(e instanceof PluginError)) throw e;
    io.err(`teh: cannot install ${spec}: ${e.message}\n`);
    return 1;
  }
  return confirmAndCommit(io, home, prepared, yes);
}

const shortSha = (s: string | undefined) => (s ? s.slice(0, 7) : "unknown");

async function update(io: Io, home: string, name: string | undefined, flags: PluginFlags): Promise<number> {
  const names = name ? [name] : Object.keys(readRegistry(home).plugins);
  if (!names.length) {
    io.out("No plugins installed.\n");
    return 0;
  }
  let code = 0;
  for (const n of names) {
    let u: Awaited<ReturnType<typeof preparePluginUpdate>>;
    try {
      u = await preparePluginUpdate(n, installOptions(io, home));
    } catch (e) {
      if (!(e instanceof PluginError)) throw e;
      io.err(`teh: cannot update ${n}: ${e.message}\n`);
      code = Math.max(code, 1);
      continue;
    }
    if (u.upToDate) {
      u.prepared.discard();
      io.out(`${n}: up to date (${shortSha(u.toSha)})\n`);
      continue;
    }
    const d = u.diff;
    const rows: [string, string[]][] = [
      ["commands", d.added.commands.map((c) => `+/${c}`).concat(d.removed.commands.map((c) => `-/${c}`))],
      ["skills", d.added.skills.map((c) => `+${c}`).concat(d.removed.skills.map((c) => `-${c}`))],
      ["agents", d.added.agents.map((c) => `+${c}`).concat(d.removed.agents.map((c) => `-${c}`))],
      ["hooks", d.added.hooks.map((c) => `+${c}`).concat(d.removed.hooks.map((c) => `-${c}`))],
      ["MCP servers", d.added.mcpServers.map((c) => `+${c}`).concat(d.removed.mcpServers.map((c) => `-${c}`))],
    ];
    io.out(`${n}: ${u.fromSha || u.toSha ? `${shortSha(u.fromSha)} -> ${shortSha(u.toSha)}` : "update available"}\n`);
    const changed = rows.filter(([, v]) => v.length);
    for (const [label, v] of changed) io.out(`  ${label.padEnd(12)} ${v.join(", ")}\n`);
    if (!changed.length) io.out("  no change to commands, skills, hooks or MCP servers (other files changed)\n");
    if (d.codeChanged) {
      io.out("  This update adds a hook or MCP server command: new code that will run on your machine.\n");
      const ok = flags.yes || (io.confirm ? await io.confirm(`Update ${n}?`) : false);
      if (!ok) {
        u.prepared.discard();
        if (io.confirm && !flags.yes) {
          io.err(`${n}: not updated.\n`);
          code = Math.max(code, 1);
        } else {
          io.err(`teh: ${n} not updated: there is no terminal to ask on; review the above, then pass --yes\n`);
          code = 2;
        }
        continue;
      }
    }
    commitPlugin(u.prepared, home);
    io.out(`${n}: updated.\n`);
  }
  return code;
}

async function marketplace(io: Io, home: string, args: string[]): Promise<number> {
  const [verb, arg] = args;
  const usage = () => {
    io.err(USAGE);
    return 2;
  };
  const opts = () => ({
    tehHome: home,
    cwd: io.cwd,
    env: io.env,
    stagingParent: `${home}/.staging`,
    ...(io.env.HOME || io.env.USERPROFILE ? { home: (io.env.HOME || io.env.USERPROFILE) as string } : {}),
    githubBase: githubBase(io.env),
  });
  if (verb === "add") {
    if (!arg) return usage();
    try {
      const r = await addMarketplace(arg, opts());
      io.out(
        `${r.replaced ? "Updated" : "Added"} marketplace ${r.name} (${r.plugins} plugin(s)). Install from it with \`teh plugin install <plugin>\` or \`<plugin>@${r.name}\`.\n`,
      );
      for (const p of r.problems) io.err(`teh: warning: ${p}\n`);
      return 0;
    } catch (e) {
      return failure(io, `cannot add ${arg}`, e);
    }
  }
  if (verb === "update") {
    const all = readMarketplaces(home);
    const names = arg ? [arg] : Object.keys(all);
    let code = 0;
    for (const n of names) {
      const rec = all[n];
      if (!rec) {
        io.err(`teh: no marketplace named ${n}; \`teh plugin marketplace list\` lists them\n`);
        code = 1;
        continue;
      }
      try {
        const r = await addMarketplace({ ...rec.origin }, opts());
        io.out(`Updated marketplace ${r.name} (${r.plugins} plugin(s)).\n`);
      } catch (e) {
        code = failure(io, `cannot update ${n}`, e);
      }
    }
    return code;
  }
  if (verb === "remove") {
    if (!arg) return usage();
    if (!removeMarketplace(home, arg)) {
      io.err(`teh: no marketplace named ${arg}; \`teh plugin marketplace list\` lists them\n`);
      return 1;
    }
    io.out(`Removed marketplace ${arg}. Plugins already installed from it stay.\n`);
    return 0;
  }
  if (verb === "list" || verb === undefined) {
    const all = readMarketplaces(home);
    if (!Object.keys(all).length) {
      io.out("No marketplaces added. Add one with `teh plugin marketplace add <owner/repo | git-url | dir>`.\n");
      return 0;
    }
    for (const [name, rec] of Object.entries(all)) {
      let plugins: string[] = [];
      try {
        plugins = readMarketplaceAt(marketplaceCache(home, name), name).plugins.map((p) => p.name);
      } catch {}
      io.out(`  ${name.padEnd(24)} ${plugins.length} plugin(s)\n    from ${rec.source}\n`);
      if (plugins.length) io.out(`    ${plugins.join(", ")}\n`);
    }
    return 0;
  }
  return usage();
}

function list(io: Io, home: string): number {
  const { plugins, problem } = installedPlugins(home);
  if (!plugins.length) {
    io.out("No plugins installed. Install one with `teh plugin install <dir | git-url | name@marketplace>`.\n");
  }
  for (const p of plugins) {
    const parts = p.parts;
    const what = parts
      ? [
          parts.commandFiles.length ? `${parts.commandFiles.length} command(s)` : "",
          parts.skillFiles.length ? `${parts.skillFiles.length} skill(s)` : "",
          parts.agentFiles.length ? `${parts.agentFiles.length} agent(s)` : "",
          parts.hookSources.length ? "hooks" : "",
          parts.mcpSources.length ? "MCP servers" : "",
        ]
          .filter(Boolean)
          .join(", ")
      : "";
    io.out(
      `  ${p.name.padEnd(24)} ${(p.manifest?.version ?? "").padEnd(8)} ${(p.enabled ? "enabled" : "disabled").padEnd(9)} ${what}\n`,
    );
    io.out(`    from ${p.entry.source}\n`);
    for (const m of p.problems) io.out(`    problem: ${m}\n`);
  }
  if (problem) io.err(`teh: warning: ${problem}\n`);
  return 0;
}
