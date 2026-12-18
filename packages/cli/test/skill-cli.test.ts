import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { call, fakeGithub, put, temp } from "./install-helpers";

const skillMd = (name: string, description = `Does ${name}.`, body = `Body of ${name}.`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

const reg = (home: string) => JSON.parse(readFileSync(join(home, "skills", "installed.json"), "utf8"));

describe("teh skill install, list, update, remove", () => {
  test("install, list marks where it came from, update re-fetches, remove deletes", async () => {
    const gh = fakeGithub();
    gh.repo("acme/human", { "SKILL.md": skillMd("human", "Rewrite prose.", "v1") });
    const home = temp();
    const opts = { env: gh.env, home };
    // One of the user's own, not installed by teh.
    put(home, "skills/mine/SKILL.md", skillMd("mine"));
    expect((await call(["skill", "install", "acme/human", "--yes"], opts)).code).toBe(0);

    const list = await call(["skill", "list"], opts);
    expect(list.out).toMatch(/human\s+user\s+from .*acme\/human\.git/);
    expect(list.out).toMatch(/mine\s+user\s+yours/);
    // `teh skills` is still the plain listing.
    expect((await call(["skills"], opts)).out).toContain("/human");

    expect((await call(["skill", "update", "human"], opts)).out).toContain("up to date");
    gh.repo("acme/human", { "SKILL.md": skillMd("human", "Rewrite prose.", "v2") });
    const up = await call(["skill", "update", "--all"], opts);
    expect(up.code).toBe(0);
    expect(up.out).toContain("human: updated");
    expect(readFileSync(join(home, "skills", "human", "SKILL.md"), "utf8")).toContain("v2");

    const rm = await call(["skill", "remove", "human"], opts);
    expect(rm.code).toBe(0);
    expect(existsSync(join(home, "skills", "human"))).toBe(false);
    expect(reg(home).skills.human).toBeUndefined();
    // Not ours to remove.
    expect((await call(["skill", "remove", "mine"], opts)).code).toBe(1);
    expect(existsSync(join(home, "skills", "mine"))).toBe(true);
  });

  test("an update that brings a new script asks again", async () => {
    const gh = fakeGithub();
    gh.repo("acme/pack", { "SKILL.md": skillMd("pack") });
    const home = temp();
    const opts = { env: gh.env, home };
    await call(["skill", "install", "acme/pack", "--yes"], opts);
    gh.repo("acme/pack", { "scripts/go.sh": "#!/bin/sh\necho go\n" });
    const r = await call(["skill", "update", "pack"], opts);
    expect(r.code).toBe(2);
    expect(r.out).toContain("scripts/go.sh");
    expect(existsSync(join(home, "skills", "pack", "scripts"))).toBe(false);
    expect((await call(["skill", "update", "pack"], { ...opts, confirm: false })).code).toBe(1);
    expect((await call(["skill", "update", "pack", "--yes"], opts)).code).toBe(0);
    expect(existsSync(join(home, "skills", "pack", "scripts", "go.sh"))).toBe(true);
  });

  test("a skill that was not installed this way is not overwritten without --force", async () => {
    const gh = fakeGithub();
    gh.repo("acme/human", { "SKILL.md": skillMd("human", "From GitHub.", "theirs") });
    const home = temp();
    put(home, "skills/human/SKILL.md", skillMd("human", "Mine.", "mine"));
    const r = await call(["skill", "install", "acme/human", "--yes"], { env: gh.env, home });
    expect(r.code).toBe(1);
    expect(r.out).toContain("was not installed by teh");
    expect(readFileSync(join(home, "skills", "human", "SKILL.md"), "utf8")).toContain("mine");
    const forced = await call(["skill", "install", "acme/human", "--yes", "--force"], { env: gh.env, home });
    expect(forced.code).toBe(0);
    expect(readFileSync(join(home, "skills", "human", "SKILL.md"), "utf8")).toContain("theirs");
    expect(reg(home).skills.human).toBeDefined();
  });

  test("--project installs into the project's .teh/skills with its own record", async () => {
    const gh = fakeGithub();
    gh.repo("acme/human", { "SKILL.md": skillMd("human") });
    const home = temp();
    const cwd = temp();
    const opts = { env: gh.env, home, cwd };
    expect((await call(["skill", "install", "acme/human", "--project", "--yes"], opts)).code).toBe(0);
    expect(existsSync(join(cwd, ".teh", "skills", "human", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, "skills", "human"))).toBe(false);
    expect(existsSync(join(cwd, ".teh", "skills", "installed.json"))).toBe(true);
    expect((await call(["skill", "list"], opts)).out).toMatch(/human\s+project\s+from/);
    expect((await call(["skill", "remove", "human", "--project"], opts)).code).toBe(0);
    expect(existsSync(join(cwd, ".teh", "skills", "human"))).toBe(false);
  });

  test("nothing but a repo with no skills is an error that says so", async () => {
    const gh = fakeGithub();
    gh.repo("acme/none", { "README.md": "x" });
    const r = await call(["skill", "install", "acme/none", "--yes"], { env: gh.env });
    expect(r.code).toBe(1);
    expect(r.err).toContain("no skills found");
  });
});

// A home with each harness's layout, plus files that must never be touched.
function fakeHome() {
  const home = temp();
  const w = (rel: string, text: string) => put(home, rel, text);
  // Claude Code
  w(".claude/skills/human/SKILL.md", skillMd("human", "Rewrite prose."));
  w(".claude/skills/human/scripts/clean.sh", "#!/bin/sh\n");
  w(".claude/commands/review.md", "---\ndescription: Review it\n---\nReview $ARGUMENTS\n");
  w(".claude/agents/planner.md", "---\nname: planner\ndescription: Plans\n---\nPlan.\n");
  // Codex
  w(".codex/prompts/Fix_Bug.md", "Fix the bug in $1\n");
  w(".codex/skills/codexskill/SKILL.md", skillMd("codexskill"));
  // OpenCode, singular and plural names
  w(".config/opencode/skill/ocskill/SKILL.md", skillMd("ocskill"));
  w(".config/opencode/skills/ocskill2/SKILL.md", skillMd("ocskill2"));
  w(".config/opencode/command/deploy.md", "Deploy it\n");
  w(".config/opencode/agents/helper.md", "---\ndescription: h\n---\nHelp\n");
  // Kilo Code, Cursor, the cross-tool folder
  w(".kilocode/skills/kilo/SKILL.md", skillMd("kilo"));
  w(".kilocode/workflows/flow.md", "A workflow\n");
  w(".cursor/skills/cur/SKILL.md", skillMd("cur"));
  w(".cursor/commands/cc.md", "Cursor command\n");
  w(".agents/skills/shared/SKILL.md", skillMd("shared"));
  // Gemini CLI: TOML commands, one namespaced by a folder
  w(".gemini/commands/plan.toml", 'description = "Plan work"\nprompt = "Plan {{args}} step by step."\n');
  w(".gemini/commands/git/commit.toml", 'prompt = "Write a commit message"\n');
  // Decoys: nothing here may be opened, listed or copied.
  const decoys = [
    ".claude/.credentials.json",
    ".claude/settings.json",
    ".claude/projects/p/session.jsonl",
    ".claude/history.jsonl",
    ".codex/auth.json",
    ".codex/config.toml",
    ".codex/sessions/2026/s.jsonl",
    ".config/opencode/auth.json",
    ".config/opencode/opencode.json",
    ".gemini/settings.json",
    ".gemini/oauth_creds.json",
    ".cursor/mcp.json",
    ".kilocode/settings.json",
  ];
  for (const d of decoys) w(d, "SECRET-TOKEN-123");
  return { home, decoys };
}

const importOpts = (home: string, extra: Record<string, string> = {}) => ({
  home,
  env: { TEH_HOME: join(home, ".teh"), ...extra },
});

const WATCHED = [
  "readFileSync",
  "readdirSync",
  "statSync",
  "lstatSync",
  "existsSync",
  "realpathSync",
  "copyFileSync",
  "openSync",
  "opendirSync",
  "readlinkSync",
] as const;

// Runs `fn` while recording every path any of those fs functions is given.
async function recordingPaths(fn: () => Promise<unknown>) {
  const seen: string[] = [];
  const live = WATCHED.map((name) => {
    const real = (fs as unknown as Record<string, (...a: unknown[]) => unknown>)[name] as (...a: unknown[]) => unknown;
    return spyOn(fs, name as "readFileSync").mockImplementation(((...args: unknown[]) => {
      if (typeof args[0] === "string") seen.push(args[0]);
      return real(...args);
    }) as never);
  });
  try {
    await fn();
  } finally {
    for (const s of live) s.mockRestore();
  }
  return seen;
}

const decoyNames =
  /(\.credentials\.json|settings\.json|auth\.json|config\.toml|opencode\.json|oauth_creds|history\.jsonl|session|\/projects|mcp\.json)/;

describe("teh skill import", () => {
  test("--list shows what each harness has and changes nothing", async () => {
    const { home } = fakeHome();
    const r = await call(["skill", "import", "--list"], importOpts(home));
    expect(r.code).toBe(0);
    const row = (id: string) => r.out.split("\n").find((l) => l.startsWith(id)) ?? "";
    expect(row("claude-code")).toMatch(/~[/\\]\.claude\s+1\s+1\s+1/);
    expect(row("codex")).toMatch(/~[/\\]\.codex\s+1\s+1\s+0/);
    expect(row("opencode")).toMatch(/\.config[/\\]opencode\s+2\s+1\s+1/);
    expect(row("kilo-code")).toMatch(/\s+1\s+1\s+0/);
    expect(row("gemini-cli")).toMatch(/\s+0\s+2\s+0/);
    expect(row("cursor")).toMatch(/\s+1\s+1\s+0/);
    expect(row("agents")).toMatch(/\s+1\s+0\s+0/);
    expect(existsSync(join(home, ".teh", "skills"))).toBe(false);
  });

  test("with no terminal it needs names or --all", async () => {
    const { home } = fakeHome();
    const r = await call(["skill", "import"], importOpts(home));
    expect(r.code).toBe(2);
    expect(r.err).toContain("--all");
    const noYes = await call(["skill", "import", "claude-code"], importOpts(home));
    expect(noYes.code).toBe(2);
    expect(noYes.out).toContain("scripts (code that can run): scripts/clean.sh");
    expect(existsSync(join(home, ".teh", "skills"))).toBe(false);
    expect((await call(["skill", "import", "vim", "--yes"], importOpts(home))).code).toBe(2);
  });

  test("imports the harnesses named; skills, commands, and the record; agents are left", async () => {
    const { home } = fakeHome();
    const r = await call(["skill", "import", "claude-code", "codex", "--yes"], importOpts(home));
    expect(r.code).toBe(0);
    const teh = join(home, ".teh");
    expect(readFileSync(join(teh, "skills", "human", "SKILL.md"), "utf8")).toContain("Rewrite prose");
    expect(existsSync(join(teh, "skills", "human", "scripts", "clean.sh"))).toBe(true);
    expect(existsSync(join(teh, "skills", "codexskill", "SKILL.md"))).toBe(true);
    expect(readFileSync(join(teh, "commands", "review.md"), "utf8")).toContain("Review $ARGUMENTS");
    // Codex prompt names are normalised.
    expect(existsSync(join(teh, "commands", "fix-bug.md"))).toBe(true);
    expect(existsSync(join(teh, "agents"))).toBe(false);
    expect(r.out).toContain("1 agent(s) are not imported");
    // Not asked for.
    expect(existsSync(join(teh, "skills", "ocskill"))).toBe(false);
    const rec = JSON.parse(readFileSync(join(teh, "skills", "installed.json"), "utf8"));
    expect(rec.skills.human.source).toBe("import:claude-code");
    expect(rec.commands["fix-bug"].source).toBe("import:codex");
    // They load: teh skills lists them, and teh skill list says where from.
    const skills = await call(["skills"], importOpts(home));
    expect(skills.out).toContain("/human");
    expect(skills.out).toContain("/review");
    expect((await call(["skill", "list"], importOpts(home))).out).toMatch(/human\s+user\s+from import:claude-code/);
  });

  test("--all covers every harness: OpenCode singular and plural folders, Kilo, Cursor, agents, Gemini TOML", async () => {
    const { home } = fakeHome();
    const r = await call(["skill", "import", "--all", "--yes"], importOpts(home));
    expect(r.code).toBe(0);
    const teh = join(home, ".teh");
    for (const s of ["human", "codexskill", "ocskill", "ocskill2", "kilo", "cur", "shared"])
      expect(existsSync(join(teh, "skills", s, "SKILL.md"))).toBe(true);
    for (const c of ["review", "fix-bug", "deploy", "flow", "cc", "plan", "git-commit"])
      expect(existsSync(join(teh, "commands", `${c}.md`))).toBe(true);
    // A Gemini TOML command becomes a Markdown command with {{args}} turned into $ARGUMENTS.
    const plan = readFileSync(join(teh, "commands", "plan.md"), "utf8");
    expect(plan).toContain('description: "Plan work"');
    expect(plan).toContain("Plan $ARGUMENTS step by step.");
    expect(readFileSync(join(teh, "commands", "git-commit.md"), "utf8")).toBe("Write a commit message\n");
    // None of the decoys came across, anywhere under teh's home.
    const copied = Bun.spawnSync(["grep", "-r", "SECRET-TOKEN-123", teh]);
    expect(copied.exitCode).toBe(1);
  });

  test("name clashes are skipped and reported; --force replaces", async () => {
    const { home } = fakeHome();
    put(join(home, ".teh"), "skills/human/SKILL.md", skillMd("human", "Mine.", "mine"));
    put(join(home, ".teh"), "commands/review.md", "my review\n");
    const r = await call(["skill", "import", "claude-code", "--yes"], importOpts(home));
    expect(r.out).toContain("skill human");
    expect(r.out).toContain("--force replaces it");
    expect(readFileSync(join(home, ".teh", "skills", "human", "SKILL.md"), "utf8")).toContain("mine");
    expect(readFileSync(join(home, ".teh", "commands", "review.md"), "utf8")).toBe("my review\n");
    expect(r.code).toBe(1);
    const f = await call(["skill", "import", "claude-code", "--yes", "--force"], importOpts(home));
    expect(f.code).toBe(0);
    expect(readFileSync(join(home, ".teh", "skills", "human", "SKILL.md"), "utf8")).toContain("Rewrite prose");
    expect(readFileSync(join(home, ".teh", "commands", "review.md"), "utf8")).toContain("Review $ARGUMENTS");
  });

  test("--link makes symlinks, so edits in the other tool show up", async () => {
    const { home } = fakeHome();
    const r = await call(["skill", "import", "claude-code", "gemini-cli", "--yes", "--link"], importOpts(home));
    expect(r.code).toBe(0);
    const dest = join(home, ".teh", "skills", "human");
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(realpathSync(dest)).toBe(realpathSync(join(home, ".claude", "skills", "human")));
    expect(lstatSync(join(home, ".teh", "commands", "review.md")).isSymbolicLink()).toBe(true);
    writeFileSync(join(home, ".claude", "skills", "human", "SKILL.md"), skillMd("human", "Edited."));
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain("Edited.");
    // TOML commands cannot be linked; they are converted copies.
    expect(lstatSync(join(home, ".teh", "commands", "plan.md")).isSymbolicLink()).toBe(false);
    expect((await call(["skill", "update", "human"], importOpts(home))).out).toContain("linked");
  });

  test("update re-copies from the original", async () => {
    const { home } = fakeHome();
    await call(["skill", "import", "claude-code", "gemini-cli", "--yes"], importOpts(home));
    expect((await call(["skill", "update", "--all"], importOpts(home))).out).toContain("up to date");
    writeFileSync(
      join(home, ".claude", "skills", "human", "SKILL.md"),
      skillMd("human", "Rewrite prose.", "edited body"),
    );
    writeFileSync(join(home, ".gemini", "commands", "plan.toml"), 'prompt = "New plan {{args}}"\n');
    const r = await call(["skill", "update", "--all"], importOpts(home));
    // The script in the skill is unchanged, so no question is needed.
    expect(r.code).toBe(0);
    expect(r.out).toContain("human: updated");
    expect(r.out).toContain("/plan: updated");
    expect(readFileSync(join(home, ".teh", "skills", "human", "SKILL.md"), "utf8")).toContain("edited body");
    expect(readFileSync(join(home, ".teh", "commands", "plan.md"), "utf8")).toBe("New plan $ARGUMENTS\n");
  });

  test("it opens only skill, command and agent files: never credentials, settings, sessions or history", async () => {
    const { home, decoys } = fakeHome();
    // Unreadable decoys, as a second guard: any attempt to read one would throw.
    const dirs = [".claude/projects", ".codex/sessions"];
    for (const d of decoys) chmodSync(join(home, d), 0o000);
    for (const d of dirs) chmodSync(join(home, d), 0o000);
    try {
      let code = -1;
      const seen = await recordingPaths(async () => {
        code = (await call(["skill", "import", "--all", "--yes"], importOpts(home))).code;
      });
      expect(code).toBe(0);
      // The spies saw the real skill reads, so a quiet result means something.
      expect(seen.some((p) => p.endsWith(join("human", "SKILL.md")))).toBe(true);
      const inHarnessHomes = seen.filter((p) => p.startsWith(home) && !p.startsWith(join(home, ".teh")));
      expect(inHarnessHomes.length).toBeGreaterThan(5);
      expect(inHarnessHomes.filter((p) => decoyNames.test(p))).toEqual([]);
      // --list only reads folders it was told to look in as well.
      const listed = await recordingPaths(async () => {
        await call(["skill", "import", "--list"], importOpts(home));
      });
      expect(listed.filter((p) => p.startsWith(home) && decoyNames.test(p))).toEqual([]);
    } finally {
      for (const d of dirs) chmodSync(join(home, d), 0o755);
      for (const d of decoys) chmodSync(join(home, d), 0o644);
    }
  });

  test("an env override moves a harness's folder (CODEX_HOME, CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME)", async () => {
    const home = temp();
    const other = temp();
    put(other, "claude/skills/s1/SKILL.md", skillMd("s1"));
    put(other, "codex/prompts/p1.md", "p1\n");
    put(other, "xdg/opencode/skill/s2/SKILL.md", skillMd("s2"));
    const r = await call(
      ["skill", "import", "--all", "--yes"],
      importOpts(home, {
        CLAUDE_CONFIG_DIR: join(other, "claude"),
        CODEX_HOME: join(other, "codex"),
        XDG_CONFIG_HOME: join(other, "xdg"),
      }),
    );
    expect(r.code).toBe(0);
    expect(existsSync(join(home, ".teh", "skills", "s1"))).toBe(true);
    expect(existsSync(join(home, ".teh", "skills", "s2"))).toBe(true);
    expect(existsSync(join(home, ".teh", "commands", "p1.md"))).toBe(true);
  });

  test("a symlink inside a skill that points outside the folder is not copied", async () => {
    const home = temp();
    put(home, ".claude/skills/leaky/SKILL.md", skillMd("leaky"));
    put(home, "outside/secret.txt", "SECRET-TOKEN-123");
    symlinkSync(join(home, "outside", "secret.txt"), join(home, ".claude", "skills", "leaky", "link.txt"));
    mkdirSync(join(home, ".claude", "skills", "leaky", "d"));
    const r = await call(["skill", "import", "claude-code", "--yes"], importOpts(home));
    expect(r.code).toBe(0);
    expect(existsSync(join(home, ".teh", "skills", "leaky", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".teh", "skills", "leaky", "link.txt"))).toBe(false);
  });

  test("~/.claude is no longer loaded automatically, but a project's .claude/ still is", async () => {
    const home = temp();
    const cwd = temp();
    put(home, ".claude/skills/userskill/SKILL.md", skillMd("userskill"));
    put(home, ".claude/commands/usercmd.md", "user\n");
    put(cwd, ".claude/skills/projskill/SKILL.md", skillMd("projskill"));
    put(cwd, ".claude/commands/projcmd.md", "proj\n");
    put(cwd, ".agents/skills/agentskill/SKILL.md", skillMd("agentskill"));
    mkdirSync(join(cwd, ".git"));
    const r = await call(["skills"], { home, cwd, env: { TEH_HOME: join(home, ".teh") } });
    expect(r.out).not.toContain("userskill");
    expect(r.out).not.toContain("usercmd");
    expect(r.out).toContain("projskill");
    expect(r.out).toContain("projcmd");
    expect(r.out).toContain("agentskill");
  });
});
