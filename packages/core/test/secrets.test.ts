import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "../src/auth/secrets";

test("the file store keeps names with a colon in a plain file on every OS", () => {
  const home = mkdtempSync(join(tmpdir(), "teh-secrets-"));
  const store = new FileStore(home);
  store.set("mcp:abc123", "tok");
  expect(readdirSync(join(home, "auth", "secrets"))).toEqual(["mcp%3Aabc123"]);
  expect(store.get("mcp:abc123")).toBe("tok");
  store.delete("mcp:abc123");
  expect(store.get("mcp:abc123")).toBeUndefined();
  expect(readdirSync(join(home, "auth", "secrets"))).toEqual([]);
});

test.skipIf(process.platform === "win32")(
  "a token saved under the old file name is still read and then replaced",
  () => {
    const home = mkdtempSync(join(tmpdir(), "teh-secrets-"));
    mkdirSync(join(home, "auth", "secrets"), { recursive: true });
    writeFileSync(join(home, "auth", "secrets", "mcp:old"), "legacy");
    const store = new FileStore(home);
    expect(store.get("mcp:old")).toBe("legacy");
    store.set("mcp:old", "new");
    expect(readdirSync(join(home, "auth", "secrets"))).toEqual(["mcp%3Aold"]);
    expect(store.get("mcp:old")).toBe("new");
  },
);
