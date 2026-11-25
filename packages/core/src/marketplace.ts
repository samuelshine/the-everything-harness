// Plugin marketplaces (ADR-0026): a folder or repository with .claude-plugin/marketplace.json.
// Added marketplaces are recorded in <tehHome>/plugins/marketplaces.json, with a checkout of each
// in <tehHome>/plugins/.marketplaces/<name>/ (a dot in the name keeps it clear of plugin names).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  childSource,
  cleanSubpath,
  describeSource,
  type FetchOptions,
  fetchSource,
  GIT_URL,
  githubUrl,
  InstallError,
  isDir,
  type ParseOptions,
  parseSource,
  type Source,
} from "./source";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export type MarketplaceEntry = { name: string; source: string | Record<string, unknown>; description?: string };

export function parseMarketplace(raw: unknown): { name?: string; plugins: MarketplaceEntry[]; problems: string[] } {
  const problems: string[] = [];
  if (!isObject(raw) || !Array.isArray(raw.plugins)) return { plugins: [], problems: ['expected {"plugins": [...]}'] };
  const plugins: MarketplaceEntry[] = [];
  for (const p of raw.plugins as unknown[]) {
    if (isObject(p) && typeof p.name === "string" && (typeof p.source === "string" || isObject(p.source)))
      plugins.push({
        name: p.name,
        source: p.source,
        ...(typeof p.description === "string" ? { description: p.description } : {}),
      });
    else problems.push('each plugin needs a "name" and a "source"');
  }
  return { ...(typeof raw.name === "string" ? { name: raw.name } : {}), plugins, problems };
}

export const marketplaceFile = (root: string) => join(root, ".claude-plugin", "marketplace.json");

export function readMarketplaceAt(root: string, label: string) {
  const file = marketplaceFile(root);
  if (!existsSync(file)) throw new InstallError(`${label} has no .claude-plugin/marketplace.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new InstallError(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  return parseMarketplace(raw);
}

// Where a marketplace entry's plugin lives, resolved against the marketplace's own source.
export function entrySource(entry: MarketplaceEntry, market: Source, base: string): Source {
  const s = entry.source;
  if (typeof s === "string") {
    const child = childSource(market, s);
    if (!child)
      throw new InstallError(`marketplace entry ${entry.name}: source ${s} must be a path inside the marketplace`);
    if (child.kind === "local" && !isDir(child.path))
      throw new InstallError(`marketplace entry ${entry.name}: ${s} is not a folder`);
    return child;
  }
  const ref = typeof s.ref === "string" && s.ref ? { ref: s.ref } : {};
  const path = typeof s.path === "string" ? cleanSubpath(s.path) : "";
  if (path === undefined)
    throw new InstallError(`marketplace entry ${entry.name}: path must stay inside the repository`);
  const sub = path ? { subpath: path } : {};
  if (s.source === "github" && typeof s.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(s.repo))
    return { kind: "git", url: githubUrl(base, s.repo), ...ref, ...sub };
  if (
    (s.source === "url" || s.source === "git" || s.source === "git-subdir") &&
    typeof s.url === "string" &&
    GIT_URL.test(s.url)
  )
    return { kind: "git", url: s.url, ...ref, ...sub };
  throw new InstallError(
    `marketplace entry ${entry.name}: source must be a "./path", {"source": "github", "repo"} or {"source": "url", "url"}`,
  );
}

// --- Added marketplaces ---------------------------------------------------------------------

export type MarketplaceRecord = { source: string; origin: Source; addedAt: string };

const registryFile = (tehHome: string) => join(tehHome, "plugins", "marketplaces.json");
export const marketplaceCache = (tehHome: string, name: string) => join(tehHome, "plugins", ".marketplaces", name);

export function readMarketplaces(tehHome: string): Record<string, MarketplaceRecord> {
  try {
    const data = JSON.parse(readFileSync(registryFile(tehHome), "utf8")) as { marketplaces?: unknown };
    const out: Record<string, MarketplaceRecord> = {};
    if (isObject(data.marketplaces))
      for (const [name, v] of Object.entries(data.marketplaces))
        if (NAME.test(name) && isObject(v) && typeof v.source === "string" && isObject(v.origin))
          out[name] = {
            source: v.source,
            origin: v.origin as Source,
            addedAt: typeof v.addedAt === "string" ? v.addedAt : "",
          };
    return out;
  } catch {
    return {};
  }
}

function writeMarketplaces(tehHome: string, marketplaces: Record<string, MarketplaceRecord>) {
  mkdirSync(join(tehHome, "plugins"), { recursive: true });
  writeFileSync(registryFile(tehHome), `${JSON.stringify({ marketplaces }, null, 2)}\n`);
}

export type MarketplaceOptions = FetchOptions & ParseOptions & { tehHome: string };

export type OpenMarketplace = {
  name?: string;
  // The folder holding .claude-plugin/marketplace.json.
  root: string;
  origin: Source;
  label: string;
  plugins: MarketplaceEntry[];
  problems: string[];
  discard(): void;
};

// An added marketplace by name, or a source (folder, repository) read on the spot.
export async function openMarketplace(ref: string, opts: MarketplaceOptions): Promise<OpenMarketplace> {
  const added = readMarketplaces(opts.tehHome)[ref];
  if (added) {
    const root = marketplaceCache(opts.tehHome, ref);
    if (!isDir(root))
      throw new InstallError(
        `marketplace ${ref} has no local copy; run \`teh plugin marketplace add ${added.source}\` again`,
      );
    const m = readMarketplaceAt(root, ref);
    return { ...m, name: ref, root, origin: added.origin, label: ref, discard() {} };
  }
  const source = parseSource(ref, opts);
  const fetched = await fetchSource(source, opts);
  try {
    const m = readMarketplaceAt(fetched.dir, ref);
    return { ...m, root: fetched.dir, origin: fetched.source, label: describeSource(source), discard: fetched.discard };
  } catch (e) {
    fetched.discard();
    throw e;
  }
}

// Fetches a marketplace and keeps a copy; returns its name and how many plugins it lists.
export async function addMarketplace(
  spec: string | Source,
  opts: MarketplaceOptions,
): Promise<{ name: string; plugins: number; replaced: boolean; problems: string[] }> {
  const source = typeof spec === "string" ? parseSource(spec, opts) : spec;
  if (typeof spec !== "string" && spec.kind === "git") delete (source as { sha?: string }).sha;
  const fetched = await fetchSource(source, opts);
  try {
    const m = readMarketplaceAt(fetched.dir, describeSource(source));
    const name = m.name && NAME.test(m.name) ? m.name : undefined;
    if (!name)
      throw new InstallError(
        `${describeSource(source)}: marketplace.json needs a "name" of lowercase letters, digits and hyphens${m.name ? ` (got "${m.name}")` : ""}`,
      );
    const all = readMarketplaces(opts.tehHome);
    const dest = marketplaceCache(opts.tehHome, name);
    mkdirSync(join(opts.tehHome, "plugins", ".marketplaces"), { recursive: true });
    rmSync(dest, { recursive: true, force: true });
    renameSync(fetched.dir, dest);
    const replaced = !!all[name];
    all[name] = { source: describeSource(source), origin: fetched.source, addedAt: new Date().toISOString() };
    writeMarketplaces(opts.tehHome, all);
    return { name, plugins: m.plugins.length, replaced, problems: m.problems };
  } finally {
    fetched.discard();
  }
}

export function removeMarketplace(tehHome: string, name: string): boolean {
  const all = readMarketplaces(tehHome);
  if (!all[name]) return false;
  delete all[name];
  writeMarketplaces(tehHome, all);
  rmSync(marketplaceCache(tehHome, name), { recursive: true, force: true });
  return true;
}

// Plugins named `plugin` across the added marketplaces.
export function findInMarketplaces(
  tehHome: string,
  plugin: string,
): { marketplace: string; entry: MarketplaceEntry }[] {
  const found: { marketplace: string; entry: MarketplaceEntry }[] = [];
  for (const name of Object.keys(readMarketplaces(tehHome))) {
    try {
      const m = readMarketplaceAt(marketplaceCache(tehHome, name), name);
      for (const entry of m.plugins) if (entry.name === plugin) found.push({ marketplace: name, entry });
    } catch {}
  }
  return found;
}
