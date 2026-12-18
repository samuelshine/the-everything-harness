import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { childSource, fetchSource, InstallError, parseSource } from "../src/source";
import { tempDir } from "./helpers";

const BASE = "https://github.com/";
const parse = (spec: string, cwd = "/nowhere", extra: Record<string, string> = {}) =>
  parseSource(spec, { cwd, githubBase: BASE, home: "/home/me", ...extra });

describe("parseSource", () => {
  const gh = (repo: string) => `https://github.com/${repo}.git`;
  const table: [string, unknown][] = [
    ["owner/repo", { kind: "git", url: gh("owner/repo") }],
    ["owner/repo#v1.2", { kind: "git", url: gh("owner/repo"), ref: "v1.2" }],
    ["owner/repo/sub/path", { kind: "git", url: gh("owner/repo"), subpath: "sub/path" }],
    ["owner/repo/sub/path#main", { kind: "git", url: gh("owner/repo"), subpath: "sub/path", ref: "main" }],
    ["github:owner/repo", { kind: "git", url: gh("owner/repo") }],
    ["github:owner/repo/skills/x#abc1234", { kind: "git", url: gh("owner/repo"), subpath: "skills/x", ref: "abc1234" }],
    ["https://github.com/owner/repo", { kind: "git", url: gh("owner/repo") }],
    ["https://github.com/owner/repo.git", { kind: "git", url: gh("owner/repo") }],
    ["https://github.com/owner/repo.git#dev", { kind: "git", url: gh("owner/repo"), ref: "dev" }],
    [
      "https://github.com/owner/repo/tree/main/skills/human",
      { kind: "git", url: gh("owner/repo"), ref: "main", subpath: "skills/human" },
    ],
    ["https://github.com/owner/repo/tree/v2", { kind: "git", url: gh("owner/repo"), ref: "v2" }],
    ["https://gitlab.com/o/r.git", { kind: "git", url: "https://gitlab.com/o/r.git" }],
    ["https://gitlab.com/o/r.git#v1", { kind: "git", url: "https://gitlab.com/o/r.git", ref: "v1" }],
    ["git@github.com:o/r.git", { kind: "git", url: "git@github.com:o/r.git" }],
    ["ssh://git@host/o/r", { kind: "git", url: "ssh://git@host/o/r" }],
    ["file:///tmp/r#x", { kind: "git", url: "file:///tmp/r", ref: "x" }],
  ];
  for (const [spec, want] of table) test(spec, () => expect(parse(spec)).toEqual(want as never));

  test("the github base is injectable, for owner/repo and github.com URLs alike", () => {
    expect(parse("o/r", "/", { githubBase: "file:///fake/" })).toEqual({ kind: "git", url: "file:///fake/o/r.git" });
    expect(parse("https://github.com/o/r", "/", { githubBase: "file:///fake/" })).toMatchObject({
      url: "file:///fake/o/r.git",
    });
  });

  test("local folders: a path that exists, or one that starts with ./ ../ / ~", () => {
    const dir = tempDir("src-");
    mkdirSync(join(dir, "owner", "repo"), { recursive: true });
    expect(parse(dir)).toEqual({ kind: "local", path: dir });
    expect(parse("./owner/repo", dir)).toEqual({ kind: "local", path: join(dir, "owner", "repo") });
    expect(() => parse("~/x", dir)).toThrow("no such folder");
  });

  test("an existing local path wins over owner/repo", () => {
    const dir = tempDir("src-");
    mkdirSync(join(dir, "owner", "repo"), { recursive: true });
    expect(parse("owner/repo", dir)).toEqual({ kind: "local", path: join(dir, "owner", "repo") });
    // ... and is shorthand again when there is no such folder.
    expect(parse("owner/repo", tempDir("elsewhere-"))).toMatchObject({ kind: "git" });
  });

  test("errors", () => {
    expect(() => parse("")).toThrow(InstallError);
    expect(() => parse("nonsense")).toThrow("not a folder");
    expect(() => parse("./missing", tempDir())).toThrow("no such folder");
    expect(() => parse("owner/repo/../x")).toThrow('".."');
    expect(() => parse("https://github.com/o/r/issues/3")).toThrow("/tree/");
  });
});

describe("childSource", () => {
  test("a folder inside a git or local source, never outside it", () => {
    expect(childSource({ kind: "git", url: "u", ref: "r", subpath: "a", sha: "x" }, "./b/c")).toEqual({
      kind: "git",
      url: "u",
      ref: "r",
      subpath: "a/b/c",
    });
    expect(childSource({ kind: "local", path: "/m" }, "./p")).toEqual({ kind: "local", path: resolve("/m", "p") });
    expect(childSource({ kind: "local", path: "/m" }, "../x")).toBeUndefined();
    expect(childSource({ kind: "local", path: "/m" }, "/etc")).toBeUndefined();
  });
});

describe("fetchSource", () => {
  const sh = (cwd: string, ...a: string[]) => {
    const r = Bun.spawnSync(["git", ...a], {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
    expect(r.exitCode).toBe(0);
    return r.stdout.toString().trim();
  };

  test("clones depth 1, records the SHA, honours a ref and a subpath, and can be discarded", async () => {
    const repo = tempDir("repo-");
    sh(repo, "init", "-q", "-b", "main");
    await Bun.write(join(repo, "sub", "a.txt"), "one");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "1");
    sh(repo, "tag", "v1");
    const first = sh(repo, "rev-parse", "HEAD");
    await Bun.write(join(repo, "sub", "a.txt"), "two");
    sh(repo, "commit", "-qam", "2");
    const second = sh(repo, "rev-parse", "HEAD");
    const opts = { stagingParent: tempDir("stage-"), env: { PATH: process.env.PATH } };
    const url = `file://${repo}`;

    const head = await fetchSource({ kind: "git", url, subpath: "sub" }, opts);
    expect(head.source).toMatchObject({ sha: second });
    expect(await Bun.file(join(head.dir, "a.txt")).text()).toBe("two");
    expect(await Bun.file(join(head.root, ".git", "HEAD")).exists()).toBe(false);
    head.discard();
    expect(await Bun.file(join(head.root, "sub", "a.txt")).exists()).toBe(false);

    const tagged = await fetchSource({ kind: "git", url, ref: "v1" }, opts);
    expect(tagged.source).toMatchObject({ sha: first });
    expect(await Bun.file(join(tagged.dir, "sub", "a.txt")).text()).toBe("one");
    tagged.discard();

    // A commit is neither branch nor tag; it is fetched by checking it out.
    const pinned = await fetchSource({ kind: "git", url, ref: first }, opts);
    expect(pinned.source).toMatchObject({ sha: first });
    pinned.discard();

    await expect(fetchSource({ kind: "git", url, subpath: "nope" }, opts)).rejects.toThrow("no folder nope");
    await expect(fetchSource({ kind: "git", url, ref: "no-such-ref" }, opts)).rejects.toThrow("git clone");
  });
});
