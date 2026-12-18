import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { call, put, temp } from "./install-helpers";

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("teh mcp add / add-json / remove", () => {
  test("a stdio server with -- command, args and -e, in user scope", async () => {
    const home = temp();
    const r = await call(
      ["mcp", "add", "-e", "TOKEN=abc", "-e", "X=1", "files", "--", "npx", "-y", "@x/files", "/tmp"],
      { home },
    );
    expect(r.code).toBe(0);
    expect(read(join(home, "mcp.json")).mcpServers.files).toEqual({
      command: "npx",
      args: ["-y", "@x/files", "/tmp"],
      env: { TOKEN: "abc", X: "1" },
    });
    // It may hold tokens, so it is not world-readable.
    // (Windows has no POSIX modes.)
    if (process.platform !== "win32") expect(statSync(join(home, "mcp.json")).mode & 0o077).toBe(0);
  });

  test("an http server from a URL, with -H headers; --transport is accepted", async () => {
    const home = temp();
    const r = await call(
      [
        "mcp",
        "add",
        "--transport",
        "http",
        "-H",
        `Authorization: Bearer $\{TOKEN}`,
        "-H",
        "X-A: b",
        "web",
        "https://mcp.example.com/mcp",
      ],
      { home },
    );
    expect(r.code).toBe(0);
    expect(read(join(home, "mcp.json")).mcpServers.web).toEqual({
      type: "http",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: `Bearer $\{TOKEN}`, "X-A": "b" },
    });
    // A URL alone means http.
    await call(["mcp", "add", "plain", "https://x.example/mcp"], { home });
    expect(read(join(home, "mcp.json")).mcpServers.plain.type).toBe("http");
  });

  test("project scope writes .mcp.json, which still needs teh trust", async () => {
    const home = temp();
    const cwd = temp();
    const r = await call(["mcp", "add", "--scope", "project", "db", "--", "uvx", "mcp-db"], { home, cwd });
    expect(r.code).toBe(0);
    expect(read(join(cwd, ".mcp.json")).mcpServers.db.command).toBe("uvx");
    expect(existsSync(join(home, "mcp.json"))).toBe(false);
    expect(r.out).toContain("teh trust");
    const list = await call(["mcp"], { home, cwd });
    expect(list.out + list.err).toContain("teh trust");
  });

  test("add-json takes a whole server definition and keeps the file's other keys", async () => {
    const home = temp();
    put(home, "mcp.json", { other: 1, mcpServers: { keep: { command: "x" } } });
    const r = await call(["mcp", "add-json", "gh", '{"type":"http","url":"https://api.example.com/mcp"}'], { home });
    expect(r.code).toBe(0);
    const file = read(join(home, "mcp.json"));
    expect(file.other).toBe(1);
    expect(file.mcpServers.keep).toEqual({ command: "x" });
    expect(file.mcpServers.gh.url).toBe("https://api.example.com/mcp");
    expect((await call(["mcp", "add-json", "bad", "{nope"], { home })).code).toBe(2);
    expect((await call(["mcp", "add-json", "bad", '{"type":"http"}'], { home })).err).toContain("url");
  });

  test("remove by scope; both scopes need --scope; unknown names fail", async () => {
    const home = temp();
    const cwd = temp();
    await call(["mcp", "add", "a", "--", "x"], { home, cwd });
    await call(["mcp", "add", "a", "--scope", "project", "--", "y"], { home, cwd });
    const both = await call(["mcp", "remove", "a"], { home, cwd });
    expect(both.code).toBe(2);
    expect(both.err).toContain("both scopes");
    expect((await call(["mcp", "remove", "a", "--scope", "project"], { home, cwd })).code).toBe(0);
    expect(read(join(cwd, ".mcp.json")).mcpServers).toEqual({});
    expect(read(join(home, "mcp.json")).mcpServers.a).toBeDefined();
    // Only one left: no scope needed.
    expect((await call(["mcp", "remove", "a"], { home, cwd })).code).toBe(0);
    expect((await call(["mcp", "remove", "a"], { home, cwd })).code).toBe(1);
  });

  test("mistakes: existing name, bad scope, mixed -e/-H, sse, bad name", async () => {
    const home = temp();
    await call(["mcp", "add", "a", "--", "x"], { home });
    const dup = await call(["mcp", "add", "a", "--", "y"], { home });
    expect(dup.code).toBe(1);
    expect(dup.err).toContain("--force");
    expect((await call(["mcp", "add", "a", "--force", "--", "y"], { home })).code).toBe(0);
    expect(read(join(home, "mcp.json")).mcpServers.a.command).toBe("y");
    expect((await call(["mcp", "add", "--scope", "local", "b", "--", "x"], { home })).err).toContain("--scope");
    expect((await call(["mcp", "add", "-e", "A=1", "b", "https://x.example/mcp"], { home })).code).toBe(2);
    expect((await call(["mcp", "add", "-H", "A: b", "b", "--", "cmd"], { home })).code).toBe(2);
    expect((await call(["mcp", "add", "--transport", "sse", "b", "https://x.example/sse"], { home })).err).toContain(
      "SSE",
    );
    expect((await call(["mcp", "add", "bad name", "--", "x"], { home })).code).toBe(2);
  });

  test("a server added this way is the one `teh mcp` starts", async () => {
    const home = temp();
    const server = join(import.meta.dir, "..", "..", "core", "test", "fixtures", "mcp-server.ts");
    const add = await call(["mcp", "add", "fixture", "--", process.execPath, server], { home });
    expect(add.code).toBe(0);
    const r = await call(["mcp"], { home });
    expect(r.out).toContain("fixture");
    expect(r.out).toMatch(/\d+ tool\(s\)/);
  });
});
