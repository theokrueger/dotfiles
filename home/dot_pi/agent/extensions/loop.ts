/**
 * `/loop` — keep working until an evaluator agrees the goal is met.
 *
 *   /loop <condition>   evaluate against this condition each turn
 *   /loop on            evaluate against the last user message
 *   /loop off           stop now
 *   /loop interactive   toggle whether the agent may ask the user
 *   /loop               current state and last verdict
 *
 * There is no completion tool. After every turn a judge call (same model, no tools,
 * transcript only) returns met / not_yet / impossible, and "not yet" continues with
 * its reason as the next instruction, so completion rests on what the transcript
 * proves rather than on the agent declaring itself done. The loop also stops at the
 * cap, after a few turns with no tool call, or when the evaluator does not answer.
 *
 *   /loop all tests in test/auth pass and `npm test -- test/auth` exits 0
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { AgentMessage, Message } from "@earendil-works/pi-ai";

const STATUS_KEY = "20loop";
const QUESTION_TOOL = "ask_user";
const GOAL_TYPE = "loop-goal";
const ACTIONS = ["on", "goal", "off", "interactive"];

const LOOP_CAP = 25; // a task that needs more is not one the loop can finish
const GOAL_LIMIT = 4000; // a condition, not an essay
const JUDGE_MESSAGES = 40; // recent turns carry the evidence
const JUDGE_MAX_TOKENS = 300;
const IDLE_LIMIT = 3; // text-only turns before the loop admits it is spinning

const JUDGE_PROMPT = `You judge whether an autonomous coding agent has met its goal, from the transcript only. You cannot run commands or read files.
"met" needs the check the goal names visible with a passing result; the agent saying it is done is not evidence. "not_yet" covers missing or failing proof. "impossible" is for a condition that cannot hold as written — contradictory requirements, missing access. Difficulty is not impossibility.
Reply with exactly one of met, not_yet, or impossible on the first line, then one sentence naming the missing evidence or the next state to reach.`;

interface Judgment {
  verdict: "met" | "not_yet" | "impossible";
  reason: string;
}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const oneLine = (text: string, max: number) =>
  clip(text.replace(/\s+/g, " ").trim(), max);

/** First line is the verdict, the rest is the reason the agent acts on. */
function parseVerdict(text: string): Judgment {
  const [head = "", ...rest] = text.trim().split(/\n+/);
  // Underscore padding makes "met" become "_met_", so "unmet" cannot match.
  const flat = `_${head.toLowerCase().replace(/[^a-z]+/g, "_")}_`;
  const reason = oneLine(rest.join(" ") || head, 200);
  if (flat.includes("impossible")) return { verdict: "impossible", reason };
  if (flat.includes("not_yet") || flat.includes("not_met"))
    return { verdict: "not_yet", reason };
  return { verdict: flat.includes("_met_") ? "met" : "not_yet", reason };
}

/** The last turn's assistant message, or undefined before the first one. */
const lastAssistant = (messages: readonly AgentMessage[]) =>
  messages.findLast((message) => message.role === "assistant");

/** The last user text on the branch: the default completion condition. */
function lastUserText(entries: readonly SessionEntry[]): string {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string") return content.trim();
    return content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
      .trim();
  }
  return "";
}

export default function (pi: ExtensionAPI) {
  let active = false;
  let interactive = false;
  let goal = ""; // the completion condition while looping
  let iterations = 0;
  let idleTurns = 0;
  let lastJudgment: Judgment | undefined;

  const progress = () =>
    `loop ${iterations}/${LOOP_CAP} (${interactive ? "ask" : "no-ask"})`;

  const renderStatus = (ctx: ExtensionContext) =>
    ctx.ui.setStatus(STATUS_KEY, active ? progress() : undefined);

  const reset = () => {
    iterations = 0;
    idleTurns = 0;
    lastJudgment = undefined;
  };

  const stop = (ctx: ExtensionContext, notice?: string) => {
    active = false;
    goal = "";
    reset();
    renderStatus(ctx);
    if (notice) ctx.ui.notify(notice, "info");
  };

  const start = (ctx: ExtensionContext, condition: string) => {
    active = true;
    goal = condition;
    reset();
    renderStatus(ctx);
    const tone = interactive ? "interactive" : "non-interactive";
    ctx.ui.notify(
      `Loop started (max ${LOOP_CAP} loops), ${tone}, goal: ${oneLine(condition, 80)}`,
      "info",
    );
  };

  /** One judge call: the goal, the recent transcript, a verdict. */
  const judge = async (
    ctx: ExtensionContext,
    messages: readonly Message[],
  ): Promise<Judgment | undefined> => {
    if (!ctx.model || !goal) return undefined;
    try {
      const reply = await ctx.modelRegistry.complete(
        ctx.model,
        {
          systemPrompt: JUDGE_PROMPT,
          messages: [
            ...messages.slice(-JUDGE_MESSAGES).filter((m) => m.role !== "system"),
            {
              role: "user",
              content: `GOAL (definition of done):\n${goal}\n\nReturn the verdict.`,
              timestamp: Date.now(),
            },
          ],
        },
        { maxTokens: JUDGE_MAX_TOKENS, temperature: 0, signal: ctx.signal },
      );
      if (reply.stopReason === "error" || reply.stopReason === "aborted")
        return undefined;
      const text = reply.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      return parseVerdict(text);
    } catch {
      return undefined;
    }
  };

  /** The message that keeps the next turn going, carrying the judge's reason. */
  const nudge = (judgment: Judgment) =>
    `Goal not yet met — ${judgment.reason}

Goal: ${oneLine(goal, 200)}

Take the next concrete step, then surface its evidence: run the check the goal names and show the result. The evaluator only reads the transcript, so an unverified claim does not count.

${
  interactive
    ? "Ask the user if you need input."
    : "Do not ask the user; decide, note the assumption, and keep working."
}`;

  pi.registerCommand("loop", {
    description: "Loop until an evaluator confirms the goal is met.",
    getArgumentCompletions: (prefix) =>
      ACTIONS.filter((value) => value.startsWith(prefix)).map((value) => ({
        value,
        label: value,
      })),
    handler: (args, ctx) => {
      const text = args.trim();

      if (text === "off") {
        if (active) return stop(ctx, `Loop stopped manually after ${iterations} loop(s).`);
        return ctx.ui.notify("Loop is not running.", "info");
      }

      if (text === "interactive") {
        interactive = !interactive;
        renderStatus(ctx);
        return ctx.ui.notify(
          `Loop interactivity: ${interactive ? "on" : "off"}.`,
          "info",
        );
      }

      // `/loop on` evaluates against the request that got us here.
      if (text === "on") {
        const request = lastUserText(ctx.sessionManager.getBranch());
        if (!request)
          return ctx.ui.notify(
            "No user message to evaluate against yet. Use /loop <condition>.",
            "warning",
          );
        return start(ctx, clip(request, GOAL_LIMIT));
      }

      if (text === "goal")
        return ctx.ui.notify(
          "Use /loop <condition>, e.g. /loop all tests pass.",
          "warning",
        );

      // `/loop <condition>`, with `goal <condition>` accepted for old habits.
      const condition = clip(text.replace(/^goal\s+/, ""), GOAL_LIMIT);
      if (condition) {
        start(ctx, condition);
        if (!ctx.isIdle())
          return ctx.ui.notify(
            "Current turn is still running; the goal applies from the next turn.",
            "info",
          );
        pi.sendUserMessage(condition);
        return;
      }

      // Bare /loop: the current state.
      if (!active)
        return ctx.ui.notify(
          "Loop is off. Start it with /loop <condition> or /loop on.",
          "info",
        );
      const verdict = lastJudgment
        ? `\nLast verdict: ${lastJudgment.verdict.replace("_", " ")} — ${lastJudgment.reason}`
        : "";
      ctx.ui.notify(`${progress()}\nGoal: ${goal}${verdict}`, "info");
    },
  });

  // Interactive off: refuse the question tool so the loop cannot stall on a prompt.
  pi.on("tool_call", (event) => {
    if (!active || interactive) return;
    if (event.toolName !== QUESTION_TOOL) return;
    return {
      block: true,
      reason:
        `${event.toolName} is disabled: interactive mode is off (/loop interactive). ` +
        "Decide yourself, note the assumption, and keep working.",
    };
  });

  // Prompt rules live here because this fires once per run, so the goal text is
  // stable and stays on the cached prefix; the per-turn nudge restates it.
  pi.on("before_agent_start", (event) => {
    if (!active) return;
    const guidelines = event.systemPromptOptions.promptGuidelines;
    guidelines.push(
      `Goal mode is active. The loop runs until this condition is met: ${goal}`,
      "Prove progress with tool output: run the check the goal names and show its result. An independent evaluator reads only the transcript, so an unverified claim does not count.",
    );
    if (!interactive)
      guidelines.push(
        "Loop mode is running with interactive off: do not ask the user anything and do not wait for approval. " +
          "ask_user is disabled. Pick the most reasonable option, state the assumption, " +
          "and keep working until the evaluator reports the goal met.",
      );
  });

  // The whole loop: fires only when the run would otherwise end.
  pi.on("agent_before_settle", async (event, ctx) => {
    if (!active) return;
    // Aborted runs normally skip this boundary; treat a late abort as a stop.
    if (event.outcome === "aborted") return stop(ctx);
    // Do NOT gate on event.context.canContinue: it is computed before the entries
    // we return are committed, so it is false whenever the last message is the
    // assistant's — exactly the case we are here to handle. Pi re-checks it.

    // A turn that only talked is a turn the loop cannot build on.
    const acted = lastAssistant(event.context.contextMessages)?.content.some(
      (part) => part.type === "toolCall",
    );
    idleTurns = acted ? 0 : idleTurns + 1;
    if (idleTurns >= IDLE_LIMIT)
      return stop(ctx, `Loop stopped: ${IDLE_LIMIT} turns with no tool call.`);

    // There is no claim to fall back on, so a failed judge ends the loop.
    const judgment = await judge(ctx, event.context.llmMessages);
    if (!judgment) return stop(ctx, "Loop stopped: the evaluator did not answer.");
    lastJudgment = judgment;
    iterations += 1;
    renderStatus(ctx);

    const entry = (content: string) => ({
      type: "custom_message" as const,
      customType: GOAL_TYPE,
      content,
      display: true,
    });

    if (judgment.verdict !== "not_yet") {
      const met = judgment.verdict === "met";
      stop(
        ctx,
        met
          ? `Goal met after ${iterations} loop(s).`
          : `Goal cannot be met: ${judgment.reason}`,
      );
      const headline = met ? "**Goal met.**" : "**Goal cannot be met.**";
      return {
        entries: [...event.entries, entry(`${headline} ${judgment.reason}`)],
      };
    }

    if (iterations >= LOOP_CAP)
      return stop(ctx, `Loop stopped at the ${LOOP_CAP}-loop cap.`);

    return {
      entries: [...event.entries, entry(nudge(judgment))],
      continue: true,
    };
  });

  // Don't leak loop state across /new, /resume, /fork or /reload.
  pi.on("session_start", (_event, ctx) => {
    interactive = false;
    stop(ctx);
  });
}
