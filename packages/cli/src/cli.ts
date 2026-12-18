// Argument parsing and dispatch, kept free of process globals so it can be tested.

import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type AgentEvent,
  builtinTools,
  type Checkpoint,
  CheckpointError,
  CheckpointStore,
  capabilities,
  capableModels,
  chooseModel,
  configuredCloudProviders,
  costUsd,
  countHooks,
  createProvider,
  DEFAULT_CACHE_RETENTION_DAYS,
  DEFAULT_CLEANUP_PERIOD_DAYS,
  DEFAULT_EMBED_MODEL,
  DEFAULT_STYLE,
  expandMcpPrompt,
  expandSkill,
  findProjectRoot,
  findSession,
  findStyle,
  formatUsd,
  HookRunner,
  isTrusted,
  knownModels,
  type LoadedSession,
  listFiles,
  listSessions,
  loadModelScores,
  loadSession,
  loadSettings,
  loadSkills,
  loadStyles,
  type ModelInfo,
  type OutputStyle,
  PERMISSION_MODES,
  type PermissionMode,
  type Provider,
  ProviderError,
  type ProviderSettings,
  parseModelRef,
  parseRule,
  parseSlash,
  pruneCaches,
  pruneSessions,
  type RestorePlan,
  ROUTER_MODES,
  type RouteResult,
  type RouterMode,
  readLedger,
  recordUsage,
  routeOf,
  runAgent,
  SessionLog,
  type Skill,
  SkillRouter,
  setProjectSetting,
  setTrusted,
  setUserSetting,
  similarNames,
  splitRuleList,
  summarise,
  TranscriptCache,
  tehHome,
  tracerFromEnv,
  triage,
  type Usage,
  VERSION,
} from "@everything-harness/core";
import { askTrust, type TerminalIo, TuiApp } from "@everything-harness/tui";
import { installCommand, skillCommand } from "./install";
import { clipboardImage, externalEditor, promptHistory, shellRunner, supportsHyperlinks } from "./interactive";
import { login, logout } from "./login";
import { mcpCommand, planMcp, splitDeferred, startMcp } from "./mcp";
import { printHooks, printPermissions, runPermissions, SANDBOX_MODES, type SandboxMode, trust } from "./permissions";
import { pluginCommand } from "./plugins";
import { applyRewind, planRewind, rewind } from "./rewind";
import { settingsCommand } from "./settings-import";

export type Io = {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Record<string, string | undefined>;
  cwd: string;
  // Piped stdin, or undefined when stdin is a terminal.
  stdin: () => Promise<string | undefined>;
  // Ask the person a yes/no question; undefined when there is no terminal to ask on.
  confirm?: (question: string) => Promise<boolean>;
  // Ask for a line of text; undefined when there is no terminal.
  ask?: (question: string) => Promise<string | undefined>;
  // The terminal for the interactive UI; undefined when stdin or stdout is not a terminal.
  terminal?: () => TerminalIo;
};

export type Deps = {
  provider?: (name: string) => Provider;
  // For `teh mcp login` in tests.
  mcp?: { fetch?: typeof fetch; openBrowser?: (url: string) => void };
};

export const USAGE = `Usage: teh [options] [prompt]
       teh -p [options] [prompt]
       teh models | teh login chatgpt | teh logout chatgpt
       teh rewind [point] | teh undo | teh sessions | teh checkpoints | teh restore <id>
       teh install <source> | teh skills | teh skill | teh styles | teh hooks | teh mcp | teh plugin
       teh permissions | teh trust

Start the interactive terminal UI (full screen), optionally with a first prompt. With -p, run
one prompt headlessly and print the result; the prompt can also be piped on stdin.

Options:
  -p, --print                   Run headlessly: one prompt, print the result, exit
  --inline                      Draw the interactive UI inline in the scrollback instead of full screen
  -c, --continue                Continue the most recent session started in this directory (without
                                it a new session starts). Its on-screen
                                transcript is cached for 3 days ("cacheRetentionDays" in
                                ~/.teh/settings.json); the conversation itself is kept after that
  -r, --resume <id>             Continue a session by id (or prefix); \`teh sessions\` lists them
  --model <provider:model>      Model to use, e.g. ollama:gemma4:e4b, anthropic:claude-sonnet-5-5,
                                openai:<model>, chatgpt:<model> or lmstudio:<model> (or set TEH_MODEL;
                                a resumed session keeps its model unless you pass one). Without it,
                                teh picks an installed local model to fit the task, else
                                anthropic:claude-opus-5-5 when ANTHROPIC_API_KEY is set
  --output-format <format>      text (default), json or stream-json
  --permission-mode <mode>      default (ask; denied when headless), acceptEdits, plan, bypassPermissions
  --allowedTools <rules...>     Allow without asking, e.g. "Edit" "Bash(npm test:*)" "Bash(git add *)"
  --disallowedTools <rules...>  Always deny, e.g. "Bash(git push:*)" "Read(.env)"
                                Rules can also go in .teh/settings.json or .claude/settings.json:
                                {"permissions": {"allow": [...], "ask": [...], "deny": [...]}}.
                                Read-only commands (ls, cat, grep, git status, …) never ask
  --add-dir <dir...>            Extra directories the agent may change
  --mcp-config <file|json...>   MCP servers to add, as a file or JSON in .mcp.json's format
                                (also read: .mcp.json once trusted, and ~/.teh/mcp.json)
  --strict-mcp-config           Use only the servers from --mcp-config
  --sandbox <mode>              auto (default): run shell commands in the OS sandbox when there is
                                one (macOS Seatbelt, Linux bubblewrap); on: refuse to run without
                                it; off: no sandbox (or set TEH_SANDBOX). Commands that ran without
                                asking get a read-only sandbox with no network
  --max-turns <n>               Stop after n model turns (default 50)
  --output-style <name>         How teh works and replies: default, explanatory, learning, or your
                                own from ~/.teh/output-styles or .claude/output-styles (or set
                                "outputStyle" in settings; a resumed session keeps its style)
  --skill-router <mode>         off (default), embed, or embed+confirm: suggest skills to the model
                                before it starts (or set TEH_SKILL_ROUTER). Uses nomic-embed-text
                                (TEH_SKILL_ROUTER_EMBED_MODEL) and, for confirm, a small model
                                set with TEH_SKILL_ROUTER_MODEL, e.g. ollama:qwen2.5:0.5b
  -y, --yes                     Go ahead without asking (rewind, undo, restore, install, update, import)
  --project                     install: put skills or MCP servers in this project (.teh/skills, .mcp.json)
  --force                       install/import/mcp add: replace something that is already there
  --all                         install a whole marketplace, update everything, import from every tool
  -v, --version                 Print the version
  -h, --help                    Show this help

Commands:
  models                        List models from Ollama and every configured provider
  usage [--days n]              Tokens and cost of past runs by day and model (default 30 days)
  login chatgpt                 Continue with ChatGPT: use your ChatGPT plan (opens a browser)
  logout chatgpt                Sign out of ChatGPT and revoke the sign-in
  rewind [point]                Go back to any step of the latest session: lists titled points,
                                then restores code, conversation or both
      --code-only               Restore files only
      --conversation-only       Restore the conversation only
      --session <id>            Rewind another session (see \`teh sessions\`)
  install <source>              Install from GitHub or a folder: a plugin, a marketplace, skills or an MCP
                                server, whichever it holds. <source> is owner/repo, owner/repo/path,
                                owner/repo#ref, a github.com or other git URL, or a folder (set
                                TEH_GITHUB_BASE to clone owner/repo from somewhere else). Shows what
                                it will install, including every command that would run, then asks (or --yes)
  skills                        List skills and commands; run one with teh -p "/name args"
  skill install <source>        Install skills (folders with SKILL.md) from a repo or folder
  skill list|update [name]|remove <name>
                                Skills installed by teh: where from, update from the source, remove
  skill import [tool…]          Copy your skills and commands from other tools (claude-code, codex,
                                opencode, kilo-code, gemini-cli, cursor, agents). --list shows what
                                is there; --link links instead of copying; reads only those files
  settings import [tool]        Copy permission rules and hooks from Claude Code's ~/.claude/settings.json
                                into ~/.teh/settings.json. Shows each rule and hook (hooks are code), then
                                asks (or --yes); --list only shows. Nothing else in that file is copied
  styles                        List output styles (--output-style <name>)
  hooks                         List hook commands from settings (Claude Code's "hooks" format)
  mcp                           Start the configured MCP servers and list their tools
  mcp add <name> <cmd|url>      Add an MCP server: teh mcp add [-s user|project] [-e K=V] [-H "K: v"] <name> -- npx -y <pkg>
  mcp add-json <name> '<json>'  Add a server from its JSON; mcp remove <name> removes one
  plugin install <source>       Install a plugin (Claude Code's layout): owner/repo[#ref], a folder, a
                                git URL, a bare name from an added marketplace, or name@marketplace;
                                shows what it contains first, then asks (or --yes)
  plugin update [name|--all]    Fetch the plugin again from where it came from; asks again if a hook
                                or MCP command is new
  plugin marketplace add|list|update|remove
                                Keep a list of marketplaces so plugins install by bare name
  plugin list|enable|disable|remove [name]
                                Manage installed plugins; their skills, commands, hooks and MCP
                                servers load like your own
  sessions                      List this project's sessions, newest first
  sessions rm <id>              Delete a session and its cached view (its checkpoints stay)
  checkpoints                   List file snapshots taken before each run changed anything
  permissions                   Show the permission rules in effect and where each comes from
  trust [--revoke]              Let this project's own allow rules, hooks, skill grants and .mcp.json apply
  undo                          Put files back as they were before the last run that changed them
  restore <id>                  Put files back to a checkpoint (undo a restore with the id it prints)
`;

const OUTPUT_FORMATS = ["text", "json", "stream-json"] as const;
type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export async function run(argv: string[], io: Io, deps: Deps = {}): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (e) {
    io.err(`teh: ${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values: v, positionals } = parsed;
  // Providers read "providers" and "modelOverrides" from the user's settings only (ADR-0002).
  const providerSettings = (): ProviderSettings => {
    const home = tehHome(io.env);
    const loaded = loadSettings(home, findProjectRoot(io.cwd), userHome(io));
    return {
      tehHome: home,
      ...(loaded.providers ? { providers: loaded.providers } : {}),
      ...(loaded.modelOverrides ? { overrides: loaded.modelOverrides } : {}),
    };
  };
  const makeProvider = deps.provider ?? ((name: string) => createProvider(name, io.env, providerSettings()));

  if (v.version) {
    io.out(`teh ${VERSION}\n`);
    return 0;
  }
  if (positionals[0] === "models") return listModels(io, makeProvider, providerSettings());
  if (positionals[0] === "usage") return printUsage(io, tehHome(io.env), Number(v.days ?? 30));
  if (positionals[0] === "login") return login(io, positionals[1], tehHome(io.env));
  if (positionals[0] === "logout") return logout(io, positionals[1], tehHome(io.env));
  if (positionals[0] === "checkpoints") return listCheckpoints(io);
  if (positionals[0] === "sessions" && positionals[1] === "rm") return removeSession(io, positionals[2]);
  if (positionals[0] === "sessions") return printSessions(io);
  if (positionals[0] === "skills" && positionals.length === 1) return printSkills(io);
  const installFlags = {
    yes: v.yes ?? false,
    project: v.project ?? false,
    force: v.force ?? false,
    all: v.all ?? false,
    list: v.list ?? false,
    link: v.link ?? false,
  };
  if (positionals[0] === "install") return installCommand(io, positionals[1], installFlags);
  if (positionals[0] === "skill" || positionals[0] === "skills")
    return skillCommand(io, positionals.slice(1), installFlags);
  if (positionals[0] === "settings")
    return settingsCommand(io, positionals.slice(1), { yes: installFlags.yes, list: installFlags.list });
  if (positionals[0] === "styles") return printStyles(io);
  if (positionals[0] === "hooks") return printHooks(io, userHome(io));
  if (positionals[0] === "mcp")
    return mcpCommand(io, positionals.slice(1), v["mcp-config"] ?? [], v["strict-mcp-config"] ?? false, deps.mcp, {
      ...(v.scope ? { scope: v.scope } : {}),
      ...(v.transport ? { transport: v.transport } : {}),
      env: v.env ?? [],
      header: v.header ?? [],
      force: v.force ?? false,
    });
  if (positionals[0] === "plugin" || positionals[0] === "plugins")
    return pluginCommand(io, positionals.slice(1), { yes: v.yes ?? false, all: v.all ?? false });
  if (positionals[0] === "trust") return trust(io, v.revoke ?? false, userHome(io));
  const sandboxMode = (v.sandbox ?? io.env.TEH_SANDBOX) as SandboxMode | undefined;
  if (sandboxMode !== undefined && !SANDBOX_MODES.includes(sandboxMode))
    return usageError(io, `--sandbox must be one of ${SANDBOX_MODES.join(", ")}`);
  if (positionals[0] === "permissions") {
    const root = findProjectRoot(io.cwd);
    return printPermissions(io, loadSkills(tehHome(io.env), root, userHome(io)).skills, userHome(io), sandboxMode);
  }
  if (positionals[0] === "rewind") {
    if (v["code-only"] && v["conversation-only"]) return usageError(io, "choose --code-only or --conversation-only");
    return rewind(io, {
      ...(positionals[1] ? { point: positionals[1] } : {}),
      ...(v["code-only"]
        ? { scope: "code" as const }
        : v["conversation-only"]
          ? { scope: "conversation" as const }
          : {}),
      ...(v.session ? { session: v.session } : {}),
      yes: v.yes ?? false,
    });
  }
  if (positionals[0] === "undo") return restore(io, undefined, v.yes ?? false);
  if (positionals[0] === "restore") {
    if (!positionals[1]) return usageError(io, "restore needs a checkpoint id; `teh checkpoints` lists them");
    return restore(io, positionals[1], v.yes ?? false);
  }
  const interactive = !v.print;
  if (v.help || (interactive && !io.terminal && positionals.length === 0)) {
    io.out(USAGE);
    return 0;
  }
  if (interactive && !io.terminal) {
    io.err("teh: the interactive UI needs a terminal; use -p to run headlessly\n");
    return 2;
  }

  const format = (v["output-format"] ?? "text") as OutputFormat;
  if (!OUTPUT_FORMATS.includes(format))
    return usageError(io, `--output-format must be one of ${OUTPUT_FORMATS.join(", ")}`);
  const flagMode = v["permission-mode"] as PermissionMode | undefined;
  if (flagMode !== undefined && !PERMISSION_MODES.includes(flagMode))
    return usageError(io, `--permission-mode must be one of ${PERMISSION_MODES.join(", ")}`);
  const maxTurns = v["max-turns"] === undefined ? 50 : Number(v["max-turns"]);
  if (!Number.isInteger(maxTurns) || maxTurns < 1) return usageError(io, "--max-turns must be a positive integer");

  const typed = positionals.join(" ").trim() || (interactive ? "" : ((await io.stdin())?.trim() ?? ""));
  if (!typed && !interactive) return usageError(io, "no prompt given");

  const root = findProjectRoot(io.cwd);
  // Each directory is its own project: sessions and their caches belong to the folder teh
  // was started in. Settings, skills and checkpoints still come from the repository root.
  const dir = resolve(io.cwd);
  const home = tehHome(io.env);
  const startSettings = loadSettings(home, root, userHome(io));
  // WebSearch's engine (ADR-0021); a Brave key comes only from the environment.
  const webSearch = startSettings.webSearch
    ? {
        ...startSettings.webSearch,
        ...(io.env.BRAVE_SEARCH_API_KEY ? { apiKey: io.env.BRAVE_SEARCH_API_KEY } : {}),
      }
    : undefined;
  // Cleanup (ADR-0004, ADR-0018): UI caches after a few idle days, whole sessions after
  // cleanupPeriodDays, and checkpoints only when checkpointRetentionDays is set.
  const cacheDays = startSettings.cacheRetentionDays ?? DEFAULT_CACHE_RETENTION_DAYS;
  pruneCaches(home, cacheDays);
  pruneSessions(home, startSettings.cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS);
  if (startSettings.checkpointRetentionDays) {
    const days = startSettings.checkpointRetentionDays;
    await pruneCheckpointsDaily(new CheckpointStore(home, root), days).catch((e) =>
      io.err(`teh: warning: could not prune old checkpoints: ${(e as Error).message}\n`),
    );
  }
  // Starting the UI in a folder for the first time asks whether to trust it (ADR-0018).
  const term = interactive && io.terminal ? io.terminal() : undefined;
  if (term && !isTrusted(home, root) && root !== userHome(io)) {
    const project = loadSettings(home, root, userHome(io));
    const hookCount = countHooks(project.hooks.project);
    const found = [
      project.project.allow.length ? `${project.project.allow.length} allow rule(s)` : "",
      hookCount ? `${hookCount} hook command(s)` : "",
      existsSync(join(root, ".mcp.json")) ? "an .mcp.json" : "",
    ].filter(Boolean);
    const answer = await askTrust(term, { folder: root, color: !io.env.NO_COLOR && io.env.TERM !== "dumb", found });
    if (answer === "quit") return 0;
    if (answer === "trust") setTrusted(home, root, true);
  }
  // The mode to start in: the flag, else permissions.defaultMode (ADR-0003). A project may
  // choose plan or default; acceptEdits only once the folder is trusted; bypass never.
  const trustedNow = isTrusted(home, root);
  const projectMode = startSettings.defaultMode.project;
  const projectModeOk =
    projectMode === "default" || projectMode === "plan" || (projectMode === "acceptEdits" && trustedNow);
  if (projectMode && !projectModeOk)
    io.err(
      `teh: warning: ignoring this project's permissions.defaultMode "${projectMode}" (${trustedNow ? "a project cannot bypass permissions" : "the folder is not trusted"})\n`,
    );
  const mode: PermissionMode =
    flagMode ?? (projectModeOk ? projectMode : undefined) ?? startSettings.defaultMode.user ?? "default";
  const loaded = loadSkills(home, root, userHome(io));
  for (const p of loaded.problems) io.err(`teh: warning: skipped ${p.path}: ${p.message}\n`);
  const perms = runPermissions(io, {
    mode,
    allowed: v.allowedTools ?? [],
    disallowed: v.disallowedTools ?? [],
    skills: loaded.skills,
    home: userHome(io),
    addDirs: v["add-dir"] ?? [],
    ...(sandboxMode ? { sandbox: sandboxMode } : {}),
  });
  if (perms.sandboxError) return usageError(io, `${perms.sandboxError}\n  fix: install it, or pass --sandbox off`);
  for (const w of perms.warnings) io.err(`teh: warning: ${w}\n`);
  const skills = perms.skills;
  // "/name args" runs a skill or command (ADR-0015).
  let prompt = typed;
  // The interactive UI handles "/name" itself.
  const slash = interactive ? undefined : parseSlash(typed);
  // "/mcp__<server>__<prompt>" is an MCP prompt, expanded once the servers are up (ADR-0025).
  const mcpSlash = slash?.name.startsWith("mcp__") ? slash : undefined;
  if (slash && !mcpSlash) {
    const skill = skills.find((s) => s.name === slash.name && s.userInvocable);
    if (!skill) {
      const near = similarNames(slash.name, skills);
      return usageError(
        io,
        `no skill or command named /${slash.name}${near.length ? `; did you mean ${near.map((n) => `/${n}`).join(", ")}?` : ""}\n  \`teh skills\` lists them`,
      );
    }
    prompt = expandSkill(skill, slash.args);
  }
  let resumed: LoadedSession | undefined;
  if (v.continue && v.resume) return usageError(io, "use either --continue or --resume, not both");
  if (v.continue) {
    const latest = listSessions(home, dir)[0];
    if (!latest) return usageError(io, "no earlier session in this project to continue");
    resumed = findSession(home, dir, latest.id);
  } else if (v.resume) {
    resumed = findSession(home, dir, v.resume);
    if (!resumed) return usageError(io, `no single session matches ${v.resume}; \`teh sessions\` lists them`);
  }

  const routerMode = (v["skill-router"] ?? io.env.TEH_SKILL_ROUTER ?? "off") as RouterMode;
  if (!ROUTER_MODES.includes(routerMode))
    return usageError(io, `--skill-router must be one of ${ROUTER_MODES.join(", ")}`);
  if (routerMode === "embed+confirm" && !io.env.TEH_SKILL_ROUTER_MODEL)
    return usageError(io, "--skill-router embed+confirm needs TEH_SKILL_ROUTER_MODEL, e.g. ollama:qwen2.5:0.5b");

  const style = pickStyle(io, v["output-style"], resumed?.outputStyle);
  if ("error" in style) return usageError(io, style.error);

  // No pinned model: teh picks one for the task from the local models (ADR-0014). The
  // rules cost no tokens, and the choice holds for the session so its cache is kept.
  let modelSpec =
    v.model ?? resumed?.model ?? io.env.TEH_MODEL ?? startSettings.model.project ?? startSettings.model.user;
  let installed: ModelInfo[] | undefined;
  const scores = loadModelScores(home);
  let autoReason: string | undefined;
  if (!modelSpec) {
    let listError: string | undefined;
    try {
      installed = await makeProvider("ollama").listModels();
    } catch (e) {
      listError = (e as Error).message;
    }
    const sorted = triage(typed, { planMode: mode === "plan" });
    const choice = installed ? chooseModel(installed, sorted.tier, scores) : undefined;
    // Local models cost nothing, so they come first. Without one, an Anthropic key picks the
    // default Claude model; triage across cloud models waits for evals (ADR-0014).
    const cloud = choice ? undefined : defaultCloudModel(io.env);
    if (choice) {
      modelSpec = `ollama:${choice.model.id}`;
      autoReason = `${sorted.tier}: ${sorted.reason}${choice.basis === "measured" ? "; best measured for this size" : ""}`;
    } else if (cloud) {
      modelSpec = cloud;
      autoReason = "no local model with tool calling; the default for your API key";
      installed = undefined;
    } else {
      io.err(
        listError
          ? `teh: no model selected, and the local models could not be listed (${listError})\n  fix: start Ollama, set ANTHROPIC_API_KEY, or pass --model <provider:model>\n`
          : "teh: no model selected, and no installed model supports tool calling\n  fix: `ollama pull qwen2.5:14b`, set ANTHROPIC_API_KEY, or pass --model <provider:model>; `teh models` lists models\n",
      );
      return 2;
    }
  }

  const mcpPlan = planMcp(io, v["mcp-config"] ?? [], v["strict-mcp-config"] ?? false);
  // OpenTelemetry GenAI spans, when a collector or TEH_TRACE_FILE is configured.
  const tracer = tracerFromEnv(io.env);
  for (const w of mcpPlan.warnings) io.err(`teh: warning: ${w}\n`);

  const started = performance.now();
  let mcp: Awaited<ReturnType<typeof startMcp>>;
  try {
    const ref = parseModelRef(modelSpec);
    const provider = makeProvider(ref.provider);
    const probe = await provider.probe(ref.model);
    if (!probe.supportsTools) {
      throw new ProviderError(
        "bad_request",
        `${modelSpec} does not support tool calling`,
        "choose a model listed with tools by `teh models`",
      );
    }
    // Explore subagents (ADR-0019): roles.explore, else the installed model teh would pick for
    // a small task, else the main model. "off" turns them off.
    const exploreSpec =
      startSettings.exploreModel.project ??
      startSettings.exploreModel.user ??
      defaultExploreModel(ref.provider) ??
      (await localModels(makeProvider, installed).then(async (labels) => {
        if (!labels.length) return undefined;
        const list = installed ?? (await makeProvider("ollama").listModels());
        const id = chooseModel(list, "S", scores)?.model.id;
        return id ? `ollama:${id}` : undefined;
      })) ??
      modelSpec;
    let explore: { provider: Provider; model: string; label: string } | undefined;
    if (exploreSpec !== "off") {
      const er = parseModelRef(exploreSpec);
      explore =
        exploreSpec === modelSpec
          ? { provider, model: ref.model, label: modelSpec }
          : { provider: makeProvider(er.provider), model: er.model, label: exploreSpec };
    }
    for (const note of probe.notes) io.err(`teh: warning: ${note}\n`);

    const skillRoute =
      slash || interactive ? undefined : await routeSkills(io, routerMode, typed, skills, home, makeProvider);
    if (format === "text" && style.style.name !== "default") io.err(`› output style: ${style.style.name}\n`);
    if (format === "text" && autoReason && !interactive)
      io.err(`› model: ${modelSpec} · chosen for this task (${autoReason}) · --model pins one\n`);
    if (skillRoute && format === "text" && skillRoute.chosen.length) {
      const scores = skillRoute.candidates.filter((c) => skillRoute.chosen.includes(c.name));
      io.err(`› skill router suggests ${scores.map((c) => `${c.name} (${c.score})`).join(", ")}\n`);
    }
    mcp = await startMcp(io, mcpPlan.servers, perms.sandbox);
    const toolSearch = io.env.TEH_TOOL_SEARCH ?? io.env.ENABLE_TOOL_SEARCH;
    const split = splitDeferred(mcp?.tools ?? [], probe.contextWindow, toolSearch);
    const tools = [...builtinTools, ...(mcp?.resourceTools ?? []), ...split.tools];
    const conn = mcp;
    // MCP list_changed: the servers' new tools, split the same way, before the next request.
    const mcpTools = {
      ...(split.deferred.length ? { deferredTools: split.deferred } : {}),
      ...(conn
        ? {
            refreshTools: async () => {
              if (!(await conn.refresh())) return undefined;
              const next = splitDeferred(conn.tools, probe.contextWindow, toolSearch);
              return {
                tools: [...builtinTools, ...conn.resourceTools, ...next.tools],
                deferredTools: next.deferred,
              };
            },
          }
        : {}),
    };
    if (mcpSlash) {
      const p = mcp?.prompts.find((x) => x.name === mcpSlash.name);
      if (!p)
        return usageError(
          io,
          `no MCP prompt named /${mcpSlash.name}; \`teh mcp\` lists them${mcp?.prompts.length ? ` (${mcp.prompts.map((x) => `/${x.name}`).join(", ")})` : ""}`,
        );
      prompt = await expandMcpPrompt(p, mcpSlash.args);
    }
    const session = new SessionLog(home, dir, undefined, resumed);
    const store = new CheckpointStore(home, root);
    const denied: Denied[] = [];
    const text = textOutput(io, denied);
    const checkpoint = { taken: false };
    // Prompt hooks (ADR-0016): a one-shot, tool-less call on the fast model (the explore model,
    // ADR-0014), else the session's own; a hook's own `model` wins.
    const judge = async (ask: string, hookModel: string | undefined, signal: AbortSignal) => {
      const target = hookModel
        ? (() => {
            const r = parseModelRef(hookModel);
            return { provider: makeProvider(r.provider), model: r.model };
          })()
        : (explore ?? { provider, model: ref.model });
      let reply = "";
      for await (const ev of target.provider.stream(
        {
          model: target.model,
          system: "You check an event against a rule for a coding agent. Follow the answer format exactly.",
          items: [{ kind: "text", role: "user", text: ask }],
          tools: [],
          temperature: 0,
          maxOutputTokens: 400,
        },
        signal,
      )) {
        if (ev.type === "text_delta") reply += ev.text;
      }
      return reply;
    };
    const hooks = new HookRunner({
      config: perms.hooks,
      cwd: io.cwd,
      projectRoot: root,
      sessionId: session.id,
      transcriptPath: session.path,
      env: io.env,
      judge,
    });
    if (term) {
      const hooksFor = (s: SessionLog) =>
        new HookRunner({
          config: perms.hooks,
          cwd: io.cwd,
          projectRoot: root,
          sessionId: s.id,
          transcriptPath: s.path,
          env: io.env,
          judge,
        });
      const editExternal = externalEditor(io.env);
      const app: TuiApp = new TuiApp({
        terminal: term,
        color: !io.env.NO_COLOR && io.env.TERM !== "dumb",
        fullscreen: !v.inline && io.env.TERM !== "dumb" && startSettings.screen !== "inline",
        transcript: new TranscriptCache(home, dir),
        cacheDays,
        saveSetting: (scope, key, value) => {
          const ok = scope === "user" ? setUserSetting(home, key, value) : setProjectSetting(root, key, value);
          if (!ok) io.err(`teh: warning: could not save ${key}: the settings file is not a JSON object\n`);
        },
        settings: {
          model: startSettings.model,
          defaultMode: startSettings.defaultMode,
          ...(startSettings.cleanupPeriodDays ? { cleanupPeriodDays: startSettings.cleanupPeriodDays } : {}),
          ...(startSettings.checkpointRetentionDays
            ? { checkpointRetentionDays: startSettings.checkpointRetentionDays }
            : {}),
          ...(startSettings.autoCompact !== undefined ? { autoCompact: startSettings.autoCompact } : {}),
        },
        models: [...(await localModels(makeProvider, installed)), ...cloudModels(io.env, providerSettings())],
        useModel: async (label: string) => {
          const r = parseModelRef(label);
          const p = makeProvider(r.provider);
          const info = await p.probe(r.model);
          if (!info.supportsTools) throw new Error(`${label} does not support tool calling`);
          return {
            provider: p,
            model: r.model,
            label,
            ...(info.contextWindow ? { contextWindow: info.contextWindow } : {}),
            vision: info.vision ?? false,
            reason: "",
          };
        },
        ...(probe.contextWindow ? { contextWindow: probe.contextWindow } : {}),
        statusInfo: [
          ["Project", dir === root ? dir : `${dir} (repository: ${root})`],
          ["Trust", isTrusted(home, root) ? "trusted" : "not trusted: the folder's own configuration is ignored"],
          ["MCP servers", String(mcpPlan.servers.length)],
          ["Skills", String(skills.length)],
        ],
        ...(installed
          ? {
              pickModel: async (first: string, planMode: boolean) => {
                const sorted = triage(first, { planMode });
                const choice = chooseModel(installed, sorted.tier, scores);
                const id = choice?.model.id ?? ref.model;
                const chosen = makeProvider("ollama");
                const info = await chosen.probe(id);
                return {
                  provider: chosen,
                  model: id,
                  label: `ollama:${id}`,
                  ...(info.contextWindow ? { contextWindow: info.contextWindow } : {}),
                  vision: info.vision ?? false,
                  reason: `${sorted.tier}: ${sorted.reason}${choice?.basis === "measured" ? "; best measured" : ""}`,
                };
              },
            }
          : {}),
        agent: {
          provider,
          model: ref.model,
          cwd: io.cwd,
          tools,
          ...mcpTools,
          ...(mcp?.instructions.length ? { mcpInstructions: mcp.instructions } : {}),
          permissions: perms.config,
          ...(perms.sandbox ? { sandbox: perms.sandbox } : {}),
          ...(style.style.name !== "default" ? { outputStyle: style.style } : {}),
          addDirs: v["add-dir"] ?? [],
          maxTurns,
          skills,
          skillListingChars: Math.max(4000, Math.round((probe.contextWindow ?? 0) * 0.04)),
          ...(explore ? { explore } : {}),
          ...(startSettings.autoCompact === false ? { autoCompact: false } : {}),
          ...(webSearch ? { webSearch } : {}),
          ...(probe.vision ? { vision: true } : {}),
          ...(tracer ? { tracer } : {}),
        },
        onRunEnd: (r) => {
          recordUsage(home, {
            session: r.session,
            cwd: dir,
            provider: r.provider.id,
            model: r.model,
            route: r.provider.route,
            usage: r.usage,
          });
          void tracer?.flush();
        },
        modelLabel: modelSpec,
        session,
        newSession: () => new SessionLog(home, dir),
        history: resumed?.items ?? [],
        resumed: resumed !== undefined,
        ...(typed ? { initialPrompt: typed } : {}),
        hooksFor,
        onNotify: (message) => {
          const h = app.currentHooks;
          if (h?.has("Notification")) void h.run({ hook_event_name: "Notification", message });
        },
        checkpoint: async ({ first, title }, p) =>
          (await store.snapshot(first ? "turn" : "step", app.currentSession.id, first ? p : title)).sha,
        promptHistory: promptHistory(home, dir),
        ...(mcp?.prompts.length
          ? {
              mcpPrompts: mcp.prompts.map((p) => ({
                name: p.name,
                description: p.def.description ?? p.def.title ?? `${p.server} prompt`,
                expand: (args: string) => expandMcpPrompt(p, args),
              })),
            }
          : {}),
        listFiles: () => {
          const git = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: dir, stdout: "pipe" });
          return listFiles(dir, git.exitCode === 0 ? git.stdout.toString().split("\n").filter(Boolean) : undefined);
        },
        runShell: shellRunner(dir, io.env),
        ...(editExternal ? { editExternal } : {}),
        pasteImage: clipboardImage(home),
        hyperlinks: supportsHyperlinks(io.env),
        sessions: {
          list: () => listSessions(home, dir),
          open: (id) => {
            const loaded = findSession(home, dir, id);
            return loaded ? { session: new SessionLog(home, dir, undefined, loaded), items: loaded.items } : undefined;
          },
        },
        rewind: {
          points: (log) => loadSession(log.path).points,
          apply: async (log, point, scope) => {
            const loaded = loadSession(log.path);
            const planned = await planRewind(home, root, loaded, point, scope);
            if (typeof planned === "string") throw new Error(planned);
            if (!planned.nothing) await applyRewind(log, point, scope, planned);
            return {
              items: loadSession(log.path).items,
              lines: planned.nothing
                ? planned.lines
                : [...planned.lines, "Rewound. /rewind again lists a point to come back to."],
            };
          },
        },
        ...(routerMode !== "off"
          ? {
              routeSkills: (prompt: string) =>
                routeSkills({ ...io, err: () => {} }, routerMode, prompt, skills, home, makeProvider),
            }
          : {}),
      });
      const code = await app.start();
      const h = app.currentHooks;
      if (h?.has("SessionEnd")) await h.run({ hook_event_name: "SessionEnd", reason: "prompt_input_exit" });
      return code;
    }
    const onEvent = format === "stream-json" ? streamJson(io) : format === "text" ? text.onEvent : trackDenied(denied);
    if (format === "stream-json") {
      io.out(
        `${JSON.stringify({ type: "system", subtype: "init", session_id: session.id, model: modelSpec, cwd: io.cwd, tools: tools.map((t) => t.spec.name), mcp_servers: (mcp?.servers ?? []).map((s) => ({ name: s.name, status: s.ok ? "connected" : "failed" })), permission_mode: mode, sandbox: perms.sandbox?.kind ?? "none" })}\n`,
      );
    }

    const res = await runAgent({
      provider,
      model: ref.model,
      prompt,
      cwd: io.cwd,
      tools,
      ...mcpTools,
      ...(mcp?.instructions.length ? { mcpInstructions: mcp.instructions } : {}),
      permissions: perms.config,
      ...(perms.sandbox ? { sandbox: perms.sandbox } : {}),
      ...(style.style.name !== "default" ? { outputStyle: style.style } : {}),
      // Headless runs cannot ask, so anything that needs approval is denied (ADR-0008).
      ask: async () => false,
      addDirs: v["add-dir"] ?? [],
      session,
      maxTurns,
      onEvent: (e) => {
        if (e.type === "checkpoint") checkpoint.taken = true;
        onEvent(e);
      },
      ...(resumed ? { history: resumed.items } : {}),
      hooks,
      hookSessionStart: resumed ? "resume" : "startup",
      ...(slash ? { slash } : {}),
      ...(skillRoute ? { skillRoute } : {}),
      skills,
      skillListingChars: Math.max(4000, Math.round((probe.contextWindow ?? 0) * 0.04)),
      ...(explore ? { explore } : {}),
      ...(probe.contextWindow ? { contextWindow: probe.contextWindow } : {}),
      ...(startSettings.autoCompact === false ? { autoCompact: false } : {}),
      ...(probe.vision ? { vision: true } : {}),
      ...(webSearch ? { webSearch } : {}),
      ...(tracer ? { tracer } : {}),
      checkpoint: async ({ first, title }) =>
        (await store.snapshot(first ? "turn" : "step", session.id, first ? prompt : title)).sha,
    });
    recordUsage(home, {
      session: session.id,
      cwd: dir,
      provider: provider.id,
      model: ref.model,
      route: provider.route,
      usage: res.usage,
    });
    await tracer?.flush();

    if (hooks.has("SessionEnd")) {
      const end = await hooks.run({ hook_event_name: "SessionEnd", reason: "other" });
      for (const m of end.messages) onEvent({ type: "hook", event: "SessionEnd", message: m });
    }
    const isError = ["max_turns", "error", "hook_blocked", "hook_stopped"].includes(res.stopReason);
    if (format === "text") {
      text.finish();
      if (checkpoint.taken) {
        io.err("teh: `teh undo` reverts this run's file changes; `teh rewind` goes back to any step\n");
      }
      if (res.stopReason === "max_turns") io.err(`teh: stopped after ${maxTurns} turns (--max-turns)\n`);
      if (denied.length) io.err(denialHint(denied));
    } else {
      io.out(
        `${JSON.stringify({
          type: "result",
          subtype: res.stopReason === "max_turns" ? "error_max_turns" : "success",
          is_error: isError,
          result: res.result,
          stop_reason: res.stopReason,
          num_turns: res.turns,
          duration_ms: Math.round(performance.now() - started),
          session_id: session.id,
          usage: res.usage,
          auth_route: provider.route,
          ...(costOf(provider, ref.model, res.usage) !== undefined
            ? { total_cost_usd: costOf(provider, ref.model, res.usage) }
            : {}),
          denied_actions: denied.map((d) => d.summary),
          suggested_rules: [...new Set(denied.flatMap((d) => (d.suggestion ? [d.suggestion] : [])))],
        })}\n`,
      );
    }
    return isError ? 1 : 0;
  } catch (e) {
    if (e instanceof ProviderError) {
      io.err(`teh: ${e.message}\n${e.hint ? `  fix: ${e.hint}\n` : ""}`);
      return 1;
    }
    throw e;
  } finally {
    await mcp?.close();
  }
}

// Tool names a rule can start with; anything else after --allowedTools is the prompt.
const RULE_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "TodoWrite",
  "WebFetch",
  "WebSearch",
  "Task",
  "Skill",
]);
const isRuleList = (arg: string) => {
  const parts = splitRuleList(arg);
  return (
    parts.length > 0 &&
    parts.every((r) => {
      const rule = parseRule(r);
      return rule !== undefined && (RULE_TOOLS.has(rule.tool) || rule.tool.startsWith("mcp__"));
    })
  );
};

// "--allowedTools Edit 'Bash(npm test:*)'" takes several rules, as in Claude Code. parseArgs
// takes one value per flag, so the rules that follow are turned into repeated flags.
export function expandRuleFlags(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    out.push(arg);
    if (arg === "--") {
      out.push(...argv.slice(i + 1));
      break;
    }
    if (arg !== "--allowedTools" && arg !== "--disallowedTools") continue;
    if (i + 1 < argv.length) out.push(argv[++i] as string);
    while (i + 1 < argv.length && isRuleList(argv[i + 1] as string)) out.push(arg, argv[++i] as string);
  }
  return out;
}

function parse(argv: string[]) {
  return parseArgs({
    args: expandRuleFlags(argv),
    allowPositionals: true,
    strict: true,
    options: {
      print: { type: "boolean", short: "p" },
      model: { type: "string" },
      "output-format": { type: "string" },
      "permission-mode": { type: "string" },
      allowedTools: { type: "string", multiple: true },
      disallowedTools: { type: "string", multiple: true },
      "add-dir": { type: "string", multiple: true },
      "max-turns": { type: "string" },
      days: { type: "string" },
      yes: { type: "boolean", short: "y" },
      project: { type: "boolean" },
      force: { type: "boolean" },
      all: { type: "boolean" },
      list: { type: "boolean" },
      link: { type: "boolean" },
      scope: { type: "string", short: "s" },
      transport: { type: "string" },
      env: { type: "string", short: "e", multiple: true },
      header: { type: "string", short: "H", multiple: true },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string", short: "r" },
      "code-only": { type: "boolean" },
      "conversation-only": { type: "boolean" },
      session: { type: "string" },
      "skill-router": { type: "string" },
      revoke: { type: "boolean" },
      sandbox: { type: "string" },
      "output-style": { type: "string" },
      "mcp-config": { type: "string", multiple: true },
      "strict-mcp-config": { type: "boolean" },
      inline: { type: "boolean" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
}

function usageError(io: Io, message: string): number {
  io.err(`teh: ${message}\n`);
  return 2;
}

async function listModels(
  io: Io,
  makeProvider: (name: string) => Provider,
  settings: ProviderSettings,
): Promise<number> {
  const names = ["ollama", ...configuredCloudProviders(io.env, settings), ...Object.keys(settings.providers ?? {})];
  let shown = 0;
  for (const name of [...new Set(names)]) {
    try {
      const models = await makeProvider(name).listModels();
      if (!models.length) {
        if (name === "ollama") io.out("No Ollama models installed. Try: ollama pull qwen2.5:14b\n\n");
        continue;
      }
      io.out(`${name} (use as --model ${name}:<name>):\n`);
      for (const m of models) {
        const tools = m.supportsTools === undefined ? "" : m.supportsTools ? "tools" : "no tools";
        const ctx = m.contextWindow ? `${Math.round(m.contextWindow / 1024)}k max context` : "";
        const caps = capabilities(name, m.id, settings.overrides);
        const price =
          caps?.cost && routeOf(name) === "api-key" ? `$${caps.cost.input}/$${caps.cost.output} per 1M` : "";
        io.out(`  ${m.id.padEnd(32)} ${tools.padEnd(9)} ${ctx.padEnd(18)} ${price}\n`);
      }
      io.out("\n");
      shown++;
    } catch (e) {
      if (e instanceof ProviderError) io.err(`teh: ${name}: ${e.message}${e.hint ? ` (${e.hint})` : ""}\n`);
      else throw e;
    }
  }
  if (!shown)
    io.out(
      "No models found. Install Ollama and pull a model, set ANTHROPIC_API_KEY or OPENAI_API_KEY, or run `teh login chatgpt`.\n",
    );
  return 0;
}

// `teh usage`: tokens and cost from the ledger, by day and by model.
function printUsage(io: Io, home: string, days: number): number {
  if (!Number.isFinite(days) || days < 1) return usageError(io, "--days must be a positive number");
  const since = Date.now() - days * 24 * 60 * 60 * 1000;
  const entries = readLedger(home).filter((e) => Date.parse(e.at) >= since);
  if (!entries.length) {
    io.out(`No usage recorded in the last ${days} days.\n`);
    return 0;
  }
  const fmt = (n: number) =>
    n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
  const table = (title: string, rows: ReturnType<typeof summarise>) => {
    io.out(`${title}\n`);
    for (const r of rows) {
      const tokens = `${fmt(r.usage.input + r.usage.cachedRead + r.usage.cacheWrite)} in (${fmt(r.usage.cachedRead)} cached) · ${fmt(r.usage.output)} out`;
      const cost = r.unpriced ? `${formatUsd(r.costUsd)} + ${r.unpriced} unpriced` : formatUsd(r.costUsd);
      io.out(`  ${r.key.padEnd(40)} ${String(r.runs).padStart(5)} runs  ${tokens.padEnd(36)} ${cost}\n`);
    }
    io.out("\n");
  };
  table(
    `By day (last ${days} days):`,
    summarise(entries, (e) => e.at.slice(0, 10)).sort((a, b) => b.key.localeCompare(a.key)),
  );
  table(
    "By model:",
    summarise(entries, (e) => `${e.provider}:${e.model}`).sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0)),
  );
  const total = entries.reduce((n, e) => n + (e.costUsd ?? 0), 0);
  io.out(`Total: ${formatUsd(total)} at list prices for API-key use; local models and the ChatGPT plan count as $0.\n`);
  return 0;
}

// The model to use with no pin and no local model, by the credentials present.
function defaultCloudModel(env: Record<string, string | undefined>): string | undefined {
  if (env.ANTHROPIC_API_KEY) return "anthropic:claude-opus-5-5";
  return undefined;
}

// The explore role's default on a cloud route: the cheapest capable model on the same route
// (ADR-0014 "fast").
function defaultExploreModel(provider: string): string | undefined {
  if (provider === "anthropic") return "anthropic:claude-haiku-5-5";
  return undefined;
}

function costOf(provider: Provider, model: string, usage: Usage): number | undefined {
  return costUsd(provider.route, capabilities(provider.id, model), usage);
}

// Plain text: the answer streams to stdout; tool activity goes to stderr.
type Denied = { summary: string; suggestion?: string };

function noteDenied(denied: Denied[], e: Extract<AgentEvent, { type: "approval" }>) {
  // A hook's block is the project's policy, not something a rule or flag should open up.
  if (e.reason.startsWith("PreToolUse hook")) return;
  denied.push({ summary: e.summary, ...(e.suggestion ? { suggestion: e.suggestion } : {}) });
}

// What to pass next time so the denied actions run, shell-quoted for copying.
function denialHint(denied: Denied[]): string {
  const rules = [...new Set(denied.flatMap((d) => (d.suggestion ? [d.suggestion] : [])))];
  const edits = rules.includes("Edit");
  const others = rules.filter((r) => r !== "Edit");
  const lines = [`teh: ${denied.length} action(s) needed approval and were denied. To allow them next time:`];
  if (edits) lines.push("  --permission-mode acceptEdits   (file edits in this project)");
  if (others.length) {
    lines.push(`  --allowedTools ${others.map((r) => `'${r.replace(/'/g, "'\\''")}'`).join(" ")}`);
    lines.push('  or add them to "permissions": {"allow": [...]} in .teh/settings.json');
  }
  if (!rules.length) lines.push("  see the reasons above; `teh permissions` shows the rules in effect");
  return `${lines.join("\n")}\n`;
}

function textOutput(io: Io, denied: Denied[]) {
  let midLine = false;
  const endLine = () => {
    if (midLine) io.out("\n");
    midLine = false;
  };
  const onEvent = (e: AgentEvent) => {
    if (e.type === "text_delta") {
      io.out(e.text);
      midLine = !e.text.endsWith("\n");
    } else if (e.type === "tool_call") {
      endLine();
      io.err(`› ${e.summary ?? e.name}\n`);
    } else if (e.type === "approval" && e.behavior === "deny") {
      noteDenied(denied, e);
      io.err(`✗ denied: ${e.summary} (${e.reason})\n`);
    } else if (e.type === "warning") {
      io.err(`teh: warning: ${e.message}\n`);
    } else if (e.type === "hook") {
      io.err(`› ${e.event} hook: ${e.message}\n`);
    } else if (e.type === "compact" && e.phase === "done") {
      endLine();
      io.err(`› conversation compacted: ~${e.before} → ~${e.after} tokens\n`);
    } else if (e.type === "tool_result" && e.isError && !e.content.startsWith("Permission denied")) {
      const line = e.content.split("\n").find((l) => l.trim() && l !== "[stderr]") ?? e.content;
      io.err(`  ! ${line}\n`);
    }
  };
  return { onEvent, finish: endLine };
}

function streamJson(io: Io) {
  return (e: AgentEvent) => io.out(`${JSON.stringify(e)}\n`);
}

function trackDenied(denied: Denied[]) {
  return (e: AgentEvent) => {
    if (e.type === "approval" && e.behavior === "deny") noteDenied(denied, e);
  };
}

const shortSha = (sha: string) => sha.slice(0, 8);
const pad = (n: number) => String(n).padStart(2, "0");
// Local time, which is what people compare against when picking a checkpoint.
const when = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

async function listCheckpoints(io: Io): Promise<number> {
  const store = new CheckpointStore(tehHome(io.env), findProjectRoot(io.cwd));
  const all = await store.list();
  if (all.length === 0) {
    io.out("No checkpoints yet. One is taken before each run's first change.\n");
    return 0;
  }
  io.out(`Checkpoints for ${store.root} (newest first; restore with \`teh restore <id>\`):\n`);
  for (const c of all) {
    const kind = c.kind === "restore" ? "before restore" : c.kind === "step" ? "before step" : "before run";
    io.out(`  ${shortSha(c.sha)}  ${when(c.time)}  ${kind.padEnd(14)}  ${c.label}\n`);
  }
  return 0;
}

// `ref` undefined means undo: go back to the newest run checkpoint that differs from now.
async function restore(io: Io, ref: string | undefined, yes: boolean): Promise<number> {
  const store = new CheckpointStore(tehHome(io.env), findProjectRoot(io.cwd));
  try {
    const why = store.unavailable();
    if (why) return usageError(io, why);
    let target: Checkpoint | undefined;
    if (ref) {
      target = await store.find(ref);
      if (!target) return usageError(io, `no checkpoint ${ref}; \`teh checkpoints\` lists them`);
    }
    const candidates = target ? [target] : (await store.list()).filter((c) => c.kind === "turn");
    if (candidates.length === 0) {
      io.out("Nothing to undo: no run has changed files here yet.\n");
      return 0;
    }
    const current = await store.snapshot("restore", "", `before restoring ${ref ?? "(undo)"}`);
    let plan: RestorePlan | undefined;
    for (const c of candidates) {
      const p = await store.plan(current, c);
      if (p.write.length || p.remove.length) {
        plan = p;
        break;
      }
    }
    if (!plan) {
      io.out(ref ? "Files already match that checkpoint.\n" : "Nothing to undo: files match every checkpoint.\n");
      return 0;
    }
    io.out(`Restore files to ${shortSha(plan.target.sha)} (${when(plan.target.time)}, ${plan.target.label}):\n`);
    for (const f of plan.write) io.out(`  restore  ${f}\n`);
    for (const f of plan.remove) io.out(`  delete   ${f}\n`);
    for (const f of plan.skipped) io.out(`  keep     ${f}  (not covered by snapshots)\n`);
    if (!yes) {
      if (!io.confirm) return usageError(io, "no terminal to confirm on; re-run with --yes");
      if (!(await io.confirm("Restore these files?"))) {
        io.out("Nothing changed.\n");
        return 1;
      }
    }
    await store.apply(plan);
    io.out(`Restored. To undo this restore: teh restore ${shortSha(current.sha)}\n`);
    return 0;
  } catch (e) {
    if (e instanceof CheckpointError) {
      io.err(`teh: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
}

function removeSession(io: Io, ref: string | undefined): number {
  if (!ref) return usageError(io, "usage: teh sessions rm <id>");
  const home = tehHome(io.env);
  const dir = resolve(io.cwd);
  const found = findSession(home, dir, ref);
  if (!found) return usageError(io, `no single session matches ${ref}; \`teh sessions\` lists them`);
  rmSync(found.path, { force: true });
  rmSync(new TranscriptCache(home, dir).path(found.id), { force: true });
  io.out(`Deleted session ${found.id.slice(0, 18)} (${found.prompts} prompt${found.prompts === 1 ? "" : "s"}).\n`);
  return 0;
}

function printSessions(io: Io): number {
  const root = resolve(io.cwd);
  const all = listSessions(tehHome(io.env), root);
  if (all.length === 0) {
    io.out("No sessions yet in this project.\n");
    return 0;
  }
  io.out(`Sessions for ${root} (newest first; continue one with \`teh -p -r <id> "..."\`):\n`);
  for (const s of all) {
    const first = s.firstPrompt.replace(/\s+/g, " ");
    const label = first.length > 60 ? `${first.slice(0, 59)}…` : first;
    const n = `${s.prompts} prompt${s.prompts === 1 ? "" : "s"}`;
    io.out(`  ${s.id.slice(0, 18)}  ${when(s.updated)}  ${n.padEnd(10)}  ${(s.model ?? "").padEnd(22)}  ${label}\n`);
  }
  return 0;
}

// Installed models able to run the agent, as provider:model labels; empty when Ollama is down.
async function localModels(makeProvider: (name: string) => Provider, known?: ModelInfo[]): Promise<string[]> {
  try {
    const list = known ?? (await makeProvider("ollama").listModels());
    return capableModels(list).map((m) => `ollama:${m.id}`);
  } catch {
    return [];
  }
}

// Cloud models the Config tab offers: the newest few the registry knows for each provider
// the user has credentials for.
function cloudModels(env: Record<string, string | undefined>, settings: ProviderSettings): string[] {
  return configuredCloudProviders(env, settings).flatMap((p) =>
    knownModels(p)
      .slice(0, 6)
      .map((m) => `${p}:${m.id}`),
  );
}

// Checkpoint pruning rewrites history and runs git gc, so it runs at most once a day.
async function pruneCheckpointsDaily(store: CheckpointStore, days: number): Promise<number> {
  const stamp = join(store.gitDir, "teh-pruned-at");
  const DAY = 24 * 60 * 60 * 1000;
  if (!existsSync(store.gitDir)) return 0;
  if (existsSync(stamp) && Date.now() - statSync(stamp).mtimeMs < DAY) return 0;
  const n = await store.prune(new Date(Date.now() - days * DAY));
  writeFileSync(stamp, `${new Date().toISOString()}\n`);
  return n;
}

// The home directory skills are read from, overridable for tests through HOME.
const userHome = (io: Io) => io.env.HOME || io.env.USERPROFILE || homedir();

// --output-style, else the resumed session's, else settings (project over user), else default.
function pickStyle(
  io: Io,
  flag: string | undefined,
  resumed: string | undefined,
): { style: OutputStyle } | { error: string } {
  const root = findProjectRoot(io.cwd);
  const home = tehHome(io.env);
  const { styles, problems } = loadStyles(home, root, userHome(io));
  for (const p of problems) io.err(`teh: warning: skipped ${p.path}: ${p.message}\n`);
  const settings = loadSettings(home, root, userHome(io)).outputStyle;
  const name = flag ?? resumed ?? settings.project ?? settings.user ?? DEFAULT_STYLE;
  const style = findStyle(styles, name);
  if (style) return { style };
  const list = styles.map((s) => s.name).join(", ");
  const where = flag ? "--output-style" : resumed ? "the resumed session" : "settings outputStyle";
  return { error: `no output style named "${name}" (from ${where}); available: ${list}\n  \`teh styles\` lists them` };
}

function printStyles(io: Io): number {
  const root = findProjectRoot(io.cwd);
  const home = tehHome(io.env);
  const { styles, problems } = loadStyles(home, root, userHome(io));
  const settings = loadSettings(home, root, userHome(io)).outputStyle;
  const active = (settings.project ?? settings.user ?? DEFAULT_STYLE).toLowerCase();
  io.out('Output styles (use with --output-style <name>, or set "outputStyle" in settings):\n');
  for (const s of styles) {
    const mark = s.name.toLowerCase() === active ? "*" : " ";
    const from = s.source === "builtin" ? "built-in" : `${s.source}`;
    io.out(`${mark} ${s.name.padEnd(20)} ${from.padEnd(9)} ${s.description}\n`);
  }
  io.out(
    "\n* is the default for this project. Add your own at ~/.teh/output-styles/<name>.md (Claude Code styles work as they are).\n",
  );
  for (const p of problems) io.out(`  skipped ${p.path}: ${p.message}\n`);
  return 0;
}

function printSkills(io: Io): number {
  const root = findProjectRoot(io.cwd);
  const { skills, problems } = loadSkills(tehHome(io.env), root, userHome(io));
  if (skills.length === 0 && problems.length === 0) {
    io.out(
      "No skills or commands found.\nAdd one at ~/.teh/skills/<name>/SKILL.md or .claude/skills/<name>/SKILL.md (Claude Code skills work as they are), install some with `teh skill install <owner/repo>`, or bring yours from another tool with `teh skill import --list`.\n",
    );
    return 0;
  }
  if (skills.length) io.out('Skills and commands (run one with: teh -p "/name args"):\n');
  for (const s of skills) {
    const how = s.kind === "command" ? "command" : s.modelInvocable ? "skill" : "skill, /name only";
    const usage = s.argumentHint ? `/${s.name} ${s.argumentHint}` : `/${s.name}`;
    const desc = s.description.replace(/\s+/g, " ");
    io.out(
      `  ${usage.padEnd(28)} ${`${s.plugin ? `plugin ${s.plugin}` : s.source} ${how}`.padEnd(24)} ${desc.length > 70 ? `${desc.slice(0, 69)}…` : desc}\n`,
    );
  }
  for (const p of problems) io.out(`  skipped ${p.path}: ${p.message}\n`);
  return 0;
}

// Runs the skill router when it is on. A failure warns and the run continues without it.
async function routeSkills(
  io: Io,
  mode: RouterMode,
  prompt: string,
  skills: Skill[],
  home: string,
  makeProvider: (name: string) => Provider,
): Promise<RouteResult | undefined> {
  if (mode === "off" || !skills.some((s) => s.modelInvocable)) return undefined;
  try {
    const embedModel = io.env.TEH_SKILL_ROUTER_EMBED_MODEL ?? DEFAULT_EMBED_MODEL;
    const confirmRef = io.env.TEH_SKILL_ROUTER_MODEL ? parseModelRef(io.env.TEH_SKILL_ROUTER_MODEL) : undefined;
    const router = new SkillRouter({
      mode,
      embedder: makeProvider("ollama"),
      embedModel,
      cacheFile: join(home, "cache", "skill-embeddings.json"),
      ...(io.env.TEH_SKILL_ROUTER_THRESHOLD ? { threshold: Number(io.env.TEH_SKILL_ROUTER_THRESHOLD) } : {}),
      ...(confirmRef ? { confirm: { provider: makeProvider(confirmRef.provider), model: confirmRef.model } } : {}),
    });
    const r = await router.route(prompt, skills);
    if (r.note) io.err(`teh: skill router: ${r.note}\n`);
    return r;
  } catch (e) {
    const hint = e instanceof ProviderError && e.hint ? ` (${e.hint})` : "";
    io.err(`teh: warning: skill router skipped: ${(e as Error).message}${hint}\n`);
    return undefined;
  }
}
