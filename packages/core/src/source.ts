// Where an extension comes from (ADR-0026): one parser for every install command, and the
// fetch that turns a source into a staged folder. Fetching is always `git clone --depth 1`,
// so a private repository works with the person's own git credentials and no API token.
// Nothing here reads a terminal or process globals: the environment is passed in.
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, posix, resolve, sep } from "node:path";

export class InstallError extends Error {}

// A local folder, or a git repository with an optional branch/tag/commit and a folder inside it.
export type Source =
  | { kind: "local"; path: string }
  | { kind: "git"; url: string; ref?: string; subpath?: string; sha?: string };

export const DEFAULT_GITHUB_BASE = "https://github.com/";

// `owner/repo` is cloned from <base>owner/repo.git. Tests point TEH_GITHUB_BASE at a file:// folder.
export function githubBase(env: Record<string, string | undefined>): string {
  const base = env.TEH_GITHUB_BASE || DEFAULT_GITHUB_BASE;
  return base.endsWith("/") ? base : `${base}/`;
}

export const githubUrl = (base: string, repo: string) => `${base}${repo}.git`;

export const GIT_URL = /^(?:https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/|git@[^:\s]+:)/;

export const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export type ParseOptions = {
  cwd: string;
  // For "~"; the caller's HOME.
  home?: string;
  githubBase?: string;
};

const SEGMENT = /^[\w.-]+$/;

// A folder inside a repository: no "..", no absolute path. Returns the cleaned path, or "" for the root.
export function cleanSubpath(sub: string): string | undefined {
  const parts = sub.split(/[\\/]/).filter((p) => p && p !== ".");
  if (parts.some((p) => p === "..")) return undefined;
  return parts.join("/");
}

function withSub(base: Extract<Source, { kind: "git" }>, sub: string | undefined, ref: string | undefined): Source {
  const cleaned = sub ? cleanSubpath(sub) : "";
  if (cleaned === undefined) throw new InstallError(`${sub}: a path inside the repository may not use ".."`);
  return { ...base, ...(ref ? { ref } : {}), ...(cleaned ? { subpath: cleaned } : {}) };
}

// Every form `teh install`, `teh plugin install` and `teh skill install` accept:
//   owner/repo   owner/repo/sub/path   owner/repo#ref   owner/repo/sub/path#ref   github:owner/repo…
//   https://github.com/owner/repo[.git]   https://github.com/owner/repo/tree/<ref>/<sub/path>
//   any other git URL (https, ssh, git, file, git@host:path), optionally with #ref
//   a local folder: a path that exists, or one starting with ./ ../ / ~
// An existing local path wins over owner/repo.
export function parseSource(spec: string, opts: ParseOptions): Source {
  const s = spec.trim();
  if (!s) throw new InstallError("no source given");
  const base = opts.githubBase ?? DEFAULT_GITHUB_BASE;
  const looksLocal = /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|~(?:[\\/]|$)|[A-Za-z]:[\\/])/.test(s);
  const expanded = s.startsWith("~") && opts.home ? join(opts.home, s.slice(1)) : s;
  const abs = resolve(opts.cwd, expanded);
  const isUrl = GIT_URL.test(s) || s.startsWith("github:");
  if (looksLocal || (!isUrl && existsSync(abs))) {
    if (!isDir(abs)) throw new InstallError(`${spec}: no such folder`);
    return { kind: "local", path: abs };
  }
  const hash = s.indexOf("#");
  const ref = hash >= 0 ? s.slice(hash + 1) || undefined : undefined;
  const body = hash >= 0 ? s.slice(0, hash) : s;

  const web = body.match(/^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(\/.*)?$/);
  if (web?.[1] && web[2]) {
    const rest = (web[3] ?? "").replace(/\/+$/, "");
    const git = { kind: "git" as const, url: githubUrl(base, `${web[1]}/${web[2]}`) };
    if (!rest) return withSub(git, undefined, ref);
    const tree = rest.match(/^\/tree\/([^/]+)(?:\/(.*))?$/);
    if (!tree?.[1])
      throw new InstallError(`${spec}: only repository and /tree/<ref>/<path> GitHub URLs are understood`);
    return withSub(git, tree[2], ref ?? decodeURIComponent(tree[1]));
  }
  if (GIT_URL.test(body)) return { kind: "git", url: body, ...(ref ? { ref } : {}) };

  const short = body.replace(/^github:/, "");
  const m = short.match(/^([\w.-]+)\/([\w.-]+)(?:\/(.+))?$/);
  if (m?.[1] && m[2] && SEGMENT.test(m[1]) && m[1] !== "." && m[1] !== "..") {
    const repo = m[2].replace(/\.git$/, "");
    return withSub({ kind: "git", url: githubUrl(base, `${m[1]}/${repo}`) }, m[3], ref);
  }
  throw new InstallError(
    `${spec} is not a folder, a git URL, or owner/repo[/path][#ref]${body.includes("/") ? "" : " (a bare name is looked up in the marketplaces you added)"}`,
  );
}

export function describeSource(s: Source): string {
  return s.kind === "local" ? s.path : `${s.url}${s.ref ? `#${s.ref}` : ""}${s.subpath ? ` (in ${s.subpath})` : ""}`;
}

// A source for a folder inside another source: a marketplace entry "./plugins/fmt".
export function childSource(parent: Source, rel: string): Source | undefined {
  if (isAbsolute(rel)) return undefined;
  const sub = posix.normalize(rel.replace(/\\/g, "/"));
  if (sub === ".." || sub.startsWith("../")) return undefined;
  const clean = sub === "." ? "" : sub;
  if (parent.kind === "local") return { kind: "local", path: clean ? resolve(parent.path, clean) : parent.path };
  const joined = posix.join(parent.subpath ?? "", clean);
  const { sha: _sha, subpath: _sub, ...rest } = parent;
  return { ...rest, ...(joined && joined !== "." ? { subpath: joined } : {}) };
}

// --- Fetching ---------------------------------------------------------------------------------

export type GitRunner = (
  args: string[],
  env: Record<string, string | undefined>,
) => Promise<{ code: number; stderr: string; stdout?: string }>;

export const runGit: GitRunner = async (args, env) => {
  try {
    // core.autocrlf=false: files arrive as the repo has them on every OS, so a Windows
    // checkout does not turn them into CRLF and change their hashes.
    const p = Bun.spawn(["git", "-c", "core.autocrlf=false", ...args], {
      env: { ...env, GIT_TERMINAL_PROMPT: "0" } as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(p.stdout as ReadableStream).text(),
      new Response(p.stderr as ReadableStream).text(),
      p.exited,
    ]);
    return { code, stderr, stdout };
  } catch (e) {
    return { code: -1, stderr: `could not run git: ${(e as Error).message}` };
  }
};

export type FetchOptions = {
  // A folder on the same filesystem as where the result will be moved; a fresh one is made in it.
  stagingParent: string;
  env: Record<string, string | undefined>;
  // For tests; the default runs `git`.
  git?: GitRunner;
};

export type Fetched = {
  // The staging folder (a checkout without .git, or a copy of the local folder).
  root: string;
  // The folder the source points at: root, or the subpath inside it.
  dir: string;
  // What was fetched, with the commit SHA when git told us.
  source: Source;
  discard(): void;
};

// Puts the source's files in a fresh staging folder. The caller owns it (discard removes it).
export async function fetchSource(src: Source, opts: FetchOptions): Promise<Fetched> {
  mkdirSync(opts.stagingParent, { recursive: true });
  const root = mkdtempSync(join(opts.stagingParent, ".staging-"));
  const discard = () => rmSync(root, { recursive: true, force: true });
  try {
    let source = src;
    if (src.kind === "local") {
      if (!isDir(src.path)) throw new InstallError(`${src.path} is not a folder`);
      cpSync(src.path, root, { recursive: true, filter: (p) => !/(^|[\\/])\.git$/.test(p) });
    } else {
      const git = opts.git ?? runGit;
      const clone = (extra: string[]) =>
        git(["clone", "--depth", "1", "--quiet", ...extra, "--", src.url, root], opts.env);
      let r = await clone(src.ref ? ["--branch", src.ref] : []);
      if (r.code !== 0 && src.ref && /^[0-9a-f]{7,40}$/i.test(src.ref)) {
        // A commit is not a branch or tag: clone everything, then check it out.
        rmSync(root, { recursive: true, force: true });
        mkdirSync(root);
        r = await git(["clone", "--quiet", "--", src.url, root], opts.env);
        if (r.code === 0) r = await git(["-C", root, "checkout", "--quiet", src.ref], opts.env);
      }
      if (r.code !== 0)
        throw new InstallError(
          `git clone ${src.url}${src.ref ? ` (${src.ref})` : ""} failed: ${r.stderr.trim() || `exit ${r.code}`}`,
        );
      const head = await git(["-C", root, "rev-parse", "HEAD"], opts.env);
      const sha = head.code === 0 ? head.stdout?.trim() : undefined;
      if (sha && /^[0-9a-f]{7,64}$/.test(sha)) source = { ...src, sha };
      rmSync(join(root, ".git"), { recursive: true, force: true });
    }
    let dir = root;
    if (src.kind === "git" && src.subpath) {
      dir = resolve(root, src.subpath);
      if (dir !== root && !dir.startsWith(root + sep)) throw new InstallError(`${src.subpath} leaves the repository`);
      if (!isDir(dir)) throw new InstallError(`${src.url} has no folder ${src.subpath}`);
    }
    return { root, dir, source, discard };
  } catch (e) {
    discard();
    throw e;
  }
}
