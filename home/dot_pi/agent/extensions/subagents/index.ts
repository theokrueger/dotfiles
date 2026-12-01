/**
 * Subagents — delegate tasks to specialized child agents.
 *
 *   subagent({ agent: "scout", task: "Map how session persistence works." })
 *   subagent_await({ ids: ["scout-1"] })   // block only when you need the result
 *
 * Dispatch is non-blocking: `subagent` returns a handle as soon as the child is
 * spawned, so this session can keep working (or wait on several children at
 * once). Awaiting claims the result, so it arrives in the tool result and not
 * also as a message; a run nobody awaits reports back as a message when it ends.
 *
 * The child runs in its own context window, so its searches and file reads never
 * enter this conversation; only its final summary comes back. Sibling calls in one
 * message run in parallel, so the schema needs no `tasks` array.
 *
 * Everything about a subagent lives in a markdown file (see agents/). An agent
 * names a model tier instead of a model, so one command moves a whole tier:
 *
 *   /subagent status                            running runs and session totals
 *   /subagent select                            pick a model for each tier
 *   /subagent select cheap anthropic/claude-haiku-4-5
 *   /subagent select cheap inherit              back to the session's model
 *   /subagent select reset                      every tier inherits
 *
 * Tab completes the subcommands, the tiers, and the model ids (`/subagent select`).
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Box, type SelectItem, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { discoverAgents, formatCatalog } from "./agents.ts";
import { type Outcome, type Progress, runSubagent } from "./dispatch.ts";
import { FilterList } from "./picker.ts";
import {
  TIERS,
  type Tier,
  type TierModels,
  loadTiers,
  modelId,
  parseTier,
  saveTiers,
} from "./tiers.ts";

const STATUS_KEY = "30subagents";
/** Session bus channel the TPS footer listens on (see tokens-per-sec.ts). */
const TPS_EVENT = "tps:tokens";
const RESULT_TYPE = "subagent-result";
const STATUS_ENTRY = "subagent-status";
const ICON = { completed: "✓", aborted: "■", failed: "✗" };
/** Settled summaries stay readable by handle, but a long session must not keep all of them. */
const MAX_KEPT = 100;
/** Answers a picker can return besides a tier or model id. */
const INHERIT = "inherit";
const RESET = "reset";
const MANUAL = "type a model id…";
const USAGE = `/subagent select <${TIERS.join("|")}> <provider/model|inherit>\n/subagent select reset`;
/** First-word completions, and the reason each exists. */
const SUBCOMMANDS = [
  { value: "status", description: "running subagents and session totals" },
  { value: "select", description: "set the model for each tier" },
];

/** One dispatched child, from spawn to summary. */
interface Run {
  id: string;
  agent: string;
  /** Tier the agent asked for; undefined when it named none. */
  tier?: Tier;
  /** Model the child runs on, resolved at dispatch time. */
  model?: string;
  /** The dispatched task, so status can say what a run is doing. */
  task: string;
  startedAt: number;
  controller: AbortController;
  /** Resolves when the child exits; never rejects, because runSubagent reports failures. */
  promise: Promise<Outcome>;
  /** Refreshed in place by the child's messages while it runs. */
  progress: Progress;
  settled: boolean;
  outcome?: Outcome;
  /** A waiter claimed the result, so it must not also arrive as a message. */
  awaited: boolean;
  /** Whether the summary went out as a message, so an interrupted wait can finish the job. */
  delivered: boolean;
}

/** What this session has spent on subagents, folded from each settled run. */
interface Totals {
  completed: number;
  failed: number;
  aborted: number;
  turns: number;
  tokens: number;
  cost: number;
}

/** The runs this session finished, for the report's "N runs" line. */
const finished = (totals: Totals) =>
  totals.completed + totals.failed + totals.aborted;

/** One run in flight, as `/subagent status` shows it. */
interface StatusRun {
  id: string;
  tier?: Tier;
  model?: string;
  task: string;
  elapsedMs: number;
  turns: number;
  cost: number;
}

/** The payload of a `/subagent status` entry, persisted so it re-renders. */
interface StatusReport {
  tiers: TierModels;
  /** The session's model, shown beside a tier that inherits. */
  sessionModel?: string;
  running: StatusRun[];
  totals: Totals;
}

export default function (pi: ExtensionAPI) {
  /** Every run this session dispatched, by handle, including settled ones. */
  const runs = new Map<string, Run>();
  /** Runs outlive the turn that started them, so they own a controller to stop them. */
  const running = new Set<AbortController>();
  /** Runs in flight; its value is the footer count. */
  let inflight = 0;
  /** Everything this session has spent on subagents, across settled runs. */
  const totals: Totals = {
    completed: 0,
    failed: 0,
    aborted: 0,
    turns: 0,
    tokens: 0,
    cost: 0,
  };
  let seq = 0;
  // Runs finish outside a tool call, so keep the newest context for the footer.
  let lastCtx: ExtensionContext | undefined;

  // Extension statuses render in the footer's default (light) text color, so the
  // label is passed through unwrapped — no dim/bold.
  const paint = () => {
    if (!lastCtx) return;
    const count = inflight;
    try {
      lastCtx.ui.setStatus(
        STATUS_KEY,
        count > 0 ? `${count} subagent(s)` : undefined,
      );
    } catch {
      // Session replaced mid-flight: there is no footer left to update.
    }
  };

  const end = () => {
    inflight = Math.max(0, inflight - 1);
    paint();
  };

  /** Hand a finished run that nobody awaited back to the session as a message. */
  const deliver = (run: Run) => {
    if (!run.outcome) return;
    run.delivered = true;
    try {
      pi.sendMessage(
        {
          customType: RESULT_TYPE,
          content: `Subagent ${run.id} finished.\n\n${summarize(run.id, run.outcome)}`,
          display: true,
          details: { ...run.outcome, id: run.id },
        },
        // Start a turn when idle; queue behind the current one when busy.
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      // Session replaced or shutting down: the result has nowhere to go.
    }
  };

  /** Forget the oldest settled handles first, never a run still in flight. */
  const prune = () => {
    if (runs.size <= MAX_KEPT) return;
    for (const [id, run] of runs) {
      if (runs.size <= MAX_KEPT) break;
      if (run.settled) runs.delete(id);
    }
  };

  /** Fold a finished run into the session totals. */
  const tally = (outcome: Outcome) => {
    totals[outcome.status] += 1;
    totals.turns += outcome.turns;
    totals.tokens += outcome.tokens;
    totals.cost += outcome.cost;
  };

  /** Watch a dispatched run to its end: delivery, the footer, and the registry follow from it. */
  const launch = (run: Run) => {
    void run.promise
      .then((outcome) => {
        run.outcome = outcome;
        run.settled = true;
        tally(outcome);
        // A waiter takes ownership of the result; everyone else gets a message.
        if (!run.awaited) deliver(run);
      })
      .finally(() => {
        running.delete(run.controller);
        end();
      });
  };

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: [
      "Delegate one task to a specialized subagent. It runs in its own context window and returns only its final summary,",
      "so its searches, file reads, and tool output never enter this conversation.",
      "",
      "Dispatch is asynchronous: this returns immediately with a handle. Keep working, or call subagent_await with the",
      "handles when you need the summaries before continuing. A run you never await reports back as a message when it finishes.",
      "",
      "Available subagents:",
      formatCatalog(discoverAgents()),
      "",
      "Call this tool several times in one message to dispatch subagents in parallel.",
      "Give each subagent a self-contained task: it cannot see this conversation.",
    ].join("\n"),
    promptGuidelines: [
      "Use subagent_await with the handles from subagent when you need a dispatched subagent's summary before continuing.",
    ],
    parameters: Type.Object({
      agent: Type.String({ description: "Name of the subagent to run." }),
      task: Type.String({
        description:
          "Self-contained instruction for the subagent. Include the files or symbols to start from, constraints, and the exact shape of the answer you need back.",
      }),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const agents = discoverAgents();
      const agent = agents.find(
        (candidate) => candidate.name === params.agent.trim(),
      );
      if (!agent) {
        const known = agents.map((entry) => entry.name).join(", ") || "(none)";
        return {
          content: [
            {
              type: "text" as const,
              text: `✗ ${params.agent} failed\n\nUnknown subagent. Available: ${known}.`,
            },
          ],
          details: { agent: params.agent, status: "failed" as const },
          isError: true,
        };
      }

      // Precedence: the agent's own pin, its tier's model, then the session's.
      const tiers = loadTiers();
      const tiered = agent.tier ? tiers[agent.tier] : undefined;
      const model =
        agent.model ?? tiered ?? (ctx.model ? modelId(ctx.model) : undefined);
      // A pinned or tiered model may not support the parent's thinking level.
      const thinking =
        agent.thinking ??
        (agent.model || tiered ? undefined : ctx.thinkingLevel);
      // Counters the child refreshes in place while it streams.
      const progress: Progress = { turns: 0, cost: 0, tokens: 0 };

      const options = {
        agent,
        task: params.task,
        cwd: ctx.cwd,
        model,
        thinking,
        progress,
        // The child is another process with its own (disabled) bus, so forward
        // its output tokens here for the session-wide TPS footer.
        onTokens: (tokens: number) =>
          pi.events.emit(TPS_EVENT, {
            tokens,
            source: `subagent:${agent.name}`,
          }),
      };

      lastCtx = ctx;
      const id = `${agent.name}-${++seq}`;
      const controller = new AbortController();
      const promise = runSubagent({ ...options, signal: controller.signal });
      const run: Run = {
        id,
        agent: agent.name,
        tier: agent.tier,
        model,
        task: params.task,
        startedAt: Date.now(),
        controller,
        promise,
        progress,
        settled: false,
        awaited: false,
        delivered: false,
      };

      runs.set(id, run);
      prune();
      running.add(controller);
      inflight += 1;
      paint();

      launch(run);

      const route = [agent.name, run.tier, run.model].filter(Boolean).join(" · ");
      return {
        content: [
          {
            type: "text" as const,
            text: `▶ ${id} dispatched (${route})\n\nRunning asynchronously. Call subagent_await with ["${id}"] to wait for the summary; otherwise it arrives as a message.`,
          },
        ],
        details: {
          id,
          agent: agent.name,
          status: "running" as const,
          tier: run.tier,
          model: run.model,
        },
      };
    },
  });

  pi.registerTool({
    name: "subagent_await",
    label: "Await Subagents",
    description: [
      "Block until dispatched subagents finish, then return their summaries.",
      "Pass the handles returned by the subagent tool. Awaiting claims those results,",
      "so each arrives here once instead of also as a message. Runs keep going if you",
      "do not await them, or if the wait itself is interrupted.",
    ].join("\n"),
    parameters: Type.Object({
      ids: Type.Array(Type.String(), {
        minItems: 1,
        description:
          'Handles returned by the subagent tool, for example ["scout-1", "worker-1"].',
      }),
    }),

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      lastCtx = ctx;
      const ids = [...new Set(params.ids.map((id) => id.trim()))].filter(
        Boolean,
      );
      const selected: Run[] = [];
      const unknown: string[] = [];
      for (const id of ids) {
        const run = runs.get(id);
        if (run) selected.push(run);
        else unknown.push(id);
      }

      if (selected.length === 0) {
        const known = [...runs.keys()].join(", ") || "(none)";
        return {
          content: [
            {
              type: "text" as const,
              text: `✗ No subagent to await\n\n${
                unknown.length > 0
                  ? `Unknown handle: ${unknown.join(", ")}.`
                  : "No handles were given."
              } Dispatched: ${known}.`,
            },
          ],
          details: { ids, status: "failed" as const },
          isError: true,
        };
      }

      // Claim before waiting: a fast run must not also deliver a message.
      for (const run of selected) run.awaited = true;

      const finished = await waitFor(selected, signal);
      if (!finished) {
        // Esc ends the wait, not the children: those still running go back to
        // message delivery, and a run that settled mid-abort is delivered now.
        for (const run of selected) {
          if (run.settled) {
            if (!run.delivered) deliver(run);
          } else {
            run.awaited = false;
          }
        }
        return {
          content: [
            {
              type: "text" as const,
              text: `⏸ Stopped waiting for ${selected.map((run) => run.id).join(", ")}\n\nThe subagents keep running; their summaries will arrive as messages.`,
            },
          ],
          details: { ids, status: "running" as const },
        };
      }

      const failed = finished.some(({ outcome }) => outcome.status !== "completed");
      const missing =
        unknown.length > 0
          ? `Unknown handle(s) ignored: ${unknown.join(", ")}.\n\n`
          : "";
      return {
        content: [
          {
            type: "text" as const,
            text:
              missing +
              finished
                .map(({ run, outcome }) => summarize(run.id, outcome))
                .join("\n\n---\n\n"),
          },
        ],
        details: {
          results: finished.map(({ run, outcome }) => ({
            id: run.id,
            agent: run.agent,
            status: outcome.status,
          })),
        },
        isError: failed,
      };
    },
  });

  // ── `/subagent` — tiers and status ────────────────────────────────────────

  /** Model ids the pickers and completions offer. Completions get no context, so this is cached. */
  let known: string[] = [];
  const catalogue = (ctx: ExtensionContext): string[] => {
    const models = ctx.scopedModels.length
      ? ctx.scopedModels.map((entry) => entry.model)
      : ctx.modelRegistry.getAvailable();
    // A tier may name a model the catalogue does not list (a virtual model).
    const configured = Object.values(loadTiers()).filter(
      (id): id is string => Boolean(id),
    );
    return [...new Set([...models.map(modelId), ...configured])].sort((a, b) =>
      a.localeCompare(b),
    );
  };
  pi.on("session_start", (_event, ctx) => {
    known = catalogue(ctx);
  });

  /** Live runs plus what the session has spent, for one render. */
  const snapshot = (ctx: ExtensionContext): StatusReport => ({
    tiers: loadTiers(),
    sessionModel: ctx.model ? modelId(ctx.model) : undefined,
    running: [...runs.values()]
      .filter((run) => !run.settled)
      .map((run) => ({
        id: run.id,
        tier: run.tier,
        model: run.model,
        task: run.task,
        elapsedMs: Date.now() - run.startedAt,
        turns: run.progress.turns,
        cost: run.progress.cost,
      })),
    totals: { ...totals },
  });

  pi.registerEntryRenderer<StatusReport>(STATUS_ENTRY, (entry, _options, theme) => {
    if (!entry.data) return undefined;
    const text = render(
      entry.data,
      (value) => theme.fg("dim", value),
      (value) => theme.bold(value),
    );
    const box = new Box(1, 1, (value) => theme.bg("customMessageBg", value));
    box.addChild(new Text(text, 0, 0));
    return box;
  });

  /**
   * A dialog list: filterable in the TUI, the plain selector elsewhere, because
   * `ctx.ui.custom()` needs a terminal component.
   */
  const pick = (
    title: string,
    items: SelectItem[],
    ctx: ExtensionContext,
  ): Promise<string | undefined> =>
    ctx.mode === "tui"
      ? ctx.ui.custom<string | undefined>(
          (_tui, theme, keybindings, done) =>
            new FilterList(title, items, theme, keybindings, done),
        )
      : ctx.ui.select(
          title,
          items.map((item) => item.value),
        );

  /** Ask which tier to configure; undefined when cancelled or already reset. */
  const askTier = async (ctx: ExtensionContext): Promise<Tier | undefined> => {
    const tiers = loadTiers();
    const picked = await pick(
      "Subagent tiers",
      [
        ...TIERS.map((tier) => ({
          value: tier,
          label: tier,
          description: tiers[tier] ?? "inherit (session model)",
        })),
        { value: RESET, label: "Reset all tiers" },
      ],
      ctx,
    );
    if (picked !== RESET) return parseTier(picked);

    saveTiers({});
    ctx.ui.notify("Every tier inherits the session's model again.", "info");
    return undefined;
  };

  /** Ask which model a tier should use; undefined when cancelled. */
  const askModel = async (
    tier: Tier,
    ctx: ExtensionContext,
  ): Promise<string | undefined> => {
    const picked = await pick(
      `${tier}: which model?`,
      [
        { value: INHERIT, label: "inherit (session model)" },
        ...known.map((id) => ({ value: id, label: id })),
        { value: MANUAL, label: MANUAL },
      ],
      ctx,
    );
    if (picked !== MANUAL) return picked;

    const typed = (
      await ctx.ui.input(`provider/model for ${tier}`, "anthropic/claude-sonnet-4-5")
    )?.trim();
    return typed || undefined;
  };

  /** Persist one tier's model; undefined clears it back to inherit. */
  const save = (tier: Tier, model: string | undefined, ctx: ExtensionContext) => {
    const tiers = loadTiers();
    if (model) tiers[tier] = model;
    else delete tiers[tier];
    saveTiers(tiers);
    ctx.ui.notify(`Tier ${tier} → ${model ?? "inherit (session model)"}`, "info");
  };

  /**
   * `/subagent select` — one model per tier.
   *
   * Naming both the tier and the model settles it without a dialog, which is
   * also the only form available when the session has no dialog-capable UI.
   */
  const select = async (rest: string[], ctx: ExtensionContext) => {
    const [name, value] = rest;

    if (name === RESET) {
      saveTiers({});
      ctx.ui.notify("Every tier inherits the session's model again.", "info");
      return;
    }

    const named = parseTier(name);
    if (name && !named) {
      ctx.ui.notify(`Unknown tier "${name}".\n\n${USAGE}`, "warning");
      return;
    }

    if (named && value !== undefined) {
      save(named, value === INHERIT ? undefined : value, ctx);
      return;
    }

    if (!ctx.hasUI) {
      ctx.ui.notify(`This mode needs the model spelled out.\n\n${USAGE}`, "warning");
      return;
    }

    const tier = named ?? (await askTier(ctx));
    if (!tier) return;

    const model = await askModel(tier, ctx);
    if (model === undefined) return;
    save(tier, model === INHERIT ? undefined : model, ctx);
  };

  pi.registerCommand("subagent", {
    description:
      "Subagent tiers and status: /subagent status · /subagent select [tier] [model]",
    getArgumentCompletions: (prefix) => {
      const [word, tier, ...rest] = prefix.trimStart().split(/\s+/);

      // Still typing the subcommand; accepting one adds the space for its arguments.
      if (tier === undefined) {
        return SUBCOMMANDS.filter(({ value }) =>
          value.startsWith(word ?? ""),
        ).map(({ value, description }) => ({
          value: `${value} `,
          label: value,
          description,
        }));
      }

      if (word !== "select") return null;

      if (rest.length === 0) {
        const tiers = loadTiers();
        return TIERS.filter((name) => name.startsWith(tier)).map((name) => ({
          value: `select ${name} `,
          label: name,
          description: tiers[name] ?? "inherit (session model)",
        }));
      }

      // The third word is the model; parseTier rejects anything but a tier there.
      if (rest.length > 1 || !parseTier(tier)) return null;
      const query = rest[0].toLowerCase();
      return [INHERIT, ...known]
        .filter((id) => id.toLowerCase().includes(query))
        .map((id) => ({ value: `select ${tier} ${id}`, label: id }));
    },
    handler: async (args, ctx) => {
      known = catalogue(ctx);
      const [verb, ...rest] = args.trim().split(/\s+/).filter(Boolean);

      if (!verb || verb === "status") {
        const data = snapshot(ctx);
        // The transcript renderer keeps the report readable in TUI; other modes
        // have only a notification.
        if (ctx.mode === "tui") pi.appendEntry<StatusReport>(STATUS_ENTRY, data);
        else ctx.ui.notify(render(data), "info");
        return;
      }

      if (verb === "select") {
        await select(rest, ctx);
        return;
      }

      ctx.ui.notify(
        `Unknown subcommand "${verb}".\n\nUse /subagent status or /subagent select [tier] [model].`,
        "warning",
      );
    },
  });

  // Runs are not tied to the turn that started them.
  pi.on("session_shutdown", () => {
    for (const controller of running) controller.abort();
    running.clear();
    runs.clear();
    inflight = 0;
    for (const key of Object.keys(totals) as (keyof Totals)[]) totals[key] = 0;
    paint();
  });
}

/**
 * The awaited outcomes, or undefined when the turn was interrupted first.
 * Interruption only ends the wait: the runs themselves are left alone.
 */
function waitFor(
  runs: Run[],
  signal?: AbortSignal,
): Promise<{ run: Run; outcome: Outcome }[] | undefined> {
  const done = Promise.all(
    runs.map(async (run) => ({ run, outcome: await run.promise })),
  );
  if (!signal) return done;
  if (signal.aborted) return Promise.resolve(undefined);

  return new Promise<{ run: Run; outcome: Outcome }[] | undefined>((resolve) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    void done.then((results) => {
      signal.removeEventListener("abort", onAbort);
      resolve(results);
    });
  });
}

/** Header plus body: the whole result in one string, for tool results and messages. */
function summarize(id: string, outcome: Outcome): string {
  const turns = `${outcome.turns} ${outcome.turns === 1 ? "turn" : "turns"}`;
  const header = `${ICON[outcome.status]} ${id} ${outcome.status} · ${duration(
    outcome.durationMs,
  )} · ${turns} · $${outcome.cost.toFixed(4)}`;
  // A run that failed late still shows what it managed to say.
  const body =
    [outcome.error, outcome.output].filter(Boolean).join("\n\n") ||
    "(no output)";
  return `${header}\n\n${body}`;
}

function duration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1_000)}s`;
}

type Style = (text: string) => string;

const turnsLabel = (n: number) => `${n} ${n === 1 ? "turn" : "turns"}`;

/** 3 significant digits with a magnitude suffix: 1.23M, 45.6K, 900. */
function count(n: number): string {
  const scale = (value: number) => Number(value.toPrecision(3));
  if (n >= 1_000_000) return `${scale(n / 1_000_000)}M`;
  if (n >= 1_000) return `${scale(n / 1_000)}K`;
  return String(Math.round(n));
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * `/subagent status`: tier routing, the runs in flight, and the session totals.
 * The same string fills the transcript entry in TUI and the notification
 * elsewhere, so `dim`/`bold` are injectable no-ops by default.
 */
function render(
  r: StatusReport,
  dim: Style = (text) => text,
  bold: Style = (text) => text,
): string {
  const runs = finished(r.totals);
  const lines = [
    `${bold("Subagents")} ${dim(`${r.running.length} running · ${runs} ${runs === 1 ? "run" : "runs"} this session`)}`,
  ];

  const labelW = Math.max(...TIERS.map((tier) => tier.length));
  lines.push("", bold("Tiers"));
  for (const tier of TIERS) {
    const model = r.tiers[tier];
    const inherits = `inherit${r.sessionModel ? ` (${r.sessionModel})` : ""}`;
    lines.push(`${tier.padEnd(labelW + 2)}${model ?? dim(inherits)}`);
  }

  if (r.running.length > 0) {
    const idW = Math.max(...r.running.map((run) => run.id.length));
    lines.push("", bold("Running"));
    for (const run of r.running) {
      const spent = `${turnsLabel(run.turns)} · ${duration(run.elapsedMs)} · $${run.cost.toFixed(4)}`;
      lines.push(
        `${run.id.padEnd(idW + 2)}${dim(`${run.tier ?? "session"} · `)}${run.model ?? "session model"}` +
          dim(` · ${spent}`),
      );
      // The task says what the run is doing; one line of it is enough here.
      const task = run.task.replace(/\s+/g, " ").trim();
      if (task) lines.push(`${" ".repeat(idW + 2)}${dim(truncate(task, 64))}`);
    }
  }

  lines.push("", bold("Session"));
  if (runs === 0) {
    lines.push(
      dim(
        r.running.length > 0
          ? "Nothing has finished yet."
          : "No subagent has run in this session.",
      ),
    );
  } else {
    const t = r.totals;
    lines.push(
      `${runs} ${runs === 1 ? "run" : "runs"} · ${t.completed} completed · ${t.failed} failed · ${t.aborted} aborted`,
      `${count(t.tokens)} output tokens · ${turnsLabel(t.turns)} · $${t.cost.toFixed(4)}`,
    );
  }

  return lines.join("\n");
}
