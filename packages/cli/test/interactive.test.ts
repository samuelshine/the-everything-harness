import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { posixShell, shellArgv } from "@everything-harness/core";
import {
  editorCommand,
  externalEditor,
  promptHistory,
  shellCommand,
  shellRunner,
  supportsHyperlinks,
} from "../src/interactive";

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "teh-cli-")));

test("prompt history is kept per project across runs", () => {
  const home = temp();
  const a = promptHistory(home, "/p/a");
  a.add("one");
  a.add("two");
  promptHistory(home, "/p/b").add("other project");
  expect(promptHistory(home, "/p/a").entries).toEqual(["one", "two"]);
  expect(readFileSync(join(home, "history.jsonl"), "utf8").split("\n").filter(Boolean)).toHaveLength(3);
});

// Windows runs these through bash (Git for Windows) like the Bash tool does; there is no /bin/sh.
const fwd = (p: string) => p.replaceAll("\\", "/");

test("! commands run in the person's shell and can be stopped", async () => {
  const cwd = temp();
  const run = shellRunner(cwd, { ...process.env, SHELL: "/bin/sh" });
  const r = await run("echo out; echo err >&2; exit 3", new AbortController().signal);
  expect(r.output.replaceAll("\r\n", "\n")).toBe("out\nerr\n");
  expect(r.code).toBe(3);
  const abort = new AbortController();
  const started = Date.now();
  const slow = run("sleep 5", abort.signal);
  setTimeout(() => abort.abort(), 50);
  expect((await slow).code).toBeNull();
  // Stopped, not waited out: dash keeps `sleep` as a child of the shell, so the whole group must go.
  expect(Date.now() - started).toBeLessThan(3000);
});

test("stopping a ! command also stops what the shell started", async () => {
  const cwd = temp();
  const run = shellRunner(cwd, { ...process.env, SHELL: "/bin/sh" });
  const abort = new AbortController();
  const started = Date.now();
  const slow = run("sleep 5; echo never", abort.signal);
  setTimeout(() => abort.abort(), 50);
  const r = await slow;
  expect(r.output).not.toContain("never");
  expect(Date.now() - started).toBeLessThan(3000);
});

test("the ! shell is $SHELL on Unix and the Bash tool's shell on Windows", () => {
  expect(shellCommand("ls", { SHELL: "/bin/zsh" }, "darwin")).toEqual(["/bin/zsh", "-c", "ls"]);
  expect(shellCommand("ls", {}, "linux")).toEqual(["/bin/sh", "-c", "ls"]);
  expect(shellCommand("ls", { SHELL: "/usr/bin/bash" }, "win32")).toEqual(shellArgv("ls"));
});

test("Ctrl+G runs $EDITOR on a temporary file and returns what was saved", () => {
  const dir = temp();
  // A Bun script as the editor: the same on every platform, and no executable bit or shebang needed.
  const edit = join(dir, "ed.js");
  writeFileSync(
    edit,
    'const fs = require("node:fs");\nconst f = process.argv[2];\nfs.writeFileSync(f, "edited: " + fs.readFileSync(f, "utf8"));\n',
  );
  const fail = join(dir, "fail.js");
  writeFileSync(fail, "process.exit(1);\n");
  const bun = `"${fwd(process.execPath)}"`;
  const env = { ...process.env, VISUAL: "" };
  expect(externalEditor({ ...env, EDITOR: `${bun} ${fwd(edit)}` })?.("draft")).toBe("edited: draft");
  expect(externalEditor({ ...env, EDITOR: `${bun} ${fwd(fail)}` })?.("draft")).toBeUndefined();
  expect(externalEditor({})).toBeUndefined();
});

test("the editor command line uses a POSIX shell, or bash with forward slashes on Windows", () => {
  expect(editorCommand("code --wait", "/tmp/p.md", "darwin")).toEqual([
    "/bin/sh",
    "-c",
    'code --wait "$1"',
    "teh-editor",
    "/tmp/p.md",
  ]);
  if (posixShell()) {
    expect(editorCommand("vim", "C:\\Temp\\p.md", "win32")).toEqual([
      "bash",
      "-c",
      'vim "$1"',
      "teh-editor",
      "C:/Temp/p.md",
    ]);
  }
});

test("hyperlink support by terminal", () => {
  expect(supportsHyperlinks({ TERM_PROGRAM: "iTerm.app" })).toBe(true);
  expect(supportsHyperlinks({ TERM_PROGRAM: "Apple_Terminal" })).toBe(false);
  expect(supportsHyperlinks({ TERM_PROGRAM: "iTerm.app", TMUX: "1" })).toBe(false);
  expect(supportsHyperlinks({ TEH_HYPERLINKS: "1" })).toBe(true);
  expect(supportsHyperlinks({ KITTY_WINDOW_ID: "1", TEH_HYPERLINKS: "0" })).toBe(false);
});
