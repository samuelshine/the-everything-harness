import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "@everything-harness/core";
import { call, put, temp } from "./install-helpers";

const SECRET = "sk-ant-FAKE-SECRET-123";
const KEYHELPER = "/usr/local/bin/print-my-token";

function fakeHome() {
  const home = temp();
  put(home, ".claude/settings.json", {
    env: { ANTHROPIC_API_KEY: SECRET },
    apiKeyHelper: KEYHELPER,
    model: "opus",
    permissions: {
      allow: ["Bash(npm test:*)", "Read"],
      ask: ["Bash(git push:*)"],
      deny: ["Read(~/.ssh/**)", "9bad("],
      defaultMode: "acceptEdits",
      additionalDirectories: ["/elsewhere"],
    },
    hooks: {
      PostToolUse: [
        {
          matcher: "Edit|Write",
          hooks: [
            { type: "command", command: "npx eslint --fix ." },
            { type: "http", url: "https://example.test/hook", headers: { Authorization: "Bearer HOOK-TOKEN-9" } },
          ],
        },
      ],
      Stop: [{ hooks: [{ type: "prompt", prompt: "Is the work done?" }] }],
    },
  });
  return home;
}

const opts = (home: string, extra: Record<string, unknown> = {}) => ({
  home,
  env: { TEH_HOME: join(home, ".teh") },
  ...extra,
});
const mine = (home: string) => {
  const f = join(home, ".teh", "settings.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : undefined;
};

describe("~/.claude/settings.json is not read on its own", () => {
  test("a deny rule and a hook there have no effect", () => {
    const home = fakeHome();
    const root = temp();
    const s = loadSettings(join(home, ".teh"), root, home);
    expect(s.user.deny).toEqual([]);
    expect(s.user.allow).toEqual([]);
    expect(s.hooks.user).toEqual({});
    expect(s.defaultMode).toEqual({});
    expect(s.files).toEqual([]);
  });

  test("teh hooks does not list them; the project's .claude/settings.json still counts", async () => {
    const home = fakeHome();
    const cwd = temp();
    expect((await call(["hooks"], opts(home, { cwd }))).out).toContain("No hooks configured");
    put(cwd, ".claude/settings.json", {
      hooks: { Stop: [{ hooks: [{ type: "command", command: "echo project-hook" }] }] },
    });
    const r = await call(["hooks"], opts(home, { cwd }));
    expect(r.out).toContain("Project hooks");
    expect(r.out).toContain("echo project-hook");
    expect(r.out).not.toContain("eslint");
  });
});

describe("teh settings import", () => {
  test("--list shows rules and every hook, never the secrets, and changes nothing", async () => {
    const home = fakeHome();
    const r = await call(["settings", "import", "claude-code", "--list"], opts(home));
    expect(r.code).toBe(0);
    for (const want of [
      "allow Bash(npm test:*)",
      "allow Read",
      "ask   Bash(git push:*)",
      "deny  Read(~/.ssh/**)",
      "default mode  acceptEdits",
      "command: npx eslint --fix .",
      "http POST https://example.test/hook",
      "prompt: Is the work done?",
      "PostToolUse[Edit|Write]",
      'cannot read the rule "9bad("',
      "additionalDirectories",
    ])
      expect(r.out).toContain(want);
    for (const secret of [SECRET, KEYHELPER, "HOOK-TOKEN-9", "opus", "ANTHROPIC_API_KEY", "apiKeyHelper"])
      expect(r.out + r.err).not.toContain(secret);
    expect(mine(home)).toBeUndefined();
  });

  test("with no terminal and no --yes it prints and changes nothing (exit 2)", async () => {
    const home = fakeHome();
    const r = await call(["settings", "import"], opts(home));
    expect(r.code).toBe(2);
    expect(r.out).toContain("command: npx eslint --fix .");
    expect(r.err).toContain("--yes");
    expect(mine(home)).toBeUndefined();
  });

  test("declining changes nothing", async () => {
    const home = fakeHome();
    const r = await call(["settings", "import"], opts(home, { confirm: false }));
    expect(r.code).toBe(1);
    expect(mine(home)).toBeUndefined();
  });

  test("--yes merges, keeps other keys, copies nothing else; a second import adds nothing", async () => {
    const home = fakeHome();
    put(home, ".teh/settings.json", {
      screen: "inline",
      permissions: { allow: ["Bash(npm test:*)", "Grep"] },
      hooks: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "echo mine" }] }] },
    });
    const r = await call(["settings", "import", "--yes"], opts(home));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Added 3 rules and 3 hooks");
    expect(r.out).toContain("1 already there");
    const m = mine(home);
    expect(m.screen).toBe("inline");
    expect(m.permissions.allow).toEqual(["Bash(npm test:*)", "Grep", "Read"]);
    expect(m.permissions.ask).toEqual(["Bash(git push:*)"]);
    expect(m.permissions.deny).toEqual(["Read(~/.ssh/**)"]);
    expect(m.permissions.defaultMode).toBe("acceptEdits");
    expect(m.permissions.additionalDirectories).toBeUndefined();
    expect(m.hooks.PostToolUse).toHaveLength(1);
    expect(m.hooks.PostToolUse[0].hooks.map((h: { command?: string; url?: string }) => h.command ?? h.url)).toEqual([
      "echo mine",
      "npx eslint --fix .",
      "https://example.test/hook",
    ]);
    expect(m.hooks.Stop[0].hooks[0].prompt).toBe("Is the work done?");
    const text = readFileSync(join(home, ".teh", "settings.json"), "utf8");
    for (const never of [SECRET, KEYHELPER, "opus", "env", "apiKeyHelper"]) expect(text).not.toContain(never);

    // They take effect from teh's own file now.
    const s = loadSettings(join(home, ".teh"), temp(), home);
    expect(s.user.deny.map((x) => x.tool)).toEqual(["Read"]);
    expect(s.hooks.user.Stop).toHaveLength(1);

    const again = await call(["settings", "import", "--yes"], opts(home));
    expect(again.code).toBe(0);
    expect(again.out).toContain("Nothing new to add");
    expect(mine(home)).toEqual(m);
  });

  test("honours CLAUDE_CONFIG_DIR; reports a missing file and unknown tools", async () => {
    const home = temp();
    const dir = temp();
    put(dir, "settings.json", { permissions: { allow: ["Glob"] } });
    const r = await call(
      ["settings", "import", "claude", "--yes"],
      opts(home, { env: { TEH_HOME: join(home, ".teh"), CLAUDE_CONFIG_DIR: dir } }),
    );
    expect(r.code).toBe(0);
    expect(mine(home).permissions.allow).toEqual(["Glob"]);
    expect((await call(["settings", "import", "--yes"], opts(temp()))).code).toBe(1);
    expect((await call(["settings", "import", "vim"], opts(home))).code).toBe(2);
    expect((await call(["settings"], opts(home))).code).toBe(2);
  });

  test("a broken teh settings file is left alone", async () => {
    const home = fakeHome();
    mkdirSync(join(home, ".teh"), { recursive: true });
    writeFileSync(join(home, ".teh", "settings.json"), "{ nope");
    const r = await call(["settings", "import", "--yes"], opts(home));
    expect(r.code).toBe(1);
    expect(readFileSync(join(home, ".teh", "settings.json"), "utf8")).toBe("{ nope");
  });

  test("never imports defaultMode bypassPermissions", async () => {
    const home = temp();
    put(home, ".claude/settings.json", { permissions: { allow: ["Glob"], defaultMode: "bypassPermissions" } });
    const r = await call(["settings", "import", "--yes"], opts(home));
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "not imported: permissions.defaultMode bypassPermissions: must be chosen in teh itself (--permission-mode or /config)",
    );
    expect(mine(home).permissions.defaultMode).toBeUndefined();
    expect(mine(home).permissions.allow).toEqual(["Glob"]);
  });
});
