// Installing, updating, removing and importing skills (ADR-0015).
// Installed skills live in <tehHome>/skills/<name>/ (or <project>/.teh/skills/<name>/) and are
// recorded in installed.json next to them, with where they came from. Imported commands go to
// <tehHome>/commands/<name>.md and are recorded in the same file.
// Nothing here reads a terminal or process globals: the environment is passed in.
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { commandMarkdown, type ImportItem } from "./harnesses";
import { splitFrontmatter } from "./skills";
import { type FetchOptions, fetchSource, InstallError, isDir, type Source } from "./source";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type SkillScope = "user" | "project";
export type SkillOrigin = Source | { kind: "import"; harness: string; path: string; item: "skill" | "command" };

export type SkillRecord = {
  // Shown by `teh skill list`: the normalised source, or import:<harness>.
  source: string;
  origin: SkillOrigin;
  // The skill's folder inside the fetched source ("" for its root).
  path?: string;
  installedAt: string;
  // Fingerprint of what was installed, to tell whether an update changed anything.
  hash: string;
  // Imported with --link: the installed entry is a symlink, so it is always current.
  link?: boolean;
};

export type SkillRegistry = { skills: Record<string, SkillRecord>; commands: Record<string, SkillRecord> };

export const skillsDirFor = (tehHome: string, projectRoot: string, scope: SkillScope) =>
  scope === "user" ? join(tehHome, "skills") : join(projectRoot, ".teh", "skills");
export const commandsDirOf = (skillsDir: string) => join(dirname(skillsDir), "commands");
const registryFile = (skillsDir: string) => join(skillsDir, "installed.json");

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function readSkillRegistry(skillsDir: string): SkillRegistry {
  const reg: SkillRegistry = { skills: {}, commands: {} };
  try {
    const data = JSON.parse(readFileSync(registryFile(skillsDir), "utf8")) as Record<string, unknown>;
    for (const section of ["skills", "commands"] as const) {
      const block = data[section];
      if (!isObject(block)) continue;
      for (const [name, v] of Object.entries(block))
        if (isObject(v) && typeof v.source === "string" && isObject(v.origin) && typeof v.hash === "string")
          reg[section][name] = {
            source: v.source,
            origin: v.origin as SkillOrigin,
            ...(typeof v.path === "string" ? { path: v.path } : {}),
            installedAt: typeof v.installedAt === "string" ? v.installedAt : "",
            hash: v.hash,
            ...(v.link === true ? { link: true } : {}),
          };
    }
  } catch {}
  return reg;
}

function writeSkillRegistry(skillsDir: string, reg: SkillRegistry) {
  mkdirSync(skillsDir, { recursive: true });
  writeFileSync(registryFile(skillsDir), `${JSON.stringify(reg, null, 2)}\n`);
}

// --- Files ------------------------------------------------------------------------------------------

const SCRIPT_EXT = /\.(sh|bash|zsh|fish|py|rb|pl|php|lua|js|mjs|cjs|ts|ps1|bat|cmd|exe)$/i;
const MAX_DEPTH = 12;

// Relative paths of the files in a folder. Symlinked folders are not followed, and a symlinked
// file counts only when it points inside the folder.
export function listTree(root: string): string[] {
  const out: string[] = [];
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return out;
  }
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    for (const name of readdirSync(dir).sort()) {
      if (name === ".git") continue;
      const p = join(dir, name);
      const l = lstatSync(p);
      if (l.isSymbolicLink()) {
        try {
          const real = realpathSync(p);
          if ((real === realRoot || real.startsWith(realRoot + sep)) && statSync(real).isFile())
            out.push(relative(root, p).split(sep).join("/"));
        } catch {}
      } else if (l.isDirectory()) walk(p, depth + 1);
      else if (l.isFile()) out.push(relative(root, p).split(sep).join("/"));
    }
  };
  walk(root, 0);
  return out;
}

// Files that run: scripts by extension, executables, and anything under scripts/ or bin/.
export function scriptsIn(root: string, files = listTree(root)): string[] {
  return files.filter((f) => {
    if (SCRIPT_EXT.test(f) || /^(?:scripts|bin)\//.test(f)) return true;
    try {
      return (statSync(join(root, f)).mode & 0o111) !== 0;
    } catch {
      return false;
    }
  });
}

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function fileHashes(root: string, files = listTree(root)): Record<string, string> {
  return Object.fromEntries(files.map((f) => [f, sha(readFileSync(join(root, f)))]));
}

export function hashDir(root: string): string {
  return sha(
    Object.entries(fileHashes(root))
      .map(([f, h]) => `${f}\0${h}`)
      .join("\n"),
  );
}

function copyTree(src: string, dest: string) {
  for (const f of listTree(src)) {
    mkdirSync(join(dest, f, ".."), { recursive: true });
    copyFileSync(join(src, f), join(dest, f));
  }
  mkdirSync(dest, { recursive: true });
}

// --- Finding skills in a fetched folder -----------------------------------------------------------------

export type SkillCandidate = {
  name: string;
  dir: string;
  // Posix path of the folder inside the searched folder ("" when it is the folder itself).
  rel: string;
  description: string;
  files: string[];
  scripts: string[];
  allowedTools: string[];
  problems: string[];
};

export function inspectSkill(dir: string, rel: string, fallbackName: string): SkillCandidate {
  const problems: string[] = [];
  let meta: Record<string, unknown> = {};
  let body = "";
  try {
    const r = splitFrontmatter(readFileSync(join(dir, "SKILL.md"), "utf8"));
    meta = r.meta;
    body = r.body;
    if (r.error) problems.push(r.error);
  } catch (e) {
    problems.push(`cannot read SKILL.md: ${(e as Error).message}`);
  }
  const name = typeof meta.name === "string" && meta.name ? meta.name : fallbackName;
  if (!NAME.test(name)) problems.push(`name "${name}" must be lowercase letters, digits and hyphens (max 64)`);
  const description =
    typeof meta.description === "string"
      ? meta.description.trim()
      : (body
          .split("\n")
          .find((l) => l.trim() && !l.startsWith("#"))
          ?.trim() ?? "");
  if (!description) problems.push("a skill needs a description so the model knows when to use it");
  const allowed = meta["allowed-tools"];
  const allowedTools = Array.isArray(allowed) ? allowed.map(String) : typeof allowed === "string" ? [allowed] : [];
  const files = listTree(dir);
  return { name, dir, rel, description, files, scripts: scriptsIn(dir, files), allowedTools, problems };
}

const SKIP_DIRS = new Set([".git", "node_modules"]);

// SKILL.md folders in `dir`: the folder itself, else the ones in its skills/ folder, else any found
// up to 3 levels down. `fallbackName` names a skill that is the folder itself and has no name.
export function findSkills(dir: string, fallbackName: string): SkillCandidate[] {
  const hasSkill = (d: string) => existsSync(join(d, "SKILL.md"));
  const rel = (d: string) => relative(dir, d).split(sep).join("/");
  if (hasSkill(dir)) return [inspectSkill(dir, "", fallbackName)];
  const subdirs = (d: string) =>
    readdirSync(d)
      .sort()
      .filter((n) => !SKIP_DIRS.has(n) && !n.startsWith(".") && isDir(join(d, n)))
      .map((n) => join(d, n));
  const found: string[] = [];
  if (isDir(join(dir, "skills"))) for (const d of subdirs(join(dir, "skills"))) if (hasSkill(d)) found.push(d);
  if (!found.length) {
    const walk = (d: string, depth: number) => {
      for (const s of subdirs(d)) {
        if (hasSkill(s)) found.push(s);
        else if (depth < 3) walk(s, depth + 1);
      }
    };
    walk(dir, 1);
  }
  const names = new Set<string>();
  return found.map((d) => {
    const c = inspectSkill(d, rel(d), basename(d));
    if (names.has(c.name)) c.problems.push(`another skill here is also named ${c.name}`);
    names.add(c.name);
    return c;
  });
}

// --- Installing ---------------------------------------------------------------------------------------

// A skill folder of this name that teh did not put there is not overwritten without force.
export function skillClash(name: string, skillsDir: string, source: string): string | undefined {
  const dest = join(skillsDir, name);
  try {
    lstatSync(dest);
  } catch {
    return undefined;
  }
  const rec = readSkillRegistry(skillsDir).skills[name];
  if (!rec) return `${dest} exists and was not installed by teh`;
  if (rec.source !== source && rec.origin.kind === "import") return `${name} was imported from ${rec.source}`;
  return undefined;
}

export function installSkill(
  c: SkillCandidate,
  skillsDir: string,
  origin: SkillOrigin,
  source: string,
  opts: { link?: boolean } = {},
): { replaced: boolean } {
  const reg = readSkillRegistry(skillsDir);
  const dest = join(skillsDir, c.name);
  const replaced = !!reg.skills[c.name];
  mkdirSync(skillsDir, { recursive: true });
  rmSync(dest, { recursive: true, force: true });
  // A junction on Windows: unlike a directory symlink it needs neither admin rights nor Developer Mode.
  if (opts.link) symlinkSync(c.dir, dest, process.platform === "win32" ? "junction" : "dir");
  else copyTree(c.dir, dest);
  reg.skills[c.name] = {
    source,
    origin,
    ...(c.rel ? { path: c.rel } : {}),
    installedAt: new Date().toISOString(),
    hash: hashDir(c.dir),
    ...(opts.link ? { link: true } : {}),
  };
  writeSkillRegistry(skillsDir, reg);
  return { replaced };
}

export function removeSkill(name: string, skillsDir: string, kind: "skill" | "command" = "skill"): boolean {
  const reg = readSkillRegistry(skillsDir);
  const section = kind === "skill" ? reg.skills : reg.commands;
  const rec = section[name];
  const target = kind === "skill" ? join(skillsDir, name) : join(commandsDirOf(skillsDir), `${name}.md`);
  if (!rec) return false;
  delete section[name];
  rmSync(target, { recursive: true, force: true });
  writeSkillRegistry(skillsDir, reg);
  return true;
}

export type InstalledSkill = {
  name: string;
  kind: "skill" | "command";
  scope: SkillScope;
  dir: string;
  description: string;
  record?: SkillRecord;
};

// What is in a scope's skills (and, for imports, commands) folder, with where each came from.
export function listInstalledSkills(skillsDir: string, scope: SkillScope): InstalledSkill[] {
  const reg = readSkillRegistry(skillsDir);
  const out: InstalledSkill[] = [];
  if (isDir(skillsDir))
    for (const n of readdirSync(skillsDir).sort()) {
      const dir = join(skillsDir, n);
      if (!existsSync(join(dir, "SKILL.md"))) continue;
      const c = inspectSkill(dir, "", n);
      out.push({
        name: n,
        kind: "skill",
        scope,
        dir,
        description: c.description,
        ...(reg.skills[n] ? { record: reg.skills[n] } : {}),
      });
    }
  for (const [n, record] of Object.entries(reg.commands))
    out.push({
      name: n,
      kind: "command",
      scope,
      dir: join(commandsDirOf(skillsDir), `${n}.md`),
      description: "",
      record,
    });
  return out;
}

// --- Updating --------------------------------------------------------------------------------------------

export type SkillUpdate = {
  name: string;
  kind: "skill" | "command";
  status: "up-to-date" | "changed" | "linked" | "problem";
  message?: string;
  // Scripts that are new or different: code that would run that the person has not seen.
  newScripts: string[];
  // The commit installed now and the one fetched, for git sources.
  fromSha?: string;
  toSha?: string;
  apply(): void;
  discard(): void;
};

const noop = () => {};

// Fetches a skill again from where it came from and compares it with the installed copy.
export async function prepareSkillUpdate(
  name: string,
  kind: "skill" | "command",
  skillsDir: string,
  opts: FetchOptions,
): Promise<SkillUpdate> {
  const reg = readSkillRegistry(skillsDir);
  const rec = (kind === "skill" ? reg.skills : reg.commands)[name];
  const base = { name, kind, newScripts: [], apply: noop, discard: noop };
  if (!rec)
    return { ...base, status: "problem", message: "not installed by `teh skill install` or `teh skill import`" };
  if (rec.link) return { ...base, status: "linked", message: "linked to its original, so it is always current" };
  const destFile = kind === "skill" ? join(skillsDir, name) : join(commandsDirOf(skillsDir), `${name}.md`);
  const origin = rec.origin;

  if (kind === "command") {
    if (origin.kind !== "import")
      return { ...base, status: "problem", message: "a command can only come from an import" };
    const md = commandMarkdown({ path: origin.path, format: origin.path.endsWith(".toml") ? "toml" : "md" });
    if (md === undefined) return { ...base, status: "problem", message: `${origin.path} is gone or unreadable` };
    if (sha(md) === rec.hash) return { ...base, status: "up-to-date" };
    return {
      ...base,
      status: "changed",
      apply() {
        mkdirSync(commandsDirOf(skillsDir), { recursive: true });
        writeFileSync(destFile, md);
        reg.commands[name] = { ...rec, installedAt: new Date().toISOString(), hash: sha(md) };
        writeSkillRegistry(skillsDir, reg);
      },
    };
  }

  let dir: string;
  let discard = noop;
  let toOrigin: SkillOrigin = origin;
  if (origin.kind === "import") {
    dir = origin.path;
    if (!existsSync(join(dir, "SKILL.md")))
      return { ...base, status: "problem", message: `${dir} is gone; nothing to update from` };
  } else {
    const { sha: _sha, ...fetchable } = origin as Source & { sha?: string };
    let fetched: Awaited<ReturnType<typeof fetchSource>>;
    try {
      fetched = await fetchSource(fetchable as Source, opts);
    } catch (e) {
      if (!(e instanceof InstallError)) throw e;
      return { ...base, status: "problem", message: e.message };
    }
    discard = fetched.discard;
    toOrigin = fetched.source;
    dir = rec.path ? join(fetched.dir, rec.path) : fetched.dir;
    if (!existsSync(join(dir, "SKILL.md"))) {
      discard();
      return { ...base, status: "problem", message: `the source no longer has a skill at ${rec.path || "its root"}` };
    }
  }
  const fromSha = origin.kind === "git" ? origin.sha : undefined;
  const toSha = toOrigin.kind === "git" ? toOrigin.sha : undefined;
  const shas = { ...(fromSha ? { fromSha } : {}), ...(toSha ? { toSha } : {}) };
  const hash = hashDir(dir);
  if (hash === rec.hash) {
    discard();
    return { ...base, ...shas, status: "up-to-date" };
  }
  const before = fileHashes(destFile);
  const after = fileHashes(dir);
  const newScripts = scriptsIn(dir, Object.keys(after)).filter((f) => before[f] !== after[f]);
  return {
    ...base,
    ...shas,
    status: "changed",
    newScripts,
    discard,
    apply() {
      rmSync(destFile, { recursive: true, force: true });
      copyTree(dir, destFile);
      reg.skills[name] = { ...rec, origin: toOrigin, installedAt: new Date().toISOString(), hash: hashDir(dir) };
      writeSkillRegistry(skillsDir, reg);
      discard();
    },
  };
}

// --- Importing from other harnesses --------------------------------------------------------------------------

export type ImportResult = {
  item: ImportItem;
  status: "imported" | "linked" | "skipped";
  reason?: string;
};

// Copies (or links) the chosen items into teh's own folders. The caller has already asked.
// Agents are reported as skipped: teh does not run them yet.
export function importItems(
  items: ImportItem[],
  opts: { tehHome: string; force?: boolean; link?: boolean },
): ImportResult[] {
  const skillsDir = join(opts.tehHome, "skills");
  const results: ImportResult[] = [];
  for (const it of items) {
    const source = `import:${it.harness}`;
    const skip = (reason: string) => results.push({ item: it, status: "skipped", reason });
    if (it.problem) {
      skip(it.problem);
      continue;
    }
    if (it.kind === "agent") {
      skip("teh does not run agents yet");
      continue;
    }
    if (it.kind === "skill") {
      const clash = skillClash(it.name, skillsDir, source);
      if (clash && !opts.force) {
        skip(`${clash}; --force replaces it`);
        continue;
      }
      const c = inspectSkill(it.path, "", it.name);
      const origin: SkillOrigin = { kind: "import", harness: it.harness, path: it.path, item: "skill" };
      installSkill({ ...c, name: it.name }, skillsDir, origin, source, opts.link ? { link: true } : {});
      results.push({ item: it, status: opts.link ? "linked" : "imported" });
      continue;
    }
    const dest = join(commandsDirOf(skillsDir), `${it.name}.md`);
    const reg = readSkillRegistry(skillsDir);
    const known = reg.commands[it.name];
    if (existsSync(dest) && !(known && known.source === source) && !opts.force) {
      skip(
        `${dest} exists${known ? ` (imported from ${known.source})` : " and was not imported by teh"}; --force replaces it`,
      );
      continue;
    }
    const md = commandMarkdown(it);
    if (md === undefined) {
      skip("cannot read it");
      continue;
    }
    mkdirSync(commandsDirOf(skillsDir), { recursive: true });
    rmSync(dest, { force: true });
    const link = !!opts.link && it.format === "md" && linkFile(it.path, dest);
    if (!link) writeFileSync(dest, md);
    reg.commands[it.name] = {
      source,
      origin: { kind: "import", harness: it.harness, path: it.path, item: "command" },
      installedAt: new Date().toISOString(),
      hash: sha(md),
      ...(link ? { link: true } : {}),
    };
    writeSkillRegistry(skillsDir, reg);
    results.push({ item: it, status: link ? "linked" : "imported" });
  }
  return results;
}

// A file symlink. Windows allows one only with admin rights or Developer Mode; without them the
// command is copied instead (and reported as imported, not linked).
function linkFile(target: string, dest: string): boolean {
  try {
    symlinkSync(target, dest, "file");
    return true;
  } catch (e) {
    if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") return false;
    throw e;
  }
}
