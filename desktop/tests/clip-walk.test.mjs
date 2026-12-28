import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClipWalk } from '../ui/clip-walk.mjs';

// Going through a session's AI clips: watch one, save it with a lesson or skip it, and the next one of
// its learning objective plays. Clips that a search finds meanwhile join without moving the one on screen.
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const html = readFileSync(new URL('../ui/clips.html', import.meta.url), 'utf8');

const game = (gameId, extra = {}) => ({ gameId, championName: 'Orianna', enemyChampion: `Enemy${gameId}`, win: gameId % 2 === 1,
  datePlayed: 'Jun 14, 20:15', inSession: true, vodPath: `C:\\rec\\${gameId}.mp4`, gameTimeAtVideoStart: 0, search: 'done', reason: '', ...extra });
const clip = (id, gameId, objectiveId, atS, state = 'new') => ({ id, gameId, objectiveId, objective: `Objective ${objectiveId}`,
  atS, startS: atS - 15, endS: atS + 10, state });
const reply = (games, clips, extra = {}) => ({ games, clips, playing: false, errorText: '', ...extra });
const evening = () => reply([game(3), game(2), game(1)],
  [clip('a', 1, 1, 100), clip('b', 2, 1, 200), clip('c', 2, 2, 300), clip('d', 3, 2, 400)]);

function node() {
  const listeners = {}, classes = new Set(), attributes = new Map(), parts = new Map();
  const self = { hidden: false, children: [], textContent: '', value: '', disabled: false, dataset: {}, href: '',
    offsetTop: 0, offsetHeight: 40, scrollTop: 0, clientHeight: 400, inView: 0, scrollIntoView: () => { self.inView += 1; },
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: name => classes.has(name) },
    setAttribute: (name, value) => attributes.set(name, value), getAttribute: name => attributes.get(name) ?? null,
    appendChild: child => { self.children.push(child); }, get firstChild() { return self.children[0] || null; },
    removeChild: child => { self.children.splice(self.children.indexOf(child), 1); },
    addEventListener: (type, fn) => { listeners[type] = fn; }, fire: type => listeners[type]?.({}),
    part: name => { if (!parts.has(name)) parts.set(name, node()); return parts.get(name); },
    querySelector: selector => (selector === ':focus' ? null : self.part(selector)) };
  return self;
}

function setup(first, { answers = {}, saved = new Map(), playable = () => true, held = false } = {}) {
  const parts = new Map(), calls = [], opened = [], page = { reply: first, answers };
  let focused = '', reads = 0, paused = 0;
  const el = name => {
    assert.match(html, new RegExp(`data-clips="${name}"`), `clips.html has no part named ${name}`);
    if (!parts.has(name)) parts.set(name, Object.assign(node(), { focus: () => { focused = name; } }));
    return parts.get(name);
  };
  const timers = { live: new Map(), next: 1, setInterval(fn) { this.live.set(this.next, fn); return this.next++; }, clearInterval(id) { this.live.delete(id); },
    waiting: [], setTimeout(fn, ms) { this.waiting.push(fn); this.waits = ms; return this.waiting.length; }, clearTimeout() {} };
  const walk = createClipWalk({
    host: { querySelector: selector => el(/data-clips="(.+)"/.exec(selector)[1]) },
    read: async () => { reads += 1; if (page.reply instanceof Error) throw page.reply; return structuredClone(page.reply); },
    invoke: async (command, args) => {
      calls.push([command, args.payload]);
      const answer = page.answers[command];
      return (typeof answer === 'function' ? await answer(args.payload) : answer) ?? { ok: true };
    },
    player: { open: (stretch, play = true) => { opened.push([stretch.path.slice(7, -4), stretch.start, play]); return playable(stretch); },
      pause: () => { paused += 1; } },
    held: async gameId => { page.asked = gameId; return held; }, writing: on => { page.writing = on; },
    tpl: () => node(), storage: { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) }, timers,
  });
  const press = async (action, target = {}, again) => { assert.equal(walk.handle(action, target, again), true, action); await flush(); };
  const rows = () => el('list').children.flatMap(group => group.part('.clips-rows').children.map(item => item.part('.clips-row')));
  return { el, walk, calls, opened, page, timers, press, rows, saved,
    get focused() { return focused; }, get reads() { return reads; }, get paused() { return paused; },
    states: () => rows().map(row => [row.dataset.clip, row.part('.clips-row-state').textContent]),
    current: () => rows().filter(row => row.getAttribute('aria-current') === 'true').map(row => row.dataset.clip) };
}
const start = async (...args) => { const f = setup(...args); await f.walk.refresh(); return f; };

test('the first clip waits at its start, and every clip is listed under its objective', async () => {
  const f = await start(evening());
  assert.deepEqual(f.opened, [['1', 85, false]], 'nothing plays by itself when the page opens');
  assert.equal(f.el('summary').textContent, '4 clips from 3 games, for 2 learning objectives.');
  assert.equal(f.el('count').textContent, '4 to look at');
  assert.deepEqual(f.el('list').children.map(group => group.part('.clips-group-h').textContent), ['Objective 1', 'Objective 2']);
  assert.deepEqual(f.rows().map(row => row.dataset.clip), ['a', 'b', 'c', 'd']);
  assert.deepEqual(f.current(), ['a']);
  assert.deepEqual([f.el('objective').textContent, f.el('match').textContent, f.el('result').textContent, f.el('clock').textContent, f.el('day').textContent],
    ['Objective 1', 'Orianna vs Enemy1', 'Victory', '1:40', '']);
  assert.deepEqual([f.el('decide').hidden, f.el('watch-label').textContent, f.el('watch').classList.contains('ui-btn-primary')], [true, 'Watch clip', true]);
  assert.equal(f.el('recording').href, 'vodplayer.html?gameId=1&t=85');
  assert.deepEqual([f.el('main').hidden, f.el('done').hidden, f.el('error').hidden, f.el('missing').hidden], [false, true, true, true]);
});

test('watching opens the decision, however the video was started', async () => {
  const f = await start(evening());
  f.walk.started();
  assert.deepEqual([f.el('decide').hidden, f.el('watch-label').textContent, f.el('watch').classList.contains('ui-btn-primary')], [false, 'Watch again', false]);
  assert.equal(f.el('stage').inView, 0, 'opening the page scrolls nothing');
  await f.press('watch_clip');
  assert.deepEqual([f.opened.at(-1), f.el('stage').inView], [['1', 85, true], 1], 'in a small window the button is below the video');
  assert.equal(f.focused, 'objective', 'Space now belongs to the video');
});

test('saving keeps the player\'s words and plays the next clip', async () => {
  const f = await start(evening());
  f.walk.started();
  f.el('note').value = '  Crash it first ';
  f.el('note').fire('input');
  await f.press('save_clip');
  assert.deepEqual(f.calls, [['keep_ai_clip', { gameId: 1, clipId: 'a', note: 'Crash it first' }]]);
  assert.deepEqual(f.opened.at(-1), ['2', 185, true]);
  assert.deepEqual([f.el('note').value, f.el('count').textContent, f.focused], ['', '3 to look at', 'objective']);
  assert.deepEqual(f.states(), [['a', 'Saved'], ['b', ''], ['c', ''], ['d', '']]);
  assert.equal(f.saved.get('revu-ai-clip-lessons'), '{}', 'a saved lesson is no draft any more');
  assert.equal(f.reads, 1, 'the decision is shown without asking for the list again');
});

test('the first clip of the next learning objective waits for the player', async () => {
  const f = await start(evening());
  await f.press('skip_clip');
  assert.deepEqual(f.opened.at(-1), ['2', 185, true]);
  await f.press('skip_clip');
  assert.deepEqual([f.opened.at(-1), f.el('objective').textContent], [['2', 285, false], 'Objective 2']);
  assert.deepEqual([f.el('decide').hidden, f.el('watch-label').textContent, f.focused], [true, 'Watch clip', 'objective']);
});

test('the second click of a double click does nothing', async () => {
  const f = await start(evening());
  f.walk.started();
  await f.press('skip_clip');
  await f.press('skip_clip', {}, true);
  await f.press('save_clip', {}, true);
  assert.deepEqual([f.calls.length, f.current()], [1, ['b']]);
  // The list moves up when the end card takes the clip's place, and a row can land under the pointer. The button
  // under it takes the focus with the press, and Space would press it again instead of pausing the video.
  f.el('skip').focus();
  await f.press('open_clip', { dataset: { clip: 'a' } }, true);
  assert.deepEqual([f.calls.length, f.current(), f.focused], [1, ['b'], 'objective']);
});

test('skipping plays the next clip, and Undo brings the skipped one back with its words', async () => {
  const f = await start(evening());
  f.walk.started();
  f.el('note').value = 'Half a lesson';
  f.el('note').fire('input');
  await f.press('skip_clip');
  assert.deepEqual(f.calls, [['drop_ai_clip', { gameId: 1, clipId: 'a', dropped: true }]]);
  assert.deepEqual([f.el('message').textContent, f.el('undo').hidden, f.current()], ['Skipped.', false, ['b']]);
  await f.press('undo_skip');
  assert.deepEqual(f.calls.at(-1), ['drop_ai_clip', { gameId: 1, clipId: 'a', dropped: false }]);
  assert.deepEqual([f.current(), f.el('note').value, f.el('decide').hidden, f.el('undo').hidden], [['a'], 'Half a lesson', false, true]);
  assert.deepEqual(f.opened.at(-1), ['1', 85, false]);
});

test('an answer that comes late leaves the clip the player went to', async () => {
  let done;
  const slow = () => new Promise(resolve => { done = resolve; });
  const f = await start(evening());
  await f.press('skip_clip');
  f.page.answers.drop_ai_clip = slow;
  await f.press('undo_skip');
  await f.press('open_clip', { dataset: { clip: 'd' } });
  done({ ok: true });
  await flush();
  assert.deepEqual([f.current(), f.opened.at(-1), f.states()[0]], [['d'], ['3', 385, true], ['a', '']]);

  // A save that failed is told at its own clip, not at the one on screen by then, and still when the walk
  // comes back to it.
  f.page.answers.keep_ai_clip = slow;
  await f.press('save_clip');
  await f.press('open_clip', { dataset: { clip: 'c' } });
  done({ ok: false, error: 'save_failed' });
  await flush();
  assert.deepEqual([f.current(), f.el('message').hidden, f.states().at(-1)], [['c'], true, ['d', 'Not saved']]);
  delete f.page.answers.drop_ai_clip;
  await f.press('skip_clip');
  assert.deepEqual([f.current(), f.el('message').textContent, f.el('save').disabled], [['d'], 'The clip could not be saved. Try again.', false]);
  delete f.page.answers.keep_ai_clip;
  await f.press('save_clip');
  assert.deepEqual([f.states().at(-1), f.el('message').hidden], [['d', 'Saved'], true]);
});

test('an Undo that fails says so and can be tried again', async () => {
  const f = await start(evening());
  await f.press('skip_clip');
  f.page.answers.drop_ai_clip = { ok: false };
  await f.press('undo_skip');
  assert.deepEqual([f.current(), f.el('message').textContent, f.el('message').classList.contains('is-error'), f.el('undo').hidden],
    [['b'], 'Something went wrong. Try again.', true, false]);
  delete f.page.answers.drop_ai_clip;
  await f.press('undo_skip');
  assert.deepEqual([f.current(), f.el('message').hidden], [['a'], true]);
});

test('the page says while a lesson is being written, so nothing takes its place then', async () => {
  const f = await start(evening());
  f.walk.started();
  assert.equal(f.page.writing, false);
  f.el('note').value = 'Half a';
  f.el('note').fire('input');
  assert.equal(f.page.writing, true);
  await f.press('save_clip');
  assert.equal(f.page.writing, false);
});

test('the walk ends with what was decided, and goes back for clips that were passed over', async () => {
  const f = await start(evening());
  await f.press('open_clip', { dataset: { clip: 'd' } });
  assert.deepEqual([f.opened.at(-1), f.el('decide').hidden], [['3', 385, true], false], 'a clip that the page plays needs no second click');
  await f.press('skip_clip');
  assert.deepEqual(f.current(), ['a'], 'after the last clip comes the first that still waits');
  for (const action of ['save_clip', 'skip_clip', 'save_clip']) await f.press(action);
  assert.deepEqual([f.el('card').hidden, f.el('done').hidden, f.focused], [true, false, 'done-title']);
  assert.equal(f.el('done-title').textContent, 'You have been through every clip');
  assert.equal(f.el('done-text').textContent, '2 saved, 2 skipped.');
  assert.deepEqual([f.el('count').textContent, f.el('more').hidden, f.el('home').classList.contains('ui-btn-primary')], ['', true, true]);
  assert.equal(f.paused, 1);
  await f.press('open_clip', { dataset: { clip: 'a' } });
  assert.deepEqual([f.el('outcome').textContent, f.el('decide').hidden, f.el('undo').hidden], ['Saved.', true, true]);
  await f.press('open_clip', { dataset: { clip: 'b' } });
  assert.deepEqual([f.el('outcome').textContent, f.el('undo').hidden], ['Skipped.', false]);
});

test('a clip that could not be saved stays with its words', async () => {
  const f = await start(evening(), { answers: { keep_ai_clip: { ok: false, error: 'save_failed' } } });
  f.walk.started();
  f.el('note').value = 'Do not lose this';
  f.el('note').fire('input');
  await f.press('save_clip');
  assert.deepEqual([f.el('message').textContent, f.el('message').classList.contains('is-error')], ['The clip could not be saved. Try again.', true]);
  assert.deepEqual([f.current(), f.el('note').value, f.el('save').disabled, f.el('save').textContent], [['a'], 'Do not lose this', false, 'Save clip']);
  assert.match(f.saved.get('revu-ai-clip-lessons'), /Do not lose this/);
  f.page.answers.keep_ai_clip = () => { throw new Error('sidecar restarting'); };
  await f.press('save_clip');
  assert.equal(f.el('message').textContent, 'Something went wrong. Try again.');
});

test('a second press while saving does nothing, and a clip opened meanwhile stays open', async () => {
  let done;
  const f = await start(evening(), { answers: { keep_ai_clip: () => new Promise(resolve => { done = resolve; }) } });
  f.walk.started();
  await f.press('save_clip');
  assert.deepEqual([f.el('save').textContent, f.el('save').disabled, f.el('note').disabled], ['Saving…', true, true]);
  await f.press('save_clip');
  await f.press('skip_clip');
  assert.equal(f.calls.length, 1);
  await f.press('open_clip', { dataset: { clip: 'c' } });
  assert.deepEqual([f.el('save').textContent, f.el('save').disabled, f.el('note').disabled], ['Save clip', true, false]);
  done({ ok: true });
  await flush();
  assert.deepEqual([f.current(), f.states()[0], f.el('save').disabled], [['c'], ['a', 'Saved'], false]);
});

test('new clips join the list while the one on screen and its lesson stay', async () => {
  const early = evening();
  early.clips.splice(2);
  early.games[0].search = 'running';
  const f = await start(early);
  assert.equal(f.el('missing').textContent, 'Still looking through 1 game.');
  assert.equal(f.timers.live.size, 1, 'a running search is followed even without live events');
  await f.press('skip_clip');
  f.el('note').value = 'Typing';
  f.el('note').fire('input');
  f.page.reply = evening();
  f.page.reply.clips[0].state = 'dropped';
  f.walk.onLive({ type: 'aiClipsProgress', gameId: 3 });
  f.walk.onLive({ type: 'aiClipsProgress', gameId: 3 });
  assert.equal(f.timers.waiting.length, 1, 'many small steps, one read');
  f.timers.waiting[0]();
  await flush();
  assert.deepEqual(f.states(), [['a', 'Skipped'], ['b', ''], ['c', ''], ['d', '']]);
  assert.deepEqual([f.current(), f.el('note').value, f.opened.length], [['b'], 'Typing', 2]);
  assert.deepEqual([f.el('missing').hidden, f.timers.live.size], [true, 0]);
});

test('clips found after the last one was decided are offered without starting the video', async () => {
  const early = reply([game(2, { search: 'queued' }), game(1)], [clip('a', 1, 1, 100)]);
  const f = await start(early);
  await f.press('skip_clip');
  assert.equal(f.el('done-title').textContent, 'You have been through every clip so far');
  const paused = f.paused;
  early.clips[0].state = 'dropped';
  await f.walk.refresh();
  assert.equal(f.paused, paused, 'a read does not stop a clip that is being watched again');
  f.page.reply = reply([game(2), game(1)], [clip('a', 1, 1, 100, 'dropped'), clip('b', 2, 1, 200)]);
  await f.walk.refresh();
  assert.deepEqual([f.current(), f.opened.at(-1), f.el('done').hidden, f.el('card').hidden], [['b'], ['2', 185, false], true, false]);
});

test('a clip that another search replaced is not decided on, and the list is read again', async () => {
  const f = await start(evening(), { answers: { drop_ai_clip: { ok: false, error: 'not_found' } } });
  f.page.reply = reply([game(1)], [clip('new', 1, 1, 105)]);
  await f.press('skip_clip');
  assert.deepEqual([f.reads, f.current()], [2, ['new']]);
  assert.deepEqual([f.el('message').textContent, f.el('message').classList.contains('is-error')], ['A newer search replaced this clip.', false]);
  await f.press('watch_clip');
  assert.equal(f.el('message').hidden, true);
});

test('clips of earlier games are a separate round, offered when the session\'s are done', async () => {
  const both = reply([game(2), game(1, { inSession: false })], [clip('now', 2, 1, 100), clip('old', 1, 2, 200)]);
  const f = await start(both);
  assert.deepEqual(f.rows().map(row => row.dataset.clip), ['now']);
  await f.press('skip_clip');
  assert.deepEqual([f.el('more').hidden, f.el('more').textContent, f.el('home').classList.contains('ui-btn-primary')],
    [false, 'Go through 1 from earlier games', false]);
  await f.press('more_clips');
  assert.deepEqual([f.current(), f.opened.at(-1), f.el('day').textContent], [['old'], ['1', 185, false], 'Jun 14']);
  assert.equal(f.el('summary').textContent, '1 clip from 1 earlier game, for 1 learning objective.');

  // Watching a decided clip once more takes the end card away, so the way to the older ones is up in the header.
  await f.press('more_clips');
  await f.press('open_clip', { dataset: { clip: 'now' } });
  assert.deepEqual([f.current(), f.el('done').hidden, f.el('other').hidden, f.el('other').textContent],
    [['now'], true, false, 'Go through 1 from earlier games']);

  const only = await start(reply(both.games, [clip('now', 2, 1, 100, 'kept'), clip('old', 1, 2, 200)]));
  assert.deepEqual(only.current(), ['old'], 'with nothing left in the session, the earlier clips are the walk');
});

test('this session\'s clips are offered as soon as they arrive while older ones are on screen', async () => {
  const older = [clip('old', 1, 2, 200), clip('older', 1, 2, 300)], past = game(1, { inSession: false });
  const f = await start(reply([game(2, { search: 'running' }), past], older));
  assert.deepEqual([f.current(), f.el('other').hidden], [['old'], true]);
  f.page.reply = reply([game(2), past], [clip('now', 2, 1, 100), ...older]);
  await f.walk.refresh();
  assert.deepEqual([f.current(), f.el('other').hidden, f.el('other').textContent], [['old'], false, 'Go through 1 from this session']);
  await f.press('more_clips');
  assert.deepEqual([f.current(), f.opened.at(-1), f.el('other').hidden], [['now'], ['2', 85, false], true]);
});

test('Undo goes back to the list its clip is in', async () => {
  const past = game(1, { inSession: false });
  const f = await start(reply([game(2, { search: 'running' }), past], [clip('old', 1, 2, 200)]));
  await f.press('skip_clip');
  f.page.reply = reply([game(2), past], [clip('now', 2, 1, 100), clip('old', 1, 2, 200, 'dropped')]);
  await f.walk.refresh();
  assert.deepEqual([f.current(), f.el('undo').hidden], [['now'], false]);
  await f.press('undo_skip');
  assert.deepEqual([f.current(), f.el('summary').textContent, f.el('other').textContent],
    [['old'], '1 clip from 1 earlier game, for 1 learning objective.', 'Go through 1 from this session']);
});

test('a page left open asks again when the daily limit starts over', async () => {
  const f = await start(reply([game(2, { search: 'failed', reason: 'quota' }), game(1)], [clip('a', 1, 1, 100)]));
  assert.deepEqual([f.el('find').hidden, f.timers.waits > 0 && f.timers.waits <= 86_401_000], [true, true]);
  f.page.reply = reply([game(2, { search: 'failed' }), game(1)], [clip('a', 1, 1, 100)]);
  f.timers.waiting.at(-1)();
  await flush();
  assert.deepEqual([f.reads, f.el('find').hidden], [2, false]);
});

test('a page left open goes on when a new session begins', async () => {
  // The clip on screen now belongs to an earlier game: it stays, and the list is the one it is in.
  const f = await start(reply([game(1)], [clip('a', 1, 1, 100), clip('b', 1, 1, 200)]));
  const past = game(1, { inSession: false }), left = [clip('a', 1, 1, 100), clip('b', 1, 1, 200)];
  f.page.reply = reply([game(9, { search: 'queued' }), past], left);
  await f.walk.refresh();
  assert.deepEqual([f.el('main').hidden, f.current(), f.rows().length], [false, ['a'], 2]);
  assert.equal(f.el('summary').textContent, '2 clips from 1 earlier game, for 1 learning objective.');

  // With every clip decided the old list runs empty, and the new session's clips take its place.
  await f.press('skip_clip');
  await f.press('skip_clip');
  assert.equal(f.el('done').hidden, false);
  f.page.reply = reply([game(9)], [clip('z', 9, 1, 50)]);
  await f.walk.refresh();
  assert.deepEqual([f.el('main').hidden, f.current(), f.el('done').hidden], [false, ['z'], true]);
  assert.equal(f.el('summary').textContent, '1 clip from 1 game, for 1 learning objective.');
});

test('a finished page waits for the new session and only offers the older clips', async () => {
  const older = [clip('old', 1, 2, 200)], past = game(1, { inSession: false });
  const f = await start(reply([game(2), past], [clip('a', 2, 1, 100), ...older]));
  await f.press('skip_clip');
  const opened = f.opened.length;
  f.page.reply = reply([game(9, { search: 'queued' }), game(2, { inSession: false }), past], [clip('a', 2, 1, 100, 'dropped'), ...older]);
  await f.walk.refresh();
  assert.deepEqual([f.opened.length, f.el('main').hidden, f.el('summary').textContent], [opened, true, 'No clips yet.']);
  assert.deepEqual([f.el('other').hidden, f.el('other').textContent], [false, 'Go through 1 from earlier games']);
  f.page.reply.games[0].search = 'done';
  f.page.reply.clips.unshift(clip('z', 9, 1, 50));
  await f.walk.refresh();
  assert.deepEqual([f.current(), f.el('other').hidden], [['z'], true]);
});

test('games that were not searched through are named, and Find clips searches only those', async () => {
  const games = [game(5, { search: '' }), game(4, { search: 'failed' }), game(3, { search: 'running' }),
    game(2, { search: '', vodPath: null }), game(1)];
  const f = await start(reply(games, [clip('a', 1, 1, 100)]));
  assert.equal(f.el('missing').textContent, 'Still looking through 1 game. Not fully searched: Orianna vs Enemy4 and Orianna vs Enemy5. '
    + '1 game has no recording on this computer.');
  assert.equal(f.el('find').hidden, false);
  await f.press('find_clips');
  assert.deepEqual(f.calls, [['find_ai_clips', { gameId: 4 }], ['find_ai_clips', { gameId: 5 }]]);
  assert.equal(f.reads, 2);

  const refused = await start(reply([game(2, { search: '' }), game(1, { search: '' })], []), { answers: { find_ai_clips: { ok: false, error: 'needs_login' } } });
  assert.equal(refused.el('summary').textContent, 'No clips to go through.');
  await refused.press('find_clips');
  assert.equal(refused.calls.length, 1, 'one refusal speaks for the rest');
  assert.equal(refused.el('missing').textContent, 'Not fully searched: Orianna vs Enemy1 and Orianna vs Enemy2. Sign in again in Settings to find clips.');
  assert.equal(refused.el('main').hidden, true);

  // What keeps one game from being searched says nothing about the others.
  const one = await start(reply([game(3, { search: '' }), game(2, { search: '' }), game(1, { search: '' })], []),
    { answers: { find_ai_clips: ({ gameId }) => (gameId === 1 ? { ok: false, error: 'no_objective' } : { ok: true }) } });
  one.page.reply = reply([game(3, { search: 'queued' }), game(2, { search: 'running' }), game(1, { search: '' })], []);
  await one.press('find_clips');
  assert.deepEqual(one.calls.map(([, payload]) => payload.gameId), [1, 2, 3]);
  assert.match(one.el('missing').textContent, /^Still looking through 2 games\. Not fully searched: Orianna vs Enemy1\. .*objective/);
});

test('the video stops when champ select starts, and the clip stays on screen', async () => {
  const f = await start(evening());
  await f.press('watch_clip');
  assert.equal(f.paused, 0);
  f.walk.onLive({ type: 'champSelectStarted' });
  await flush();
  assert.deepEqual([f.paused, f.current(), f.el('decide').hidden], [1, ['a'], false]);

  // The same while a decision is on its way: its answer starts no video.
  let done;
  f.page.answers.drop_ai_clip = () => new Promise(resolve => { done = resolve; });
  await f.press('skip_clip');
  f.walk.onLive({ type: 'gameInProgress' });
  done({ ok: true });
  await flush();
  assert.deepEqual([f.current(), f.opened.at(-1)], [['b'], ['2', 185, false]]);
});

test('a lesson that is finished during champ select does not start the next clip', async () => {
  const f = await start(reply([game(2), game(1)], [clip('a', 1, 1, 100), clip('b', 1, 1, 200), clip('c', 2, 1, 300)]));
  await f.press('watch_clip');
  f.page.reply.playing = true;
  f.walk.onLive({ type: 'champSelectStarted' });
  await flush();
  await f.press('skip_clip');
  assert.deepEqual([f.current(), f.opened.at(-1)], [['b'], ['1', 185, false]]);
  // Once the game is over, the next one plays again.
  f.page.reply.playing = false;
  f.walk.onLive({ type: 'gameEnded' });
  await flush();
  await f.press('skip_clip');
  assert.deepEqual([f.current(), f.opened.at(-1)], [['c'], ['2', 285, true]]);
});

test('a clip whose recording cannot be played can be skipped or tried again, but not saved', async () => {
  let broken = true;
  const f = await start(evening(), { playable: stretch => !broken || !stretch.path.includes('1.mp4') });
  assert.deepEqual([f.el('message').textContent, f.el('message').classList.contains('is-error')], ['The recording could not be read.', true]);
  assert.deepEqual(['decide', 'save', 'lesson'].map(name => f.el(name).hidden), [false, true, true]);
  assert.deepEqual([f.el('watch-label').textContent, f.el('watch').classList.contains('ui-btn-primary')], ['Watch clip', true]);
  await f.press('watch_clip');
  assert.deepEqual([f.reads, f.el('message').textContent], [2, 'The recording could not be read.'], 'another try asks for the recording again');
  broken = false;
  await f.press('watch_clip');
  assert.deepEqual([f.el('message').hidden, f.el('save').hidden, f.el('lesson').hidden, f.el('watch-label').textContent], [true, false, false, 'Watch again']);

  const skipped = await start(evening(), { playable: stretch => !stretch.path.includes('1.mp4') });
  await skipped.press('skip_clip');
  assert.deepEqual([skipped.current(), skipped.el('message').textContent, skipped.el('save').hidden], [['b'], 'Skipped.', false]);
});

test('a recording that Settings is speeding up says that it will be back', async () => {
  const f = await start(evening(), { playable: () => false, held: true });
  await flush();
  assert.deepEqual([f.page.asked, f.el('message').textContent],
    [1, 'This recording is being sped up in Settings. Open it again when that finishes.']);
});

test('a failed first read offers another try, and a later one changes nothing on screen', async () => {
  const f = await start(new Error('sidecar restarting'));
  assert.deepEqual([f.el('error').hidden, f.el('summary').hidden], [false, true]);
  f.page.reply = evening();
  await f.press('reload_clips');
  assert.deepEqual([f.el('error').hidden, f.current()], [true, ['a']]);
  f.page.reply = { ...evening(), errorText: 'Couldn\'t load your AI clips.' };
  await f.walk.refresh();
  assert.deepEqual([f.el('error').hidden, f.current(), f.rows().length], [true, ['a'], 4]);
});

test('during a game the page only waits for it to end', async () => {
  const f = await start(reply([game(2, { search: 'queued' }), game(1)], [clip('a', 1, 1, 100)], { playing: true }));
  assert.equal(f.timers.live.size, 0);
  assert.equal(f.el('missing').textContent, '1 game left to search after your game.');
  f.page.reply.playing = false;
  f.walk.onLive({ type: 'gameEnded' });
  await flush();
  assert.equal(f.reads, 2);
});
