/**
 * AI clip finding: the desktop sends still frames of the player's own recording
 * and gets back the moments that match a learning objective.
 *
 *   GET  /ai-clips/status   may this account use it, and today's count
 *   POST /ai-clips/plan     objective text -> what counts and which part of the game
 *   POST /ai-clips/scan     many small frames -> moments worth a closer look
 *   POST /ai-clips/look     a few larger frames around one moment -> yes or no
 *
 * The model, prompts, output limits and answer shapes are fixed here, so the
 * routes can't be used as a general relay for the API key. Only accounts with an
 * ai_clip_users row get in, every request counts against a daily cap, and
 * nothing sent or answered is stored or logged.
 *
 * Scan and look bodies are text/plain: line 1 is a JSON header, and every
 * following line is one base64 JPEG, in the order of the header's `times`.
 */

import Anthropic from "@anthropic-ai/sdk";
import { jsonResponse, mediaTypeOf, parseStrictInt, readSmallBody } from "./http";
import { opsFlagOn } from "./ops-flags";
import { Env } from "./types";
import { aiClipsLimitOrDeny } from "./user-limits";

export const AI_CLIPS_MODEL = "claude-sonnet-5-6";
export const AI_CLIPS_USER_DAILY_REQUESTS = 100;
export const AI_CLIPS_DAILY_REQUESTS = 150;
export const AI_CLIPS_MAX_SCAN_FRAMES = 70;
export const AI_CLIPS_MAX_LOOK_FRAMES = 12;
export const AI_CLIPS_MAX_BODY_BYTES = 12 * 1024 * 1024;
/** The most frames one run may scan; a longer stretch gets wider spacing. */
export const AI_CLIPS_MAX_RUN_FRAMES = 350;
export const AI_CLIPS_MAX_CLIPS = 5;

const PLAN_MAX_BODY_BYTES = 8192;
const MAX_GAME_SECONDS = 3 * 3600;
const MIN_RANGE_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 150_000;
/** The deciding second a close look names must be this near the moment it was asked about. */
const LOOK_DRIFT_SECONDS = 15;
const JPEG_BASE64 = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/;

const SYSTEM =
  "You review League of Legends recordings for the player whose screen this is. Their champion is " +
  "the one the camera follows, with its portrait and abilities at the bottom centre. The game clock is " +
  "at the top right and the minimap is at the bottom right. Chat is covered on purpose. " +
  "Describe only what the frames show. If something is not visible, do not guess it.";

const PLAN_SYSTEM =
  "You set up a search through a recording of one League of Legends game. Given the player's learning " +
  "objective, say which moments on screen count and which part of the game to search.";

const PLAN_EXAMPLES = `Two objectives that were set up well:

"Review first 5 trades in lane": what_counts "A trade: the player and an enemy laner damage each other in lane. It is not a trade when only one side takes damage." start_s 90, end_s 840, pace "fast", order "first", max_clips 5.

"Review mid game fights": what_counts "A fight with several champions that the player took part in, arrived late to, or should have avoided. The player getting caught alone is not a team fight." start_s 840, end_s the end of the game, pace "slow", order "best", max_clips 5.`;

const PLAN_RULES = `Fill in:
- visible: false when nothing in a recording could show this objective (for example, sleeping earlier).
- what_counts: at most 60 words. Say what must be visible for a moment to count, then what looks similar but does not count.
- start_s and end_s: the part of the game to search, in game-clock seconds. Lane phase is about 90 to 840. Search the whole game only when the objective needs it.
- pace: "fast" when the moment lasts a few seconds, "slow" when it lasts longer.
- order: "first" when the objective asks for the earliest ones, otherwise "best".
- max_clips: the number the objective names, at most 5. Use 5 when it names none.`;

const object = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const PLAN_SCHEMA = object({
  visible: { type: "boolean" },
  what_counts: { type: "string" },
  start_s: { type: "integer" },
  end_s: { type: "integer" },
  pace: { type: "string", enum: ["fast", "slow"] },
  order: { type: "string", enum: ["first", "best"] },
  max_clips: { type: "integer" },
});

const SCAN_SCHEMA = object({
  moments: { type: "array", items: object({ clock: { type: "string" }, what: { type: "string" } }) },
});

// The reason is asked for because it makes the yes or no better; it is not returned.
const LOOK_SCHEMA = object({
  shows_objective: { type: "boolean" },
  confidence: { type: "integer" },
  key_moment: { type: "string" },
  reason: { type: "string" },
});

// ── small helpers ──────────────────────────────────────────────────────────

const badRequest = (message: string) => jsonResponse({ error: "bad_request", message }, 400);

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function clock(seconds: number): string {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** "m:ss" or "h:mm:ss" to seconds; null for anything else. */
export function parseClock(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{1,3}(:\d{2}){1,2}$/.test(value.trim())) return null;
  return value.trim().split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

function dailyCap(value: string | undefined, fallback: number): number {
  return value !== undefined && /^\d{1,6}$/.test(value) ? Number(value) : fallback;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function quotaReached(nowMs: number): Response {
  const wait = 86400 - (Math.floor(nowMs / 1000) % 86400);
  return jsonResponse(
    { error: "ai_clips_quota", message: "Today's clip finding limit is reached. Try again tomorrow." },
    429,
    { "Retry-After": String(wait) },
  );
}

function unavailable(): Response {
  return jsonResponse({ error: "ai_clips_unavailable", message: "Clip finding is not available right now." }, 503);
}

// ── access and daily caps ──────────────────────────────────────────────────

async function isAllowed(db: D1Database, userId: number): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 AS ok FROM ai_clip_users WHERE user_id = ?1 LIMIT 1").bind(userId).first());
}

async function isOn(env: Env): Promise<boolean> {
  return env.AI_CLIPS === "1" && !!env.ANTHROPIC_API_KEY && (await opsFlagOn(env, "ai_clips"));
}

// One statement, so two requests at once can't both take the last slot.
const CLAIM_SQL =
  "INSERT INTO ai_clip_usage (user_id, day, requests) SELECT ?1, ?2, 1 WHERE ?3 > 0 AND (SELECT COALESCE(SUM(requests), 0) FROM ai_clip_usage WHERE day = ?2) < ?4 ON CONFLICT (user_id, day) DO UPDATE SET requests = requests + 1 WHERE requests < ?3 RETURNING requests";

async function claimRequest(env: Env, userId: number, day: string): Promise<boolean> {
  const perUser = dailyCap(env.AI_CLIPS_USER_DAILY_REQUESTS, AI_CLIPS_USER_DAILY_REQUESTS);
  const total = dailyCap(env.AI_CLIPS_DAILY_REQUESTS, AI_CLIPS_DAILY_REQUESTS);
  return !!(await env.DB.prepare(CLAIM_SQL).bind(userId, day, perUser, total).first());
}

/** Bookkeeping after the call: a failure here must not lose the answer. */
async function record(env: Env, sql: string, ...args: unknown[]): Promise<void> {
  try {
    await env.DB.prepare(sql).bind(...args).run();
  } catch (err) {
    console.error(JSON.stringify({ scope: "ai_clips.usage", error: (err as Error)?.message ?? String(err) }));
  }
}

/** Drop ai_clip_usage rows older than 7 days (UTC). */
export async function pruneAiClipUsage(env: Env, nowMs = Date.now()): Promise<void> {
  await env.DB.prepare("DELETE FROM ai_clip_usage WHERE day < ?1").bind(utcDay(nowMs - 7 * 86400_000)).run();
}

// ── the model call ─────────────────────────────────────────────────────────

interface Ask {
  system: string;
  content: Anthropic.Beta.Messages.BetaContentBlockParam[];
  effort: "low" | "medium";
  maxTokens: number;
  schema: Record<string, unknown>;
}

/** One counted request. A parsed answer, or the error response to send back. */
async function ask<T>(env: Env, userId: number, a: Ask): Promise<T | Response> {
  const nowMs = Date.now();
  const day = utcDay(nowMs);
  if (!(await claimRequest(env, userId, day))) return quotaReached(nowMs);

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: REQUEST_TIMEOUT_MS });
  let reply: Anthropic.Beta.Messages.BetaMessage;
  try {
    reply = await client.beta.messages.create({
      model: AI_CLIPS_MODEL,
      max_tokens: a.maxTokens,
      system: a.system,
      messages: [{ role: "user", content: a.content }],
      output_config: { effort: a.effort, format: { type: "json_schema", schema: a.schema } },
      // A refused request is answered by the fallback Anthropic picks for that refusal.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
  } catch (err) {
    const status = err instanceof Anthropic.APIError ? err.status : undefined;
    console.error(JSON.stringify({ scope: "ai_clips.ask", kind: (err as Error)?.name, status: status ?? null }));
    // An HTTP error was not billed, so it gives its slot back. A timeout may have been.
    if (status !== undefined) {
      await record(env, "UPDATE ai_clip_usage SET requests = requests - 1 WHERE user_id = ?1 AND day = ?2 AND requests > 0", userId, day);
    }
    // Our key, credits or request shape: trying again won't help.
    if (status !== undefined && status < 500 && status !== 408 && status !== 409 && status !== 429) return unavailable();
    return jsonResponse({ error: "ai_clips_busy", message: "Clip finding is busy. Try again in a moment." }, 503, { "Retry-After": "30" });
  }

  await record(
    env,
    "UPDATE ai_clip_usage SET input_tokens = input_tokens + ?3, output_tokens = output_tokens + ?4 WHERE user_id = ?1 AND day = ?2",
    userId, day, reply.usage.input_tokens, reply.usage.output_tokens,
  );
  if (reply.stop_reason === "end_turn") {
    try {
      return JSON.parse(reply.content.map((b) => (b.type === "text" ? b.text : "")).join("")) as T;
    } catch { /* falls through to no_answer */ }
  }
  console.error(JSON.stringify({ scope: "ai_clips.no_answer", stop_reason: reply.stop_reason }));
  return jsonResponse({ error: "no_answer", message: "No usable answer for these frames." }, 422);
}

// ── request parsing ────────────────────────────────────────────────────────

function goalOf(h: Record<string, unknown>): string | null {
  const title = text(h.objective, 200);
  const counts = text(h.what_counts, 800);
  if (!title || !counts) return null;
  const champion = text(h.champion, 40) || "unknown";
  const role = text(h.role, 20).toLowerCase() || "unknown role";
  return `The player is ${champion} (${role}). Their learning objective: "${title}". What counts: ${counts}`;
}

interface FrameRequest {
  header: Record<string, unknown>;
  goal: string;
  times: number[];
  content: Anthropic.Beta.Messages.BetaContentBlockParam[];
}

async function readFrames(request: Request, maxFrames: number): Promise<FrameRequest | Response> {
  if (mediaTypeOf(request) !== "text/plain") return badRequest("body must be text/plain");
  const declared = parseStrictInt(request.headers.get("Content-Length"));
  if (declared === null || declared < 1) return jsonResponse({ error: "length_required" }, 411);
  if (declared > AI_CLIPS_MAX_BODY_BYTES) return jsonResponse({ error: "payload_too_large" }, 413);

  const lines = (await request.text()).split("\n");
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    return badRequest("line 1 must be a JSON header");
  }
  const goal = header && typeof header === "object" ? goalOf(header) : null;
  if (!goal) return badRequest("objective and what_counts are required");

  const frames = lines.slice(1);
  const times = header.times;
  if (!Array.isArray(times) || times.length === 0 || times.length > maxFrames || times.length !== frames.length) {
    return badRequest(`send 1 to ${maxFrames} frames, one time each`);
  }
  const content: FrameRequest["content"] = [];
  for (let i = 0; i < frames.length; i++) {
    const t = times[i];
    if (typeof t !== "number" || !(t >= 0 && t <= MAX_GAME_SECONDS) || (i > 0 && t <= times[i - 1])) {
      return badRequest("times must be increasing game-clock seconds");
    }
    if (!JPEG_BASE64.test(frames[i])) return badRequest("every frame must be a base64 JPEG");
    content.push({ type: "text", text: `Game clock ${clock(t)}:` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: frames[i] } });
  }
  return { header, goal, times: times as number[], content };
}

/** Kills, deaths and assists the game itself reported, as a hint for the scan. */
function eventHint(events: unknown, from: number, to: number): string {
  if (!Array.isArray(events)) return "";
  const known = events
    .filter((e): e is { t: number; kind: string } =>
      !!e && typeof e.t === "number" && e.t >= from && e.t <= to && ["kill", "death", "assist"].includes(e.kind))
    .slice(0, 40)
    .map((e) => `${e.kind} at ${clock(e.t)}`);
  return known.length === 0
    ? ""
    : `\n\nThe game's own log for the player in this stretch: ${known.join(", ")}. Use it to find moments; one of these alone does not mean the moment counts.`;
}

// ── handlers ───────────────────────────────────────────────────────────────

export async function handleAiClipsStatus(env: Env, userId: number): Promise<Response> {
  if (!(await isAllowed(env.DB, userId))) return jsonResponse({ allowed: false, on: false }, 200);
  const row = await env.DB.prepare("SELECT requests FROM ai_clip_usage WHERE user_id = ?1 AND day = ?2")
    .bind(userId, utcDay(Date.now())).first<{ requests: number }>();
  return jsonResponse({
    allowed: true,
    on: await isOn(env),
    requests_today: row?.requests ?? 0,
    requests_limit: dailyCap(env.AI_CLIPS_USER_DAILY_REQUESTS, AI_CLIPS_USER_DAILY_REQUESTS),
  }, 200);
}

async function plan(request: Request, env: Env, userId: number): Promise<Response> {
  const raw = await readSmallBody(request, PLAN_MAX_BODY_BYTES);
  if (raw === null) return jsonResponse({ error: "payload_too_large" }, 413);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    return badRequest("body must be JSON");
  }
  const title = text(body?.objective, 200);
  const duration = body?.duration_s;
  if (!title) return badRequest("objective is required");
  if (typeof duration !== "number" || !(duration >= 300 && duration <= MAX_GAME_SECONDS)) {
    return badRequest("duration_s must be 300 to 10800");
  }
  const details = text(body.details, 800);
  const role = text(body.role, 20).toLowerCase() || "unknown role";

  const answer = await ask<{
    visible: boolean; what_counts: string; start_s: number; end_s: number; pace: string; order: string; max_clips: number;
  }>(env, userId, {
    system: PLAN_SYSTEM,
    content: [{
      type: "text",
      text: `${PLAN_EXAMPLES}\n\n${PLAN_RULES}\n\nThe player's role is ${role}. The game lasted ${Math.floor(duration)} seconds.\n` +
        `Their objective: "${title}"${details ? `\nTheir own notes on it: "${details}"` : ""}`,
    }],
    effort: "medium",
    maxTokens: 4000,
    schema: PLAN_SCHEMA,
  });
  if (answer instanceof Response) return answer;

  const counts = text(answer.what_counts, 800);
  if (!answer.visible || !counts) return jsonResponse({ visible: false }, 200);
  const end = clamp(answer.end_s, 0, duration);
  const start = clamp(answer.start_s, 0, duration);
  // The game ended before the part this objective is about.
  if (end - start < MIN_RANGE_SECONDS) return jsonResponse({ visible: true, too_short: true }, 200);
  const every = Math.max(answer.pace === "fast" ? 3 : 5, Math.ceil((end - start) / AI_CLIPS_MAX_RUN_FRAMES));
  return jsonResponse({
    visible: true,
    what_counts: counts,
    start_s: Math.floor(start),
    end_s: Math.floor(end),
    every_s: every,
    order: answer.order === "first" ? "first" : "best",
    max_clips: clamp(Math.floor(answer.max_clips), 1, AI_CLIPS_MAX_CLIPS),
  }, 200);
}

async function scan(request: Request, env: Env, userId: number): Promise<Response> {
  const r = await readFrames(request, AI_CLIPS_MAX_SCAN_FRAMES);
  if (r instanceof Response) return r;
  const from = r.times[0];
  const to = r.times[r.times.length - 1];
  const spacing = r.times.length > 1 ? Math.round(r.times[1] - from) : 0;
  const answer = await ask<{ moments: { clock: string }[] }>(env, userId, {
    system: SYSTEM,
    content: [...r.content, {
      type: "text",
      text: `${r.goal}\n\nThese stills are ${spacing} seconds apart. List up to 4 moments that look ` +
        `most worth a closer look for this objective, ${r.header.order === "first" ? "earliest" : "best"} first. For each, give the game clock ` +
        `as m:ss and a few words on what is visible. Return an empty list if there are none.${eventHint(r.header.events, from, to)}`,
    }],
    effort: "low",
    maxTokens: 6000,
    schema: SCAN_SCHEMA,
  });
  if (answer instanceof Response) return answer;
  const moments = (answer.moments ?? [])
    .map((m) => parseClock(m.clock))
    .filter((t): t is number => t !== null && t >= Math.floor(from) && t <= Math.ceil(to))
    .slice(0, 4);
  return jsonResponse({ moments }, 200);
}

async function look(request: Request, env: Env, userId: number): Promise<Response> {
  const r = await readFrames(request, AI_CLIPS_MAX_LOOK_FRAMES);
  if (r instanceof Response) return r;
  const at = r.header.at;
  if (typeof at !== "number" || !(at >= 0 && at <= MAX_GAME_SECONDS)) return badRequest("at is required");
  const answer = await ask<{ shows_objective: boolean; confidence: number; key_moment: string }>(env, userId, {
    system: SYSTEM,
    content: [...r.content, {
      type: "text",
      text: `${r.goal}\n\nThese stills are 2 seconds apart. Is this moment worth the player's time to review ` +
        "for this objective? It can show the objective done well or badly. Give confidence from 0 to 100, " +
        "the game clock of the deciding second as m:ss, and a reason of at most 30 words that names " +
        "something visible and its time. Say no when the frames do not settle it.",
    }],
    effort: "medium",
    maxTokens: 4000,
    schema: LOOK_SCHEMA,
  });
  if (answer instanceof Response) return answer;
  const key = parseClock(answer.key_moment);
  return jsonResponse({
    shows: answer.shows_objective === true,
    confidence: clamp(Math.round(answer.confidence) || 0, 0, 100),
    at: key !== null && Math.abs(key - at) <= LOOK_DRIFT_SECONDS ? key : at,
  }, 200);
}

const STEPS: Record<string, (request: Request, env: Env, userId: number) => Promise<Response>> = {
  "/ai-clips/plan": plan,
  "/ai-clips/scan": scan,
  "/ai-clips/look": look,
};

export async function handleAiClipsStep(request: Request, env: Env, userId: number, path: string): Promise<Response> {
  const step = STEPS[path];
  if (!step) return jsonResponse({ error: "not_found" }, 404);
  if (!(await isAllowed(env.DB, userId))) return jsonResponse({ error: "not_allowed" }, 403);
  if (!(await isOn(env))) return unavailable();
  return aiClipsLimitOrDeny(userId) ?? step(request, env, userId);
}
