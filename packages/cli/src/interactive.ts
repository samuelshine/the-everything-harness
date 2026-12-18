// What the interactive UI needs from the machine (ADR-0024): prompt history on disk, the
// person's shell for `!`, their editor for Ctrl+G, the clipboard for images, and terminal
// feature detection. Kept out of packages/tui so the UI stays testable without a real machine.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTree, posixShell, shellArgv } from "@everything-harness/core";

// --- Prompt history ----------------------------------------------------------------------
// ~/.teh/history.jsonl: one {project, text, at} per prompt, so Up and Ctrl+R reach prompts
// from earlier sessions in the same project, as in Claude Code.

const HISTORY_KEEP = 500;

export function promptHistory(home: string, project: string): { entries: string[]; add(text: string): void } {
  const file = join(home, "history.jsonl");
  const entries: string[] = [];
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as { project?: string; text?: string };
        if (e.project === project && typeof e.text === "string" && entries.at(-1) !== e.text) entries.push(e.text);
      } catch {}
    }
  }
  return {
    entries: entries.slice(-HISTORY_KEEP),
    add(text: string) {
      try {
        mkdirSync(home, { recursive: true });
        appendFileSync(file, `${JSON.stringify({ project, text, at: new Date().toISOString() })}\n`, { mode: 0o600 });
      } catch {}
    },
  };
}

// --- `!` commands ------------------------------------------------------------------------
// The person typed the command, so it runs as they would run it: their shell, no sandbox and
// no approval, as in Claude Code's bash mode. On Windows, $SHELL (often a Git Bash path) is not
// trusted: the command goes to bash if installed, else cmd.exe, the same as the Bash tool.
export function shellCommand(command: string, env: Record<string, string | undefined>, platform = process.platform) {
  if (platform === "win32") return shellArgv(command);
  return [env.SHELL || "/bin/sh", "-c", command];
}

export function shellRunner(cwd: string, env: Record<string, string | undefined>) {
  return async (command: string, signal: AbortSignal): Promise<{ output: string; code: number | null }> => {
    const proc = Bun.spawn(shellCommand(command, env), {
      cwd,
      env: env as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // Its own process group, so stopping it also stops what it started.
      detached: process.platform !== "win32",
    });
    let stopped = false;
    const stop = () => {
      stopped = true;
      killTree(proc);
    };
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    const chunks = { out: "", err: "" };
    const drained = Promise.all([
      drain(proc.stdout, (t) => (chunks.out += t)),
      drain(proc.stderr, (t) => (chunks.err += t)),
    ]);
    const code = await proc.exited;
    // A stopped command's grandchildren can outlive the kill and hold the pipes open (Windows:
    // Git's bash.exe is a launcher), so after a stop the output gets a moment, not forever.
    await (stopped ? Promise.race([drained, Bun.sleep(250)]) : drained);
    signal.removeEventListener("abort", stop);
    // A stop reports no exit code; on Windows taskkill /F leaves exit code 1 and no signal.
    return { output: chunks.out + chunks.err, code: stopped || proc.signalCode ? null : code };
  };
}

async function drain(stream: ReadableStream<Uint8Array>, add: (text: string) => void) {
  const decoder = new TextDecoder();
  for await (const chunk of stream) add(decoder.decode(chunk, { stream: true }));
  add(decoder.decode());
}

// --- Ctrl+G ------------------------------------------------------------------------------
// The editor command line: through the shell, so EDITOR="code --wait" works. The file is passed
// as $1, never spliced into the text. Windows has /bin/sh only under WSL, so there it is bash
// when installed (with forward slashes, which its quoting keeps intact) and cmd.exe otherwise.
export function editorCommand(editor: string, file: string, platform = process.platform): string[] {
  if (platform !== "win32") return ["/bin/sh", "-c", `${editor} "$1"`, "teh-editor", file];
  if (posixShell()) return ["bash", "-c", `${editor} "$1"`, "teh-editor", file.replaceAll("\\", "/")];
  return shellArgv(`${editor} "${file}"`);
}

// $VISUAL or $EDITOR edits the prompt in a temporary file. Returns the text, or undefined when
// no editor is set or it failed.
export function externalEditor(env: Record<string, string | undefined>) {
  const editor = env.VISUAL || env.EDITOR;
  if (!editor) return undefined;
  return (text: string): string | undefined => {
    const dir = join(tmpdir(), `teh-prompt-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "prompt.md");
    writeFileSync(file, text);
    try {
      // Through the shell, so EDITOR="code --wait" works; the file is passed as $1, unquoted text never.
      const r = Bun.spawnSync(editorCommand(editor, file), {
        stdio: ["inherit", "inherit", "inherit"],
        env: env as Record<string, string>,
      });
      return r.exitCode === 0 ? readFileSync(file, "utf8") : undefined;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

// --- Ctrl+V ------------------------------------------------------------------------------
// Saves the clipboard's image as a PNG under ~/.teh/cache/pasted and returns its path.
export function clipboardImage(home: string, platform = process.platform) {
  return async (): Promise<string | undefined> => {
    const dir = join(home, "cache", "pasted");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
    const run = (cmd: string[]) => {
      try {
        return Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
      } catch {
        return undefined;
      }
    };
    if (platform === "darwin") {
      const r = run([
        "osascript",
        "-e",
        `set f to open for access POSIX file ${JSON.stringify(file)} with write permission`,
        "-e",
        "try",
        "-e",
        "write (the clipboard as «class PNGf») to f",
        "-e",
        "on error",
        "-e",
        "close access f",
        "-e",
        "error number -128",
        "-e",
        "end try",
        "-e",
        "close access f",
      ]);
      if (r?.exitCode !== 0) {
        rmSync(file, { force: true });
        return undefined;
      }
    } else {
      const r = run(["wl-paste", "--no-newline", "--type", "image/png"]) ?? undefined;
      const x = r?.exitCode === 0 ? r : run(["xclip", "-selection", "clipboard", "-t", "image/png", "-o"]);
      if (x?.exitCode !== 0 || !x.stdout.length) return undefined;
      writeFileSync(file, x.stdout);
    }
    return existsSync(file) && readFileSync(file).subarray(0, 4).toString("hex") === "89504e47" ? file : undefined;
  };
}

// --- Terminal features -------------------------------------------------------------------
// OSC 8 links in terminals known to show them. TEH_HYPERLINKS=1 or 0 overrides.
export function supportsHyperlinks(env: Record<string, string | undefined>): boolean {
  if (env.TEH_HYPERLINKS === "1") return true;
  if (env.TEH_HYPERLINKS === "0") return false;
  if (env.TMUX || env.STY) return false;
  const program = env.TERM_PROGRAM ?? "";
  if (["iTerm.app", "WezTerm", "vscode", "ghostty", "Hyper", "rio"].includes(program)) return true;
  if (env.WT_SESSION || env.KITTY_WINDOW_ID || env.KONSOLE_VERSION) return true;
  if (Number(env.VTE_VERSION ?? 0) >= 5000) return true;
  return /^(xterm-kitty|xterm-ghostty|alacritty|foot)/.test(env.TERM ?? "");
}
