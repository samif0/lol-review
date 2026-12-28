import { readSnapshot as defaultRead } from './data.mjs';
import { getListen as defaultGetListen } from './platform/index.mjs';
import { aiClipProblem } from './ai-clips.mjs';
import { matchupOf, plural } from './home-plan.mjs';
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
const AGAIN = new Set(['', 'busy', 'needs_login', 'unavailable', 'failed', 'interrupted']);
// Why a game was not searched through, when the player can do something about it or should know.
const TELL = new Set(['busy', 'needs_login', 'not_allowed', 'unavailable', 'video']);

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
const limitUsed = games => games.some(game => game.reason === 'quota' && game.search !== 'done');

/**
 * Home's step: {waiting, from, earlier, over, ended, searching, missed}, or null when there is nothing to
 * say. `earlier` means only older games still have clips, `over` that no game is likely to follow, and
 * `ended` is when the last game did, in Unix seconds. `searching` counts the games with a search to come,
 * and `missed` those whose search never started or stopped, when it can be started now.
 */
export function homeClips(reply) {
  const session = readSession(reply);
  if (!session || session.playing) return null;
  const now = waitingClips(session);
  const clips = now.length ? now : waitingClips(session, true);
  const games = [...session.games.values()];
  const searching = games.filter(game => ACTIVE.has(game.search)).length;
  const missed = limitUsed(games) ? 0 : games.filter(game => game.vodPath
    && (game.search === 'missed' || (game.search === 'failed' && AGAIN.has(game.reason)))).length;
  // Between two games there is nothing to do about either.
  if (!clips.length && !(session.over && searching + missed)) return null;
  const earlier = !now.length && clips.length > 0;
  const ended = Math.max(0, ...games.filter(game => game.inSession).map(game => game.endedAt || 0));
  return { waiting: clips.length, from: clips.length ? clipsFrom(clips, earlier) : '', earlier, over: session.over, ended, searching, missed };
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

const midnightUtc = (now, days = 0) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days);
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
  const limited = limitUsed(games);
  const lines = [];
  if (active.length) lines.push(session.playing ? `${plural(active.length, 'game')} left to search after your game.` : `Still looking through ${plural(active.length, 'game')}.`);
  if (find.length) {
    // Up to three games are named. The same matchup twice would not say which one.
    const names = new Set(find.map(matchupOf));
    lines.push(names.size === find.length && find.length <= 3 ? `Not fully searched: ${joined([...names])}.`
      : `${plural(find.length, 'game')} ${find.length === 1 ? 'is' : 'are'} not fully searched.`);
    // One reason speaks for all of them: a sign-in stops every game the same way.
    const reason = find.map(game => game.reason).find(code => TELL.has(code));
    if (limited) lines.push(`Today's AI clip limit is used up. It resets at ${new Date(midnightUtc(now, 1)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`);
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
 * when champ select or a game starts, and asks again when it ends or a search moves on. A failed read says
 * nothing. onChange runs only when the step would really look different, so Home keeps its focus.
 */
export function watchSessionClips(onChange, { read = defaultRead, getListen = defaultGetListen, timers = globalThis, waitMs = 3000, overMs = 60_000 } = {}) {
  let asked = 0, shown = 'null', timer = null, ending = null;
  const say = clips => {
    const next = JSON.stringify(clips);
    if (next === shown) return;
    shown = next;
    onChange(clips);
  };
  // No event says that the player has stopped playing: a pause only grows long. Until it has, ask again.
  function untilOver(session) {
    timers.clearTimeout(ending);
    const open = session && !session.over && !session.playing && [...session.games.values()].some(game => game.inSession);
    ending = open ? timers.setTimeout(() => { void refresh(); }, overMs) : null;
  }
  async function refresh() {
    const mine = ++asked;
    let reply = null;
    try { reply = await read('get_session_clips', SAMPLE); } catch (_) { reply = null; }
    if (mine !== asked) return;
    untilOver(readSession(reply));
    say(homeClips(reply));
  }
  function onLive(message) {
    // The League client opening or closing says whether another game may follow.
    const change = message?.type === 'lcuConnection' ? 'ask' : nudgeLiveChange(message);
    if (change === 'hide') { asked += 1; untilOver(null); say(null); }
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
