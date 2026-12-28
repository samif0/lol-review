import { readSnapshot as defaultRead } from './data.mjs';
import { getListen as defaultGetListen } from './platform/index.mjs';
import { aiClipProblem } from './ai-clips.mjs';
import { BREAK_S, matchupOf, plural } from './home-plan.mjs';
import { nudgeLiveChange } from './shell-patterns.mjs';

// The AI clips of a whole session: what Home says about them, and the words and order the AI clips
// page (clips.html) uses to go through them. The sidecar (get_session_clips) decides which games make
// up the session and lists the clips in the order to watch them: one learning objective at a time,
// the main one first, and the oldest game first within it. Only watchSessionClips reads anything.

const SAMPLE = 'sample-session-clips.json';
const ACTIVE = new Set(['queued', 'running']);
// A game that just ended: its recording is still being saved, and its search starts by itself after that.
const COMING = new Set([...ACTIVE, 'soon']);
// Why a search stopped, when the player can still have it done. A limit that has started over since comes as ''.
const AGAIN = new Set(['', 'quota', 'busy', 'needs_login', 'unavailable', 'failed', 'interrupted']);
// Why a game was not searched through, when the player can do something about it or should know.
const TELL = new Set(['busy', 'needs_login', 'not_allowed', 'unavailable']);

export const waits = clip => clip.state === 'new';

/** A get_session_clips reply as {games: Map by id, clips, playing, over}; null when it failed or makes no sense. */
export function readSession(reply) {
  if (!reply || String(reply.errorText || '').trim() || !Array.isArray(reply.games) || !Array.isArray(reply.clips)) return null;
  const games = new Map(reply.games.map(game => [game.gameId, game]));
  return { games, clips: reply.clips.filter(clip => games.has(clip.gameId)), playing: reply.playing === true, over: reply.over === true };
}

/** Clips still to look at: those of the session, or with `earlier` those of older games. */
export function waitingClips(session, earlier = false) {
  return session.clips.filter(clip => waits(clip) && session.games.get(clip.gameId).inSession !== earlier);
}

/** Where the clips come from: "5 games, for 3 learning objectives". */
export function clipsFrom(clips, earlier = false) {
  const games = new Set(clips.map(clip => clip.gameId)).size, objectives = new Set(clips.map(clip => clip.objectiveId)).size;
  return `${plural(games, earlier ? 'earlier game' : 'game')}, for ${plural(objectives, 'learning objective')}`;
}

// The daily limit stops every search the same way until it starts over at midnight UTC.
const midnightUtc = (now, days = 0) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days);
const limitUsed = session => [...session.games.values()].some(game => game.reason === 'quota' && game.search !== 'done');
/** How long to wait before asking again under a used up limit, in ms; 0 when there is none. */
export const limitLeft = (session, now = new Date()) => (limitUsed(session) ? midnightUtc(now, 1) - now.getTime() + 1000 : 0);
// "at 7:00 PM", or "Tuesday at 7:00 PM": in an evening west of Greenwich that hour has passed for today.
function limitEnds(now) {
  const end = new Date(midnightUtc(now, 1)), today = end.toDateString() === now.toDateString();
  return `${today ? '' : `${end.toLocaleDateString('en-US', { weekday: 'long' })} `}at ${end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

/**
 * Home's step: {waiting, from, earlier, over, ended, searching, missed, limit}, or null when there is nothing
 * to say. `earlier` means only older games still have clips, `over` that no game is likely to follow, and
 * `ended` is when the last game did, in Unix seconds. `searching` counts the games with a search to come,
 * and `missed` those whose search never started or stopped, when it can be done again. If the daily limit
 * stands in the way, `limit` says when it starts over.
 */
export function homeClips(reply, now = new Date()) {
  const session = readSession(reply);
  if (!session || session.playing) return null;
  const fresh = waitingClips(session);
  const clips = fresh.length ? fresh : waitingClips(session, true);
  const games = [...session.games.values()];
  const searching = games.filter(game => ACTIVE.has(game.search)).length;
  const open = games.filter(game => game.vodPath && (game.search === 'missed' || (game.search === 'failed' && AGAIN.has(game.reason))));
  const ended = Math.max(0, ...games.filter(game => game.inSession).map(game => game.endedAt || 0));
  // Nothing helps against a used up limit but waiting. Home says so right after the games, and later on only
  // when none of them has a clip.
  const limited = limitUsed(session);
  const news = now / 1000 - ended < BREAK_S || !session.clips.some(clip => session.games.get(clip.gameId).inSession);
  const missed = limited ? open.filter(game => game.inSession && news).length : open.length;
  // Between two games there is nothing to do about either.
  if (!clips.length && !(session.over && searching + missed)) return null;
  const earlier = !fresh.length && clips.length > 0;
  return { waiting: clips.length, from: clips.length ? clipsFrom(clips, earlier) : '', earlier, over: session.over, ended, searching, missed,
    limit: limited && missed ? limitEnds(now) : '' };
}

/** The next clip to look at after this one: the first that waits further down, else the first that waits. */
export function nextClip(clips, id) {
  const at = clips.findIndex(clip => clip.id === id);
  return clips.slice(at + 1).find(waits) || clips.find(waits) || null;
}

/** The clips under their learning objective, in the order they came: [{objectiveId, objective, clips}]. */
export function byObjective(clips) {
  const groups = new Map();
  for (const clip of clips) {
    if (!groups.has(clip.objectiveId)) groups.set(clip.objectiveId, { objectiveId: clip.objectiveId, objective: clip.objective, clips: [] });
    groups.get(clip.objectiveId).clips.push(clip);
  }
  return [...groups.values()];
}

const joined = names => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);

/**
 * What is still missing: `text` says it, `find` lists the games a search can be started for now, and
 * `searching` is true while one runs or waits. A game with nothing left to look for arrives as done and
 * never returns in `find`, because finding its clips again would search every objective a second time.
 */
export function searchNote(session, now = new Date()) {
  const games = [...session.games.values()], played = games.filter(game => game.inSession);
  const active = games.filter(game => COMING.has(game.search));
  const open = games.filter(game => !COMING.has(game.search) && game.search !== 'done');
  // The oldest first, but this session's before earlier ones, which could use up the limit it needs.
  const find = open.filter(game => game.vodPath).reverse().sort((a, b) => b.inSession - a.inSession);
  const limited = limitUsed(session);
  const lines = [];
  if (active.length) lines.push(session.playing ? `${plural(active.length, 'game')} left to search after your game.` : `Still looking through ${plural(active.length, 'game')}.`);
  if (find.length) {
    // Up to three games are named. The same matchup twice would not say which one.
    const names = new Set(find.map(matchupOf));
    lines.push(names.size === find.length && find.length <= 3 ? `Not fully searched: ${joined([...names])}.`
      : `${plural(find.length, 'game')} ${find.length === 1 ? 'is' : 'are'} not fully searched.`);
    // One reason speaks for all of them: a sign-in stops every game the same way. A recording that could
    // not be read is about its own game, unless every one of them says so.
    const reasons = find.map(game => game.reason);
    const reason = reasons.find(code => TELL.has(code)) || (reasons.every(code => code === 'video') ? 'video' : '');
    if (limited) lines.push(`Today's AI clip limit is used up. It resets ${limitEnds(now)}.`);
    else if (reason) lines.push(aiClipProblem(reason));
    else if (find.some(game => game.endedAt * 1000 < midnightUtc(now))) lines.push("Searching now uses today's AI clip limit.");
  }
  const unrecorded = open.filter(game => game.inSession && !game.vodPath).length;
  if (unrecorded) lines.push(`${plural(unrecorded, 'game')} ${unrecorded === 1 ? 'has' : 'have'} no recording on this computer.`);
  const lost = played.reduce((sum, game) => sum + (game.lost || 0), 0);
  if (lost) lines.push(`${plural(lost, 'clip')} can't be played, because ${lost === 1 ? 'its' : 'their'} recording is not on this computer.`);
  return { text: lines.join(' '), find: limited ? [] : find.map(game => game.gameId), searching: active.length > 0 };
}

/**
 * Follows the session's clips for Home, like watchPatternTrend: reads them now, drops the step at once
 * when champ select or a game starts, and asks again when it ends or a search moves on. A failed read
 * changes nothing and is tried again. onChange runs only when the step would really look different, so Home
 * keeps its focus.
 */
export function watchSessionClips(onChange, { read = defaultRead, getListen = defaultGetListen, timers = globalThis, waitMs = 3000, againMs = 60_000 } = {}) {
  let asked = 0, shown = 'null', timer = null, again = null;
  const say = clips => {
    const next = JSON.stringify(clips);
    if (next === shown) return;
    shown = next;
    onChange(clips);
  };
  // Some things change without an event: a pause grows long, a search that should have started did not, the
  // daily limit starts over. A game that is on ends with one.
  function untilAsked(session) {
    timers.clearTimeout(again);
    const open = !session || [...session.games.values()].some(game => game.search === 'soon' || (game.inSession && !session.over));
    const wait = session?.playing ? 0 : open ? againMs : limitLeft(session);
    again = wait > 0 ? timers.setTimeout(() => { void refresh(); }, wait) : null;
  }
  async function refresh() {
    const mine = ++asked;
    let reply = null;
    try { reply = await read('check_session_clips', SAMPLE); } catch (_) { reply = null; }
    if (mine !== asked) return;
    const session = readSession(reply);
    untilAsked(session);
    if (session) say(homeClips(reply));
  }
  function onLive(message) {
    // The League client opening or closing says whether another game may follow.
    const change = message?.type === 'lcuConnection' ? 'ask' : nudgeLiveChange(message);
    if (change === 'hide') { asked += 1; timers.clearTimeout(again); say(null); }
    else if (change === 'ask') void refresh();
    // A search reports many small steps; one read a few seconds later covers them.
    else if (message?.type === 'aiClipsProgress' && !timer) timer = timers.setTimeout(() => { timer = null; void refresh(); }, waitMs);
  }
  async function follow() {
    let listen = null;
    try { listen = await getListen(); } catch (_) { listen = null; }
    if (!listen) return;
    try { await listen('lcu-event', event => onLive(event?.payload)); } catch (_) { /* the next visit to Home asks again */ }
  }
  const first = refresh();
  return { refresh, onLive, first, ready: Promise.all([first, follow()]) };
}
