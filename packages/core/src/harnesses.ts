// Other coding harnesses' skills, commands and agents, for `teh skill import` (ADR-0015).
//
// This is the ONE place that knows where other tools keep their things. It is the only code in
// teh that looks inside another harness's home folder, and it reads only the folders named in the
// table below: skill folders (SKILL.md), command files and agent files. It never opens or lists
// anything else there (auth.json, credentials, config.toml, sessions, history). The one other file is
// a settings file, for `teh settings import` only, and from that only "permissions" and "hooks".
// A missing folder is harmless, so paths marked "presence only" are the ones we could not check
// against the tool's own docs: if they exist they are read, if not nothing happens.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type HookConfig, hookKey, parseHooks } from "./hooks";
import { formatRule, PERMISSION_MODES, type PermissionMode, parseRule, splitRuleList } from "./permissions";
import { splitFrontmatter } from "./skills";

export type CommandDir = { dir: string; format: "md" | "toml" };

export type Harness = {
  id: string;
  name: string;
  // The harness's own folder: the first override variable that is set (joined with `sub`), else
  // <home>/<rel>.
  overrides: { env: string; sub?: string }[];
  rel: string;
  // Folders under it. Skills are folders holding SKILL.md; commands are one file each; agents are
  // Markdown with frontmatter.
  skills: string[];
  commands: CommandDir[];
  agents: string[];
  // Its settings file under the folder, for `teh settings import` (permissions and hooks only).
  settings?: string;
};

export const HARNESSES: Harness[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    overrides: [{ env: "CLAUDE_CONFIG_DIR" }],
    rel: ".claude",
    skills: ["skills"],
    commands: [{ dir: "commands", format: "md" }],
    agents: ["agents"],
    settings: "settings.json",
  },
  {
    id: "codex",
    name: "Codex",
    overrides: [{ env: "CODEX_HOME" }],
    rel: ".codex",
    skills: ["skills"],
    // Custom prompts are Codex's commands.
    commands: [{ dir: "prompts", format: "md" }],
    agents: [],
  },
  {
    id: "opencode",
    name: "OpenCode",
    overrides: [{ env: "OPENCODE_CONFIG_DIR" }, { env: "XDG_CONFIG_HOME", sub: "opencode" }],
    rel: join(".config", "opencode"),
    // Singular and plural folder names both occur.
    skills: ["skill", "skills"],
    commands: [
      { dir: "command", format: "md" },
      { dir: "commands", format: "md" },
    ],
    agents: ["agent", "agents"],
  },
  {
    id: "kilo-code",
    name: "Kilo Code",
    overrides: [],
    rel: ".kilocode",
    skills: ["skills"],
    // Workflows are Kilo Code's slash commands. Checked by presence only.
    commands: [{ dir: "workflows", format: "md" }],
    agents: [],
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    overrides: [],
    rel: ".gemini",
    // Checked by presence only: skills.
    skills: ["skills"],
    // Custom commands are TOML files with "prompt" and "description"; sub-folders namespace them.
    commands: [{ dir: "commands", format: "toml" }],
    agents: [],
  },
  {
    id: "cursor",
    name: "Cursor",
    overrides: [],
    rel: ".cursor",
    // Checked by presence only: skills and commands.
    skills: ["skills"],
    commands: [{ dir: "commands", format: "md" }],
    agents: [],
  },
  {
    id: "agents",
    name: "Agent Skills (cross-tool)",
    overrides: [],
    rel: ".agents",
    skills: ["skills"],
    commands: [],
    agents: [],
  },
];

export const harnessBase = (h: Harness, env: Record<string, string | undefined>, home: string): string => {
  for (const o of h.overrides) {
    const v = env[o.env];
    if (v) return o.sub ? join(v, o.sub) : v;
  }
  return join(home, h.rel);
};

export type ImportItem = {
  harness: string;
  kind: "skill" | "command" | "agent";
  // As teh will call it: lower-case letters, digits and hyphens.
  name: string;
  // The skill folder, or the command/agent file.
  path: string;
  format: "dir" | "md" | "toml";
  description?: string;
  // Why it cannot be imported, when it cannot.
  problem?: string;
};

export type HarnessScan = {
  harness: Harness;
  base: string;
  skills: ImportItem[];
  commands: ImportItem[];
  agents: ImportItem[];
};

const VALID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const tehName = (raw: string) => raw.toLowerCase().replace(/[_\s.]+/g, "-");

function entries(dir: string): { name: string; isDir: boolean; isFile: boolean }[] {
  try {
    return readdirSync(dir)
      .sort()
      .flatMap((name) => {
        try {
          const s = statSync(join(dir, name)); // follows links: a linked skill folder is the person's own
          return [{ name, isDir: s.isDirectory(), isFile: s.isFile() }];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function frontmatterOf(file: string): { meta: Record<string, unknown>; body: string } {
  try {
    const { meta, body } = splitFrontmatter(readFileSync(file, "utf8"));
    return { meta, body };
  } catch {
    return { meta: {}, body: "" };
  }
}

function firstLine(body: string): string {
  return (
    body
      .split("\n")
      .find((l) => l.trim() && !l.startsWith("#"))
      ?.trim() ?? ""
  );
}

function item(
  harness: string,
  kind: ImportItem["kind"],
  rawName: string,
  path: string,
  format: ImportItem["format"],
  description: string,
): ImportItem {
  const name = tehName(rawName);
  return {
    harness,
    kind,
    name,
    path,
    format,
    ...(description ? { description } : {}),
    ...(VALID.test(name)
      ? {}
      : { problem: `"${rawName}" is not a name teh can use (lower-case letters, digits, hyphens)` }),
  };
}

// Command files: <dir>/<name>.<ext>, and for TOML one level of sub-folders (git/commit.toml → git-commit).
function commandFiles(dir: string, ext: string, depth = 0): { name: string; path: string }[] {
  const out: { name: string; path: string }[] = [];
  for (const e of entries(dir)) {
    if (e.isFile && e.name.endsWith(ext)) out.push({ name: basename(e.name, ext), path: join(dir, e.name) });
    else if (e.isDir && ext === ".toml" && depth === 0)
      for (const f of commandFiles(join(dir, e.name), ext, 1)) out.push({ ...f, name: `${e.name}-${f.name}` });
  }
  return out;
}

export function scanHarness(h: Harness, env: Record<string, string | undefined>, home: string): HarnessScan {
  const base = harnessBase(h, env, home);
  const seen = new Set<string>();
  const once = (i: ImportItem) => {
    const key = `${i.kind}:${i.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const skills: ImportItem[] = [];
  for (const d of h.skills)
    for (const e of entries(join(base, d))) {
      const file = join(base, d, e.name, "SKILL.md");
      if (!e.isDir || !existsSync(file)) continue;
      const { meta, body } = frontmatterOf(file);
      const raw = typeof meta.name === "string" && meta.name ? meta.name : e.name;
      const description = typeof meta.description === "string" ? meta.description.trim() : firstLine(body);
      const it = item(h.id, "skill", raw, join(base, d, e.name), "dir", description);
      if (!description && !it.problem)
        it.problem = "it has no description, so the model would never know when to use it";
      if (once(it)) skills.push(it);
    }
  const commands: ImportItem[] = [];
  for (const c of h.commands)
    for (const f of commandFiles(join(base, c.dir), c.format === "toml" ? ".toml" : ".md")) {
      const description =
        c.format === "md"
          ? (() => {
              const { meta, body } = frontmatterOf(f.path);
              return typeof meta.description === "string" ? meta.description : firstLine(body);
            })()
          : (tomlCommand(f.path)?.description ?? "");
      const it = item(h.id, "command", f.name, f.path, c.format, description);
      if (c.format === "toml" && !tomlCommand(f.path)) it.problem = 'not a TOML file with a "prompt"';
      if (once(it)) commands.push(it);
    }
  const agents: ImportItem[] = [];
  for (const d of h.agents)
    for (const f of commandFiles(join(base, d), ".md")) {
      const { meta, body } = frontmatterOf(f.path);
      const description = typeof meta.description === "string" ? meta.description : firstLine(body);
      const it = item(h.id, "agent", f.name, f.path, "md", description);
      if (once(it)) agents.push(it);
    }
  return { harness: h, base, skills, commands, agents };
}

// The harnesses that have anything to import on this machine.
export function scanHarnesses(env: Record<string, string | undefined>, home: string): HarnessScan[] {
  return HARNESSES.map((h) => scanHarness(h, env, home)).filter(
    (s) => s.skills.length || s.commands.length || s.agents.length,
  );
}

// --- Gemini CLI commands ---------------------------------------------------------------------------

export function tomlCommand(file: string): { prompt: string; description: string } | undefined {
  try {
    const t = Bun.TOML.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof t.prompt !== "string" || !t.prompt.trim()) return undefined;
    return { prompt: t.prompt, description: typeof t.description === "string" ? t.description : "" };
  } catch {
    return undefined;
  }
}

// A Gemini command as a teh command: {{args}} becomes $ARGUMENTS; !{…} and @{…} stay as written.
export function tomlToMarkdown(prompt: string, description: string): string {
  const front = description ? `---\ndescription: ${JSON.stringify(description)}\n---\n\n` : "";
  return `${front}${prompt.replace(/\{\{\s*args\s*\}\}/g, "$ARGUMENTS").trim()}\n`;
}

// The Markdown a command item becomes in teh.
export function commandMarkdown(it: Pick<ImportItem, "path" | "format">): string | undefined {
  if (it.format === "toml") {
    const t = tomlCommand(it.path);
    return t ? tomlToMarkdown(t.prompt, t.description) : undefined;
  }
  try {
    return readFileSync(it.path, "utf8");
  } catch {
    return undefined;
  }
}

// --- Settings import (`teh settings import`, ADR-0009) --------------------------------------------------------------

export type RuleKind = "allow" | "ask" | "deny";
export type ImportHook = { event: string; matcher?: string; raw: Record<string, unknown>; key: string };
export type SettingsImport = {
  harness: Harness;
  path: string;
  // Rules as teh writes them, by kind. Specs teh cannot parse are in `problems`.
  rules: Record<RuleKind, string[]>;
  defaultMode?: PermissionMode;
  hooks: ImportHook[];
  // Names of keys left alone are never listed with values; only permissions.additionalDirectories is counted.
  unsupported: string[];
  problems: string[];
};

// The dedupe identity of a hook: event, matcher and what it runs.
export const importHookKey = (event: string, matcher: string | undefined, key: string) =>
  `${event}\u0000${matcher ?? ""}\u0000${key}`;

// Reads ONLY "permissions" (allow, ask, deny, defaultMode) and "hooks" from the harness's settings
// file. Every other key (env, apiKeyHelper, model, …) is dropped here and never leaves this function.
// Returns undefined when the harness has no settings file to import or it does not exist.
export function readSettingsImport(
  h: Harness,
  env: Record<string, string | undefined>,
  home: string,
): SettingsImport | undefined {
  if (!h.settings) return undefined;
  const path = join(harnessBase(h, env, home), h.settings);
  if (!existsSync(path)) return undefined;
  const out: SettingsImport = {
    harness: h,
    path,
    rules: { allow: [], ask: [], deny: [] },
    hooks: [],
    unsupported: [],
    problems: [],
  };
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    out.problems.push(`not valid JSON: ${(e as Error).message}`);
    return out;
  }
  const d = (data && typeof data === "object" ? data : {}) as { permissions?: unknown; hooks?: unknown };
  const perms = d.permissions && typeof d.permissions === "object" ? (d.permissions as Record<string, unknown>) : {};
  for (const kind of ["allow", "ask", "deny"] as const) {
    const list = perms[kind];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.some((r) => typeof r !== "string")) {
      out.problems.push(`permissions.${kind} must be a list of strings`);
      continue;
    }
    for (const spec of list as string[])
      for (const piece of splitRuleList(spec)) {
        const rule = parseRule(piece);
        if (rule) out.rules[kind].push(formatRule(rule));
        else out.problems.push(`permissions.${kind}: cannot read the rule "${piece}"; skipped`);
      }
  }
  const dm = perms.defaultMode;
  if (dm === "bypassPermissions")
    out.unsupported.push(
      "permissions.defaultMode bypassPermissions: must be chosen in teh itself (--permission-mode or /config)",
    );
  else if (typeof dm === "string" && (PERMISSION_MODES as string[]).includes(dm))
    out.defaultMode = dm as PermissionMode;
  else if (dm !== undefined) out.problems.push("permissions.defaultMode is not a mode teh knows; skipped");
  if (Array.isArray(perms.additionalDirectories) && perms.additionalDirectories.length)
    out.unsupported.push("permissions.additionalDirectories (teh has no such setting; use --add-dir)");
  if (d.hooks !== undefined) {
    if (!d.hooks || typeof d.hooks !== "object" || Array.isArray(d.hooks))
      out.problems.push("hooks must be an object keyed by event name");
    else
      for (const [event, groups] of Object.entries(d.hooks as Record<string, unknown>)) {
        if (!Array.isArray(groups)) {
          out.problems.push(`hooks.${event} must be a list of groups; skipped`);
          continue;
        }
        for (const g of groups as { matcher?: unknown; hooks?: unknown }[]) {
          if (!g || typeof g !== "object" || !Array.isArray(g.hooks)) {
            out.problems.push(`hooks.${event}: a group has no "hooks" list; skipped`);
            continue;
          }
          for (const raw of g.hooks as unknown[]) {
            const one = parseHooks(
              { [event]: [{ ...(g.matcher !== undefined ? { matcher: g.matcher } : {}), hooks: [raw] }] },
              path,
            );
            const hook = one.config[event as keyof HookConfig]?.[0]?.hooks[0];
            if (one.problems.length || !hook) {
              // Events teh does not have yet are silently ignored by the parser; report the rest.
              if (one.problems.length) out.problems.push(...one.problems.map((m) => `${m}; skipped`));
              continue;
            }
            out.hooks.push({
              event,
              ...(typeof g.matcher === "string" && g.matcher ? { matcher: g.matcher } : {}),
              raw: raw as Record<string, unknown>,
              key: hookKey(hook),
            });
          }
        }
      }
  }
  return out;
}
