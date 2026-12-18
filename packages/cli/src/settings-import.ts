// `teh settings import [claude-code] [--yes] [--list]` (ADR-0009, ADR-0010).
//
// Copies the permission rules, the default mode and the hooks from another tool's user settings
// file into ~/.teh/settings.json, after showing exactly what will be added. Nothing else in that
// file is read past the point of parsing (env, apiKeyHelper, model, … are dropped in core), and
// hooks are code that will run, so every command, url and prompt is shown in full.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatRule,
  HARNESSES,
  hookKey,
  type ImportHook,
  importHookKey,
  parseHooks,
  parseRule,
  type RuleKind,
  readSettingsImport,
  setUserSetting,
  splitRuleList,
  tehHome,
} from "@everything-harness/core";
import type { Io } from "./cli";

export type SettingsImportFlags = { yes: boolean; list: boolean };

const USAGE = "teh: usage: teh settings import [claude-code] [--yes] [--list]\n";
const ALIASES: Record<string, string> = { claude: "claude-code", claudecode: "claude-code" };
const userHome = (io: Io) => io.env.HOME || io.env.USERPROFILE || "";

// What a hook runs, in full. Header values are never shown (they may hold tokens).
function describeHook(h: ImportHook): string {
  const raw = h.raw as { type?: string; command?: string; url?: string; prompt?: string; headers?: object };
  const at = `${h.event}${h.matcher ? `[${h.matcher}]` : ""}`.padEnd(24);
  if (raw.type === "http") {
    const names = raw.headers ? Object.keys(raw.headers) : [];
    return `${at} http POST ${raw.url}${names.length ? `  (headers sent: ${names.join(", ")}; values not shown)` : ""}`;
  }
  if (raw.type === "prompt") return `${at} prompt: ${raw.prompt}`;
  return `${at} command: ${raw.command}`;
}

type Existing = { rules: Record<RuleKind, Set<string>>; hooks: Set<string>; raw: Record<string, unknown> };

function readExisting(file: string): Existing | undefined {
  const out: Existing = {
    rules: { allow: new Set(), ask: new Set(), deny: new Set() },
    hooks: new Set(),
    raw: {},
  };
  if (!existsSync(file)) return out;
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  out.raw = data as Record<string, unknown>;
  const perms = (out.raw.permissions ?? {}) as Record<string, unknown>;
  for (const kind of ["allow", "ask", "deny"] as const) {
    const list = perms[kind];
    if (Array.isArray(list))
      for (const s of list)
        if (typeof s === "string")
          for (const piece of splitRuleList(s)) {
            const r = parseRule(piece);
            if (r) out.rules[kind].add(formatRule(r));
          }
  }
  const hooks = out.raw.hooks;
  if (hooks && typeof hooks === "object" && !Array.isArray(hooks))
    for (const [event, groups] of Object.entries(hooks as Record<string, unknown>))
      if (Array.isArray(groups))
        for (const g of groups as { matcher?: unknown; hooks?: unknown[] }[])
          for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
            const parsed = parseHooks({ [event]: [{ hooks: [h] }] }, file);
            const hook = Object.values(parsed.config)[0]?.[0]?.hooks[0];
            if (hook) {
              out.hooks.add(
                importHookKey(event, typeof g.matcher === "string" && g.matcher ? g.matcher : undefined, hookKey(hook)),
              );
            }
          }
  return out;
}

export async function settingsCommand(io: Io, args: string[], flags: SettingsImportFlags): Promise<number> {
  const [verb, ...rest] = args;
  if (verb !== "import") {
    io.err(USAGE);
    return 2;
  }
  const name = rest[0] ?? "claude-code";
  const id = ALIASES[name.toLowerCase()] ?? name.toLowerCase();
  const harness = HARNESSES.find((h) => h.id === id && h.settings);
  if (!harness) {
    io.err(
      `teh: cannot import settings from ${name}; known: ${HARNESSES.filter((h) => h.settings)
        .map((h) => h.id)
        .join(", ")}\n`,
    );
    return 2;
  }
  const found = readSettingsImport(harness, io.env, userHome(io));
  if (!found) {
    io.out(`No settings file found for ${harness.id}. Nothing to import.\n`);
    return flags.list ? 0 : 1;
  }
  const short =
    userHome(io) && found.path.startsWith(userHome(io)) ? `~${found.path.slice(userHome(io).length)}` : found.path;
  const home = tehHome(io.env);
  const file = join(home, "settings.json");
  const existing = readExisting(file);
  if (!existing) {
    io.err(`teh: ${file} is not a JSON object; fix it first. Nothing changed.\n`);
    return 1;
  }

  // What is new, and what is already there.
  const addRules: Record<RuleKind, string[]> = { allow: [], ask: [], deny: [] };
  const skippedRules: string[] = [];
  for (const kind of ["allow", "ask", "deny"] as const)
    for (const r of [...new Set(found.rules[kind])])
      (existing.rules[kind].has(r) ? skippedRules : addRules[kind]).push(r);
  const addHooks: ImportHook[] = [];
  let skippedHooks = 0;
  const seen = new Set(existing.hooks);
  for (const h of found.hooks) {
    const k = importHookKey(h.event, h.matcher, h.key);
    if (seen.has(k)) skippedHooks++;
    else {
      seen.add(k);
      addHooks.push(h);
    }
  }
  const existingMode = ((existing.raw.permissions ?? {}) as { defaultMode?: unknown }).defaultMode;
  const addMode = found.defaultMode && existingMode === undefined ? found.defaultMode : undefined;

  io.out(`From ${short} (only "permissions" and "hooks" are read; no other setting is copied):\n`);
  const nRules = addRules.allow.length + addRules.ask.length + addRules.deny.length;
  for (const kind of ["allow", "ask", "deny"] as const)
    for (const r of addRules[kind]) io.out(`  + ${kind.padEnd(5)} ${r}\n`);
  if (addMode) io.out(`  + default mode  ${addMode}\n`);
  if (addHooks.length) io.out("  Hooks are code that teh will run on your machine:\n");
  for (const h of addHooks) io.out(`  + hook  ${describeHook(h)}\n`);
  for (const p of found.problems) io.out(`  ! ${p}\n`);
  for (const u of found.unsupported) io.out(`  ! not imported: ${u}\n`);
  if (found.defaultMode && !addMode) io.out(`  = default mode ${found.defaultMode} not copied: you already set one\n`);
  const skipNote =
    skippedRules.length || skippedHooks
      ? ` (${skippedRules.length} rules and ${skippedHooks} hooks already present)`
      : "";
  if (!nRules && !addHooks.length && !addMode) {
    io.out(`Nothing new to add${skipNote}.\n`);
    return 0;
  }
  io.out(`Will add ${nRules} rules, ${addHooks.length} hooks to ${file}${skipNote}.\n`);
  if (flags.list) return 0;
  if (!flags.yes) {
    if (!io.confirm) {
      io.err("teh: nothing imported: there is no terminal to ask on; review the above, then pass --yes\n");
      return 2;
    }
    if (!(await io.confirm("Add these to your teh settings?"))) {
      io.out("Nothing imported.\n");
      return 1;
    }
  }

  // Merge into ~/.teh/settings.json, keeping everything else in it.
  const perms = (existing.raw.permissions ?? {}) as Record<string, unknown>;
  let ok = true;
  for (const kind of ["allow", "ask", "deny"] as const) {
    if (!addRules[kind].length) continue;
    const have = Array.isArray(perms[kind]) ? (perms[kind] as unknown[]) : [];
    ok = setUserSetting(home, `permissions.${kind}`, [...have, ...addRules[kind]]) && ok;
  }
  if (addMode) ok = setUserSetting(home, "permissions.defaultMode", addMode) && ok;
  if (addHooks.length) {
    const hooks = { ...((existing.raw.hooks ?? {}) as Record<string, unknown[]>) };
    for (const h of addHooks) {
      const groups = Array.isArray(hooks[h.event]) ? [...(hooks[h.event] as unknown[])] : [];
      const same = groups.findIndex(
        (g) =>
          ((g as { matcher?: string }).matcher || undefined) === h.matcher &&
          Array.isArray((g as { hooks?: unknown }).hooks),
      );
      if (same >= 0) {
        const g = groups[same] as { hooks: unknown[] };
        groups[same] = { ...g, hooks: [...g.hooks, h.raw] };
      } else groups.push({ ...(h.matcher ? { matcher: h.matcher } : {}), hooks: [h.raw] });
      hooks[h.event] = groups;
    }
    ok = setUserSetting(home, "hooks", hooks) && ok;
  }
  if (!ok) {
    io.err(`teh: could not write ${file}\n`);
    return 1;
  }
  io.out(
    `Added ${nRules} rules and ${addHooks.length} hooks to ${file}; skipped ${skippedRules.length + skippedHooks} already there.\n`,
  );
  return 0;
}
