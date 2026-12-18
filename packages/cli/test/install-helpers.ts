import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { FakeProvider, type Provider } from "@everything-harness/core";
import { run } from "../src/cli";

export const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "teh-install-")));

export function put(root: string, rel: string, text: string | object) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), typeof text === "string" ? text : JSON.stringify(text));
}

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

export function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

// A fake GitHub: <base>/<owner>/<repo>.git is a local repository, so `owner/repo` works offline
// when TEH_GITHUB_BASE points at `file://<base>/`.
export function fakeGithub() {
  const base = temp();
  return {
    base,
    // pathToFileURL: `file://C:\\…` is not a URL git accepts on Windows.
    env: { TEH_GITHUB_BASE: `${pathToFileURL(base).href}/` },
    // Creates (or adds a commit to) owner/repo with these files; returns the commit SHA.
    repo(slug: string, files: Record<string, string | object>, opts: { tag?: string; message?: string } = {}) {
      const dir = join(base, `${slug}.git`);
      mkdirSync(dir, { recursive: true });
      if (!existsSync(join(dir, ".git"))) git(dir, "init", "-q", "-b", "main");
      for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", opts.message ?? "update");
      if (opts.tag) git(dir, "tag", opts.tag);
      return git(dir, "rev-parse", "HEAD");
    },
    dir: (slug: string) => join(base, `${slug}.git`),
  };
}

export type CallOpts = {
  home?: string;
  cwd?: string;
  confirm?: boolean;
  // Answers for io.ask, in order.
  ask?: string[];
  env?: Record<string, string>;
};

export async function call(argv: string[], opts: CallOpts = {}) {
  let out = "";
  let err = "";
  const home = opts.home ?? temp();
  const cwd = opts.cwd ?? temp();
  const answers = [...(opts.ask ?? [])];
  const asked: string[] = [];
  const code = await run(
    argv,
    {
      out: (s) => (out += s),
      err: (s) => (err += s),
      env: { TEH_HOME: home, HOME: home, PATH: process.env.PATH, TEH_SECRET_STORE: "file", ...opts.env },
      cwd,
      stdin: async () => undefined,
      ...(opts.confirm === undefined ? {} : { confirm: async () => opts.confirm as boolean }),
      ...(opts.ask
        ? {
            ask: async (q: string) => {
              asked.push(q);
              return answers.shift();
            },
          }
        : {}),
    },
    { provider: () => new FakeProvider([]) as Provider },
  );
  return { code, out, err, home, cwd, asked };
}
