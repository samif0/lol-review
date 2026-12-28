import test from 'node:test';
import assert from 'node:assert/strict';
import { byObjective, homeClips, limitLeft, nextClip, readSession, searchNote, waitingClips, watchSessionClips } from '../ui/session-clips.mjs';

// A whole session's AI clips: what Home says about them, which clip comes next, and what is still missing.
const game = (gameId, over = {}) => ({ gameId, championName: 'Ahri', enemyChampion: 'Syndra', win: true, datePlayed: 'Dec 28, 2026 9:12 PM',
  endedAt: 1000 + gameId, inSession: true, vodPath: `C:\\vods\\${gameId}.mp4`, gameTimeAtVideoStart: 0, search: 'done', reason: '', ...over });
const clip = (id, gameId, objectiveId = 1, over = {}) => ({ id, gameId, objectiveId, objective: `Objective ${objectiveId}`,
  atS: 95, startS: 80, endS: 105, state: 'new', ...over });
const reply = (games, clips = [], over = {}) => ({ games, clips, playing: false, over: true, errorText: '', ...over });

// The words for midnight UTC on this computer, the day named unless it is today.
function limitEnds(now) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const day = end.toDateString() === now.toDateString() ? '' : `${end.toLocaleDateString('en-US', { weekday: 'long' })} `;
  return `${day}at ${end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

test('Home counts this session\'s clips, and older ones only when none are left in it', () => {
  const games = [game(3), game(2), game(1, { inSession: false })];
  const clips = [clip('a', 2), clip('b', 3), clip('c', 3, 2), clip('d', 3, 2, { state: 'kept' }), clip('e', 1, 5)];
  assert.deepEqual(homeClips(reply(games, clips)),
    { waiting: 3, from: '2 games, for 2 learning objectives', earlier: false, over: true, ended: 1003, searching: 0, missed: 0, limit: '' });
  const older = clips.map(c => (c.gameId === 1 ? c : { ...c, state: 'dropped' }));
  assert.deepEqual(homeClips(reply(games, older)),
    { waiting: 1, from: '1 earlier game, for 1 learning objective', earlier: true, over: true, ended: 1003, searching: 0, missed: 0, limit: '' });
});

test('Home says nothing without clips, during champ select or a game, or when the read failed', () => {
  assert.equal(homeClips(reply([game(1)])), null);
  assert.equal(homeClips(reply([game(1)], [clip('a', 1)], { playing: true })), null);
  assert.equal(homeClips(reply([game(1)], [clip('a', 1)], { errorText: "Couldn't load your AI clips." })), null);
  for (const broken of [null, undefined, {}, { games: [] }, 'text']) assert.equal(homeClips(broken), null);
});

test('after the session Home knows about searches still to come, and about those that never started or stopped', () => {
  const nothing = { waiting: 0, from: '', earlier: false, over: true, ended: 1003, searching: 0, missed: 0, limit: '' };
  const coming = [game(3, { search: 'queued' }), game(2, { search: 'running' }), game(1, { search: 'soon' })];
  assert.deepEqual(homeClips(reply(coming)), { ...nothing, searching: 2 });
  assert.equal(homeClips(reply(coming, [], { over: false })), null, 'between games there is nothing to do about it');
  assert.equal(homeClips(reply(coming, [clip('a', 2)], { over: false })).over, false);

  // Only a search that may work now: a missing recording, one that cannot be read or a search the player stopped does not count.
  const stopped = (gameId, reason, over = {}) => game(gameId, { search: 'failed', reason, ...over });
  const some = [stopped(3, 'interrupted'), game(2, { search: 'missed' }), stopped(1, '', { inSession: false }), stopped(1.1, 'video'),
    stopped(1.2, '', { vodPath: null }), game(1.3, { search: 'cancelled' }), game(1.4, { search: '' }), game(1.5)];
  assert.deepEqual(homeClips(reply(some)), { ...nothing, missed: 3 });
  assert.equal(homeClips(reply([stopped(1, 'needs_login'), game(2, { search: 'missed', reason: 'needs_login' })])).missed, 2, 'the page says how');
  assert.equal(homeClips(reply(some, [], { over: false })), null);
  assert.equal(homeClips(reply(some.slice(3))), null);
  // A used up limit holds every search. Home says until when: right after the games, and as long as they have no clip.
  const now = new Date(Date.UTC(2026, 11, 28, 12)), limited = [...some, stopped(1.6, 'quota')], kept = [clip('a', 2, 1, { state: 'kept' })];
  assert.deepEqual(homeClips(reply(limited), now), { ...nothing, missed: 3, limit: limitEnds(now) });
  assert.equal(homeClips(reply(limited, kept), now), null);
  const justNow = limited.map(game => ({ ...game, endedAt: now / 1000 - 600 }));
  assert.deepEqual(homeClips(reply(justNow, kept), now), { ...nothing, ended: now / 1000 - 600, missed: 3, limit: limitEnds(now) });
  assert.deepEqual(homeClips(reply([...some, game(1.6, { reason: 'quota' })])), { ...nothing, missed: 3 }, 'a game that was searched through needs no more of it');
});

test('a decision moves down the list, and only then back to what was passed over', () => {
  const clips = [clip('a', 1), clip('b', 1), clip('c', 1), clip('d', 1)];
  assert.equal(nextClip(clips, 'b').id, 'c');
  clips[2].state = clips[3].state = 'kept';
  assert.equal(nextClip(clips, 'b').id, 'a');
  assert.equal(nextClip(clips, 'gone').id, 'a', 'a clip that left the list starts from the top');
  for (const c of clips) c.state = 'dropped';
  assert.equal(nextClip(clips, 'b'), null);
});

test('clips sit under their objective in the order the sidecar gave them', () => {
  const clips = [clip('a', 1, 7), clip('b', 2, 7), clip('c', 1, 4)];
  assert.deepEqual(byObjective(clips).map(g => [g.objectiveId, g.objective, g.clips.map(c => c.id)]),
    [[7, 'Objective 7', ['a', 'b']], [4, 'Objective 4', ['c']]]);
});

test('a session read drops clips of unknown games and splits this session from older games', () => {
  const session = readSession(reply([game(2), game(1, { inSession: false })], [clip('a', 2), clip('b', 1), clip('x', 9)]));
  assert.deepEqual(session.clips.map(c => c.id), ['a', 'b']);
  assert.deepEqual([waitingClips(session).map(c => c.id), waitingClips(session, true).map(c => c.id)], [['a'], ['b']]);
});

// Midday on the 28th in UTC; the daily limit started over at its midnight.
const NOON = new Date(Date.UTC(2026, 11, 28, 12));
const today = NOON / 1000 - 3600, dayBefore = today - 24 * 3600;
const note = (games, over) => searchNote(readSession(reply(games, [], over)), NOON);
const open = (gameId, over = {}) => game(gameId, { search: 'missed', endedAt: today, ...over });

test('the note says what is still missing and offers only games that were never searched through', () => {
  assert.deepEqual(note([game(1)]), { text: '', find: [], searching: false });
  const mixed = [game(5, { search: 'running' }), game(4, { search: 'queued' }), open(3, { enemyChampion: 'Zed', search: 'failed' }),
    open(2), open(1, { search: '', vodPath: null }), open(0, { inSession: false, search: 'failed', enemyChampion: 'Hwei' })];
  assert.deepEqual(note(mixed), { searching: true, find: [2, 3, 0],
    text: 'Still looking through 2 games. Not fully searched: Ahri vs Syndra, Ahri vs Zed and Ahri vs Hwei. 1 game has no recording on this computer.' });
  assert.match(note(mixed, { playing: true }).text, /^2 games left to search after your game\. Not fully/);
  assert.deepEqual(note([open(1, { search: 'cancelled' })]), { text: 'Not fully searched: Ahri vs Syndra.', find: [1], searching: false });
  // A name that fits two games, or a long list, says less than their number.
  assert.equal(note([open(1), open(2)]).text, '2 games are not fully searched.');
  assert.equal(note([1, 2, 3, 4].map(id => open(id, { enemyChampion: `Enemy ${id}` }))).text, '4 games are not fully searched.');
  assert.equal(note([open(2), open(1, { search: 'failed', reason: 'needs_login', enemyChampion: 'Zed' })]).text,
    'Not fully searched: Ahri vs Zed and Ahri vs Syndra. Sign in again in Settings to find clips.');
  // A recording that cannot be read is about its own game, so it speaks only when all of them say so.
  const unreadable = open(1, { search: 'failed', reason: 'video', enemyChampion: 'Zed' });
  assert.equal(note([unreadable]).text, 'Not fully searched: Ahri vs Zed. The recording could not be read.');
  assert.match(note([unreadable, { ...unreadable, gameId: 2, enemyChampion: 'Lux' }]).text, /The recording could not be read\.$/);
  assert.equal(note([open(2), unreadable]).text, 'Not fully searched: Ahri vs Zed and Ahri vs Syndra.');
  assert.match(note([open(2, { reason: 'needs_login' }), unreadable]).text, /Sign in again in Settings/);
  assert.equal(note([game(3, { vodPath: null, lost: 2 }), game(2, { lost: 1 }), game(1, { inSession: false, lost: 4 })]).text,
    "3 clips can't be played, because their recording is not on this computer.");
  // The recording of a game that just ended is still being saved, so nothing is wrong with it yet.
  const ended = game(2, { search: 'soon', vodPath: null });
  assert.deepEqual(note([ended]), { text: 'Still looking through 1 game.', find: [], searching: true });
  assert.equal(homeClips(reply([ended])), null, 'Home waits for a real search');
});

test('a used up daily limit says when it starts over, and only then games can be searched again', () => {
  const limited = [open(2, { search: 'failed', reason: 'quota' }), open(1, { enemyChampion: 'Zed' })];
  assert.deepEqual(note(limited), { searching: false, find: [],
    text: `Not fully searched: Ahri vs Zed and Ahri vs Syndra. Today's AI clip limit is used up. It resets ${limitEnds(NOON)}.` });
  // The next day the sidecar sends no reason any more. Those games then count towards the new day.
  assert.deepEqual(note(limited.map(game => ({ ...game, reason: '', endedAt: dayBefore }))), { searching: false, find: [1, 2],
    text: "Not fully searched: Ahri vs Zed and Ahri vs Syndra. Searching now uses today's AI clip limit." });
});

test('the hour the limit starts over names its day once it has passed for today', t => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const session = readSession(reply([open(1, { search: 'failed', reason: 'quota' })]));
  const ends = (timeZone, at) => { process.env.TZ = timeZone; return searchNote(session, new Date(at)).text.replace(/^.* It resets /, '').replace(/\s/g, ' '); };
  // Six in the evening in New York, then ten: a new day has begun for the server in between.
  assert.match(ends('America/New_York', '2026-12-28T23:00:00Z'), /^at (7:00 PM|19:00)\.$/);
  assert.match(ends('America/New_York', '2026-12-29T03:00:00Z'), /^Tuesday at (7:00 PM|19:00)\.$/);
  assert.match(ends('Europe/Berlin', '2026-12-28T21:00:00Z'), /^Tuesday at (1:00 AM|0?1:00)\.$/);
  assert.equal(limitLeft(session, new Date('2026-12-28T23:00:00Z')), 3600_000 + 1000);
  assert.equal(limitLeft(readSession(reply([game(1, { reason: 'quota' })]))), 0);
});

const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };

test('Home follows the clips: gone at once when champ select starts, back after it, and quiet when nothing changed', async () => {
  const seen = [], reads = [], waits = [];
  let current = reply([game(1)], [clip('a', 1)]), listener = null;
  const watch = watchSessionClips(clips => seen.push(clips && clips.waiting), {
    read: async (command, sample) => { reads.push([command, sample]); if (current instanceof Error) throw current; return structuredClone(current); },
    getListen: async () => async (name, fn) => { assert.equal(name, 'lcu-event'); listener = fn; },
    timers: { setTimeout: (fn, ms) => { waits.push([fn, ms]); return waits.length; }, clearTimeout: () => {} },
  });
  await watch.ready;
  assert.deepEqual([seen, reads], [[1], [['check_session_clips', 'sample-session-clips.json']]]);

  const emit = (type, payload = {}) => listener({ payload: { type, payload } });
  // Every step of a search is an event; one read later covers them, and an unchanged count paints nothing.
  emit('aiClipsProgress', { gameId: 1 }); emit('aiClipsProgress', { gameId: 1 });
  assert.equal(waits.length, 1);
  waits[0][0]();
  await settle();
  assert.deepEqual([seen, reads.length], [[1], 2]);
  current = reply([game(1)], [clip('a', 1), clip('b', 1)]);
  emit('aiClipsProgress', { gameId: 1 });
  waits[1][0]();
  await settle();
  assert.deepEqual(seen, [1, 2]);

  emit('champSelectStarted');
  assert.deepEqual(seen, [1, 2, null], 'dropped before any read');
  emit('champSelectCancelled');
  await settle();
  assert.deepEqual(seen, [1, 2, null, 2]);

  // A failed read changes nothing, and is tried again a minute later.
  const later = waits.length;
  current = new Error('sidecar restarting');
  emit('gameEnded');
  await settle();
  assert.deepEqual([seen, waits.length, waits.at(-1)[1]], [[1, 2, null, 2], later + 1, 60_000]);
  current = reply([game(1)], [clip('a', 1), clip('b', 1), clip('c', 1)]);
  waits.at(-1)[0]();
  await settle();
  assert.deepEqual([seen, waits.length], [[1, 2, null, 2, 3], later + 1]);
});

test('a read that was in flight when a game started cannot bring the step back', async () => {
  const seen = [];
  let release = null;
  const watch = watchSessionClips(clips => seen.push(clips), {
    read: () => new Promise(resolve => { release = () => resolve(reply([game(1)], [clip('a', 1)])); }), getListen: async () => null });
  watch.onLive({ type: 'gameInProgress' });
  release();
  await watch.first;
  assert.deepEqual(seen, []);
});

test('Home asks again until the player has stopped playing, and when the League client opens or closes', async () => {
  const seen = [], live = new Map();
  let current = reply([game(1)], [clip('a', 1)], { over: false }), next = 1, reads = 0;
  const watch = watchSessionClips(clips => seen.push(clips && clips.over), {
    read: async () => { reads += 1; return structuredClone(current); }, getListen: async () => null,
    timers: { setTimeout: (fn, ms) => { live.set(next, [fn, ms]); return next++; }, clearTimeout: id => { live.delete(id); } },
  });
  await watch.ready;
  const tick = async () => { const [[id, [fn]]] = live; live.delete(id); fn(); await settle(); };
  assert.deepEqual([seen, [...live.values()].map(([, ms]) => ms)], [[false], [60_000]], 'no event says that a pause has grown long');
  await tick();
  assert.deepEqual([reads, seen.length, live.size], [2, 1, 1]);
  current = { ...current, over: true };
  await tick();
  assert.deepEqual([seen, live.size], [[false, true], 0], 'once it is over there is nothing to wait for');

  // Back in the client after a while: another game may follow after all.
  current = { ...current, over: false };
  watch.onLive({ type: 'lcuConnection', payload: { connected: true } });
  await settle();
  assert.deepEqual([seen, live.size], [[false, true, false], 1]);
  watch.onLive({ type: 'champSelectStarted' });
  assert.deepEqual([seen.at(-1), live.size], [null, 0], 'nothing is asked during champ select or a game');

  current = reply([game(1, { inSession: false })], [clip('a', 1)], { over: false });
  watch.onLive({ type: 'gameEnded' });
  await settle();
  assert.equal(live.size, 0, 'without a session there is nothing to end');

  // A search that should start by itself soon may not: ten minutes after the game it counts as missed.
  current = reply([game(1, { search: 'soon' })], [], { over: true });
  watch.onLive({ type: 'gameEnded' });
  await settle();
  assert.deepEqual([...live.values()].map(([, ms]) => ms), [60_000]);
  // The daily limit starts over at midnight UTC, and nothing says so.
  current = reply([game(1, { search: 'failed', reason: 'quota' })], [], { over: true });
  await tick();
  const [[, wait]] = live.values();
  assert.ok(live.size === 1 && wait > 0 && wait <= 86_401_000, String(wait));
});
