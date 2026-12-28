import test from 'node:test';
import assert from 'node:assert/strict';
import { aiClipClock, aiClipProblem, aiClipStep, createAiClips, lessonDrafts } from '../ui/ai-clips.mjs';

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
const clip = (id, atS, state = 'new') => ({ id, atS, startS: atS - 15, endS: atS + 10, objective: 'Trade when they miss', state });
const status = (over = {}) => ({ allowed: true, on: true, state: 'done', reason: '', waiting: false, progress: 0, clips: [], ...over });

function setup(reply, { canRecord = true, answers = {}, still = false } = {}) {
  const parts = new Map(), calls = [], played = [], kept = [], recorded = [], timers = { running: new Map(), next: 1,
    get live() { return this.running.size; },
    setInterval(fn, ms) { this.running.set(this.next, { fn, ms }); return this.next++; }, clearInterval(id) { this.running.delete(id); } };
  const part = () => {
    const listeners = {}, classes = new Set();
    return { hidden: false, children: [], textContent: '', value: '', disabled: false, style: {}, dataset: {},
      classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: name => classes.has(name) },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      fire(type) { if (!this.disabled) return listeners[type]?.({}); } };
  };
  const el = name => { if (!parts.has(name)) parts.set(name, part()); return parts.get(name); };
  el('dots').children = Array.from({ length: 9 }, part);
  const host = Object.assign(part(), { querySelector: selector => el(/data-ai="(.+)"/.exec(selector)[1]) });
  const saved = new Map(), storage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
  const page = { reply };
  const invoke = async (command, args) => {
    calls.push([command, args]);
    if (command === 'get_ai_clips_status') { if (page.reply instanceof Error) throw page.reply; return structuredClone(page.reply); }
    return answers[command] ?? { ok: true, bookmarkId: 9 };
  };
  const target = new EventTarget();
  const make = () => createAiClips({ host, invoke, target, storage, timers, still,
    play: (start, end) => played.push([start, end]), onKept: async id => { kept.push(id); },
    canRecord: () => canRecord, record: id => recorded.push(id) });
  return { host, el, calls, played, kept, recorded, timers, page, target, panel: make(), writes: () => calls.filter(([c]) => c !== 'get_ai_clips_status') };
}

test('the panel stays hidden unless the server allows the account', async () => {
  for (const reply of [status({ allowed: false }), new Error('offline')]) {
    const f = setup(reply);
    await f.panel.check(42);
    assert.equal(f.host.hidden, true);
  }
  const f = setup(status({ state: '' }));
  await f.panel.check(42);
  assert.equal(f.host.hidden, false);
  assert.equal(f.el('find').textContent, 'Find clips');
  assert.match(f.el('message').textContent, /your learning objectives/);
  await f.panel.check(0);
  assert.equal(f.host.hidden, true);
});

test('Find clips searches every objective and never searches without a click', async () => {
  const f = setup(status({ state: '' }));
  await f.panel.check(42);
  assert.deepEqual(f.writes(), []);
  f.page.reply = status({ state: 'running', progress: 0.42, step: 'watch', stepFromS: 60, stepToS: 410, objective: 'Trade' });
  await f.el('find').fire('click');
  assert.deepEqual(f.writes(), [['find_ai_clips', { payload: { gameId: 42 } }]]);
  assert.equal(f.el('message').textContent, 'Watching 1:00 to 6:50 for “Trade”');
  assert.equal(f.el('percent').textContent, '42%');
  assert.equal(f.el('fill').style.width, '42%');
  assert.deepEqual([f.el('find').hidden, f.el('stop').hidden, f.el('loader').hidden, f.timers.live], [true, false, false, 2]);
  f.page.reply = status({ state: 'running', waiting: true });
  f.target.dispatchEvent(Object.assign(new Event('revu:ai-clips-progress'), { detail: { gameId: 42 } }));
  await flush();
  assert.match(f.el('message').textContent, /Waiting until you are out of champ select/);
  assert.deepEqual([f.el('loader').hidden, f.timers.live], [true, 1], 'nothing moves while it waits');
  f.page.reply = status({ clips: [clip('a', 95)] });
  f.target.dispatchEvent(Object.assign(new Event('revu:ai-clips-progress'), { detail: { gameId: 42 } }));
  await flush();
  assert.equal(f.timers.live, 0);
  assert.equal(f.el('card').hidden, false);
  assert.deepEqual(f.played, [], 'a finished search never starts the video by itself');
});

test('the loader changes its word and lights its dots, and stops with the search', async () => {
  for (const still of [false, true]) {
    const f = setup(status({ state: 'running', step: 'plan' }), { still });
    await f.panel.check(42);
    const { fn } = [...f.timers.running.values()].find(timer => timer.ms < 1000);
    const lit = () => f.el('dots').children.map(dot => +dot.classList.contains('is-lit')).join('');
    const words = [f.el('word').textContent], grids = new Set([lit()]);
    for (let i = 0; i < 24 * 19; i++) {
      fn();
      grids.add(lit());
      if (f.el('word').textContent !== words.at(-1)) words.push(f.el('word').textContent);
    }
    assert.ok(words.length >= 18 && new Set(words).size === words.length, 'no word repeats before the list is used up');
    assert.equal(grids.size === 1, still, 'the dots keep still with reduced motion');
    await f.panel.check(0);
    assert.equal(f.timers.live, 0, 'leaving the page stops every timer');
  }
});

test('each step is worded', () => {
  assert.match(aiClipStep({ step: 'plan' }), /^Working out/);
  assert.equal(aiClipStep({ step: 'pick', stepFromS: 60, stepToS: 410 }), 'Picking out moments from 1:00 to 6:50');
  assert.equal(aiClipStep({ step: 'look', stepFromS: 473, stepToS: 473 }), 'Taking a closer look at 7:53');
  assert.equal(aiClipStep({ step: '' }), 'Getting the recording ready');
});

test('one clip at a time: keeping saves the player\'s words and plays the next', async () => {
  const f = setup(status({ clips: [clip('a', 95), clip('b', 200)] }));
  await f.panel.check(42);
  assert.deepEqual([f.el('count').textContent, f.el('clock').textContent, f.el('find').hidden], ['2 to look at', '1:35', true]);
  assert.deepEqual([f.el('decide').hidden, f.el('watch-label').textContent, f.el('watch').classList.contains('ui-btn-primary')], [true, 'Watch clip', true]);
  f.el('watch').fire('click');
  assert.deepEqual([f.el('decide').hidden, f.el('watch-label').textContent, f.el('watch').classList.contains('ui-btn-primary')], [false, 'Watch again', false]);
  f.el('note').value = '  Stay out of W range ';
  f.el('note').fire('input');
  f.page.reply = status({ clips: [clip('a', 95, 'kept'), clip('b', 200)] });
  await f.el('keep').fire('click');
  assert.deepEqual(f.writes(), [['keep_ai_clip', { payload: { gameId: 42, clipId: 'a', note: 'Stay out of W range' } }]]);
  assert.deepEqual([f.kept, f.played], [[9], [[80, 105], [185, 210]]]);
  assert.deepEqual([f.el('clock').textContent, f.el('note').value], ['3:20', '']);
});

test('a status read never overwrites what is being typed, and a failed save keeps it', async () => {
  const f = setup(status({ clips: [clip('a', 95)] }), { answers: { keep_ai_clip: { ok: false, error: 'save_failed' } } });
  await f.panel.check(42);
  f.el('note').value = 'half a thought';
  f.el('note').fire('input');
  f.target.dispatchEvent(Object.assign(new Event('revu:ai-clips-progress'), { detail: { gameId: 42 } }));
  await flush();
  await f.el('keep').fire('click');
  assert.equal(f.el('note').value, 'half a thought');
  assert.equal(f.el('message').textContent, aiClipProblem('save_failed'));
  assert.equal(f.el('message').classList.contains('is-error'), true);
  await f.panel.check(0);
  await f.panel.check(42);
  assert.equal(f.el('note').value, 'half a thought', 'leaving the page and coming back keeps the draft');
});

test('drop can be undone', async () => {
  const f = setup(status({ clips: [clip('a', 95)] }));
  await f.panel.check(42);
  f.page.reply = status({ clips: [clip('a', 95, 'dropped')] });
  f.el('drop').fire('click');
  await flush();
  assert.deepEqual([f.el('card').hidden, f.el('undo').hidden, f.el('message').textContent], [true, false, 'Skipped.']);
  f.page.reply = status({ clips: [clip('a', 95)] });
  f.el('undo').fire('click');
  await flush();
  assert.deepEqual(f.writes().map(([, a]) => a.payload.dropped), [true, false]);
  assert.deepEqual([f.el('card').hidden, f.el('undo').hidden], [false, true]);
});

test('a game searched for one objective offers the others, and new clips never move the one on screen', async () => {
  const f = setup(status({ more: 2, clips: [clip('b', 200)] }));
  await f.panel.check(42);
  assert.deepEqual([f.el('find').hidden, f.el('find').textContent], [false, 'Search 2 more objectives']);
  f.page.reply = status({ clips: [clip('a', 95), clip('b', 200)] });
  await f.panel.check(42);
  assert.deepEqual([f.el('clock').textContent, f.el('count').textContent, f.el('find').hidden], ['3:20', '2 to look at', true]);
  f.page.reply = status({ state: 'failed', reason: 'quota', clips: [clip('b', 200)] });
  await f.panel.check(42);
  assert.match(f.el('message').textContent, /limit stopped this search/, 'a failure shows beside the clips already found');
});

test('undo brings back the clip that was skipped, not the next one', async () => {
  const f = setup(status({ clips: [clip('a', 95), clip('b', 200)] }));
  await f.panel.check(42);
  f.page.reply = status({ clips: [clip('a', 95, 'dropped'), clip('b', 200)] });
  f.el('drop').fire('click');
  await flush();
  assert.equal(f.el('clock').textContent, '3:20');
  f.page.reply = status({ clips: [clip('a', 95), clip('b', 200)] });
  f.el('undo').fire('click');
  await flush();
  assert.equal(f.el('clock').textContent, '1:35');
});

test('saying it out loud keeps the clip, then opens the narration', async () => {
  const f = setup(status({ clips: [clip('a', 95), clip('b', 200)] }));
  await f.panel.check(42);
  f.page.reply = status({ clips: [clip('a', 95, 'kept'), clip('b', 200)] });
  await f.el('record').fire('click');
  assert.deepEqual([f.kept, f.recorded, f.played], [[9], [9], []]);

  const silent = setup(status({ clips: [clip('a', 95)] }), { canRecord: false });
  await silent.panel.check(42);
  assert.equal(silent.el('record').hidden, true);
});

test('results and failures are worded', async () => {
  for (const [over, text] of [[{ reason: 'none' }, /No clear moments/], [{ reason: 'not_visible' }, /can't show these objectives/],
    [{ state: 'failed', reason: 'quota' }, /^The daily AI clip limit stopped this search\. It resets every day at .*\d.*\.$/], [{ clips: [clip('a', 95, 'kept')] }, /been through every clip/]]) {
    const f = setup(status(over));
    await f.panel.check(42);
    assert.match(f.el('message').textContent, text);
    assert.equal(f.el('find').textContent, 'Search again');
  }
  assert.equal(aiClipClock(754.6), '12:34');
  assert.equal(aiClipProblem('anything'), 'Something went wrong. Try again.');
});

test('a search that failed is worded as one, and saving a clip changes nothing about it', async () => {
  const partly = (state, over) => status({ state: 'failed', reason: 'failed', more: 1, clips: [clip('a', 95, state)], ...over });
  const said = async reply => { const f = setup(reply); await f.panel.check(42); return [f.el('message').textContent, f.el('find').textContent]; };
  for (const state of ['new', 'kept']) {
    assert.deepEqual(await said(partly(state)), ['Not every learning objective could be searched.', 'Search 1 more objective']);
    // A second search of the whole game, which found clips for some of it.
    assert.deepEqual(await said(partly(state, { more: 0 })), ['The search could not be completed.', 'Search again']);
  }
  assert.deepEqual(await said(partly('new', { clips: [] })), ['The search could not be completed.', 'Search 1 more objective']);
});

test('a typed lesson outlives a restart, and only the newest fifty are kept', () => {
  const saved = new Map(), storage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  try {
    for (let i = 1; i <= 52; i++) lessonDrafts().set(`clip-${i}`, `Lesson ${i}`);
    const drafts = lessonDrafts();
    assert.deepEqual([drafts.get('clip-2'), drafts.get('clip-3'), drafts.get('clip-52')], ['', 'Lesson 3', 'Lesson 52']);
    drafts.set('clip-3', 'Changed');
    drafts.set('clip-53', 'Newest');
    assert.deepEqual([drafts.get('clip-3'), drafts.get('clip-4')], ['Changed', ''], 'the lesson written last goes last');
    drafts.set('clip-3', '');
    assert.equal(Object.keys(JSON.parse(saved.get('revu-ai-clip-lessons'))).length, 49);
  } finally { delete globalThis.localStorage; }
});
