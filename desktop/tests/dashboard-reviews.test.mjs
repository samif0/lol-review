import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as homePlan from '../ui/home-plan.mjs';

// Reviews on Home: the newest pending match leads, the rest of the queue is one step under it.

const source = (await readFile(new URL('../ui/app.js', import.meta.url), 'utf8')).replace(/^import .*?;\r?\n/gm, '');

function fixture(reply = async () => ({})) {
  const ids = new Map(), listeners = new Map(), requests = [], writes = [];
  function element(tagName = 'DIV') {
    const names = new Set(), attributes = new Map();
    return {
      tagName, children: [], selectors: new Map(), dataset: {}, textContent: '', hidden: false,
      get lastChild() { return this.children.at(-1) || null; },
      set innerHTML(_) { throw new Error('Dashboard data must remain plain text'); },
      classList: {
        contains: name => names.has(name), add: (...values) => values.forEach(value => names.add(value)),
        remove: (...values) => values.forEach(value => names.delete(value)),
        toggle(name, force) { const active = force ?? !names.has(name); if (active) names.add(name); else names.delete(name); return active; },
      },
      appendChild(child) { if (child.parent) child.parent.removeChild(child); this.children.push(child); child.parent = this; },
      removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; },
      get parentElement() { return this.parent || null; },
      contains(node) { return node === this || this.children.some(child => child.contains(node)); },
      addEventListener() {},
      focus() { document.activeElement = this; },
      select() {},
      querySelector(selector) { return this.selectors.get(selector) || null; },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute: name => attributes.get(name) ?? null,
      closest(selector) {
        if (selector === 'button' && this.tagName === 'BUTTON') return this;
        if (selector === '[data-action]' && this.dataset.action) return this;
        return this.parent?.closest(selector) || null;
      },
    };
  }
  const $ = id => { if (!ids.has(id)) ids.set(id, element()); return ids.get(id); };
  const page = element();
  $('statusline').appendChild($('status-text'));
  $('home-lead-slot').appendChild($('nextstep'));
  $('home-next-skip').tagName = 'BUTTON'; $('home-next-skip').dataset.action = 'skip_review'; $('home-next-skip').disabled = false;
  const document = {
    readyState: 'loading', activeElement: null,
    querySelector: selector => selector === '.home-page' ? page : selector === '#statusline b' ? $('status-text') : null,
    querySelectorAll: () => [],
    createElement: tag => element(tag.toUpperCase()),
    addEventListener(type, listener) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(listener); },
  };
  async function emit(type, target, extra = {}) {
    const event = { target, preventDefault() { this.defaultPrevented = true; }, ...extra };
    for (const handler of listeners.get(type) || []) await handler(event);
    return event;
  }
  const windowListeners = new Map();
  const announced = [];
  const scope = { location: { href: 'dashboard.html', search: '' },
    addEventListener(type, listener) { windowListeners.set(type, listener); },
    top: { dispatchEvent(event) { announced.push(event.type); return true; } } };
  class CustomEvent { constructor(type) { this.type = type; } }
  const context = vm.createContext({ document, window: scope, $, URLSearchParams, CustomEvent, ...homePlan,
    console: { error() {}, info() {} },
    objectiveMetaText: () => '', registerLeaveGuard: () => ({}), mountJournalTakeaway: () => null, mountMissedGames: async () => null, watchPatternTrend: () => ({}), watchSessionClips: () => ({}),
    show: (node, on) => { if (node) node.hidden = !on; },
    clear: node => { node.children = []; },
    tpl(name) {
      const node = element();
      for (const selector of name === 'tpl-step' ? ['.home-step', 'use', '.home-step-t', '.home-step-s'] : ['.k', '.v', '.s']) node.selectors.set(selector, element());
      return node;
    },
    readSnapshot: async (command, sample) => { requests.push({ command, sample }); return reply(); },
    getInvoke: async () => async (command, args) => { writes.push({ command, args: JSON.parse(JSON.stringify(args)) }); },
  });
  vm.runInContext(`${source}\nglobalThis.hooks = { render, loadDashboard, onTrend, onClips };`, context);
  const rows = () => $('home-then-list').children.map(row => ({ title: row.querySelector('.home-step-t').textContent,
    sub: row.querySelector('.home-step-s').textContent, href: row.querySelector('.home-step').href, icon: row.querySelector('use').getAttribute('href') }));
  return { $, page, scope, rows, focused: () => document.activeElement, hooks: context.hooks, requests, writes, emit, announced,
    fire: (type, detail) => windowListeners.get(type)?.({ detail }) };
}

const pendingMatch = { gameId: 42, championName: 'Qiyana', enemyChampion: 'Kindred', win: false,
  gameMode: 'Ranked solo/duo', datePlayed: 'Sep 13, 12:04', duration: '27:47', kdaText: '3/9/8', hasReview: false };
const snapshot = (items, count = items.length, intent = {}) => ({ unreviewed: { count, allReviewed: count === 0, items }, intent });

test('a remake verdict change refetches Home unless an inline editor is open', async () => {
  const f = fixture(async () => snapshot([pendingMatch]));
  await f.fire('revu:remake-updated', { gameId: 42, isRemake: true });
  assert.equal(f.requests.length, 1);
  f.scope.__revuActiveWork = true;
  await f.fire('revu:remake-updated', { gameId: 42, isRemake: false });
  assert.equal(f.requests.length, 1, 'an open Start/End Block editor is never reloaded');
  f.scope.__revuActiveWork = false;
  await new Promise(resolve => setImmediate(resolve)); // the reload before this one is done
  await f.fire('revu:game-reviewed', { gameId: 42, reviewed: true });
  assert.equal(f.requests.length, 2, 'a game reviewed through its AI clips leaves the queue');
});

test('the newest match leads and the rest of the queue is one step, counted by the server', () => {
  const f = fixture();
  const items = Array.from({ length: 8 }, (_, index) => ({ ...pendingMatch, gameId: 42 - index }));
  f.hooks.render(snapshot(items, 12));
  assert.equal(f.$('home-next').hidden, false);
  assert.equal(f.$('home-next-h').textContent, 'Review Qiyana vs Kindred');
  assert.equal(f.$('home-next-go').href, 'review.html?gameId=42');
  assert.equal(f.$('home-next-go').textContent, 'Review match');
  assert.equal(f.$('home-then').hidden, false);
  assert.deepEqual(f.rows(), [{ title: 'Review 11 more matches', sub: 'Qiyana vs Kindred, Qiyana vs Kindred and 9 more',
    href: 'games.html?view=queue', icon: '#home-i-review' }], 'Home names the queue instead of reproducing it');

  f.hooks.render(snapshot([{ ...pendingMatch, hasReview: true }], 2));
  assert.equal(f.$('home-next-h').textContent, 'Review 2 matches', 'a reviewed match is never offered for review');
  assert.equal(f.$('home-next-go').href, 'games.html?view=queue');
  assert.equal(f.$('home-next-skip').hidden, true, 'only a single match can be skipped');
  assert.equal(f.$('home-next-skip').dataset.gameId, undefined);
});

test('the lead reads like the library: result, KDA, length, day, and the objective to check', () => {
  const f = fixture();
  const remake = { ...pendingMatch, gameId: 41, isRemake: true, kills: 0, deaths: 0, assists: 1 };
  f.hooks.render({ ...snapshot([pendingMatch, remake]), today: '2026-09-13', activeObjectives: [{ id: 1, title: 'Track the jungler' }] });
  assert.equal(f.$('home-next-result').textContent, 'Defeat');
  assert.equal(f.$('home-next-result').dataset.result, 'loss');
  assert.equal(f.$('home-next-details').textContent, '3 / 9 / 8 · 27:47 · Today');
  assert.equal(f.$('home-next-focus').hidden, false);
  assert.equal(f.$('home-next-focus-label').textContent + f.$('home-next-focus-text').textContent, 'Learning objective: Track the jungler');
  assert.equal(f.rows()[0].sub, 'Remake · 0 / 0 / 1 · 27:47 · Today', 'a single match left is named');
  assert.equal(f.rows()[0].href, 'review.html?gameId=41');

  f.hooks.render(snapshot([{ ...pendingMatch, win: undefined }]));
  assert.equal(f.$('home-next-result').hidden, true);
  assert.equal(f.$('home-next-result').dataset.result, undefined, 'a color never outlives its result');
  assert.equal(f.$('home-next-focus').hidden, true);
});

test('the lead links straight to its match and renders matchup text safely', () => {
  const f = fixture(), championName = '<img src=x onerror=alert(1)>';
  f.hooks.render(snapshot([{ ...pendingMatch, gameId: '42&other=7', championName }, { ...pendingMatch, gameId: 41 }]));
  assert.equal(f.$('home-next-go').href, 'review.html?gameId=42%26other%3D7');
  assert.equal(f.$('home-next-h').textContent, `Review ${championName} vs Kindred`);
  assert.equal(f.$('home-next-skip').getAttribute('aria-label'), `Skip review for ${championName} vs Kindred`);
  assert.equal(f.$('home-next-skip').dataset.gameId, '42&other=7');
});

test('skipping the last pending match posts its id, and the session takes its place and the focus', async () => {
  let current = snapshot([pendingMatch]);
  const f = fixture(async () => current);
  await f.hooks.loadDashboard();
  assert.equal(f.$('nextstep').parentElement, f.$('home-session-slot'), 'a later step');
  const skip = f.$('home-next-skip');
  assert.equal(skip.hidden, false);
  current = snapshot([]);
  const event = await f.emit('click', skip);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(f.writes, [{ command: 'skip_review', args: { payload: { gameId: 42 } } }]);
  assert.deepEqual(f.announced, ['revu:games-changed'], 'the shell sidebar refreshes its review count');
  assert.equal(f.requests.length, 2, 'Skip loads a fresh server snapshot');
  assert.equal(f.$('home-next').hidden, true);
  assert.equal(f.$('nextstep').parentElement, f.$('home-lead-slot'));
  assert.equal(f.$('nextstep-h').textContent, 'Start a session');
  assert.equal(f.focused(), f.$('nextstep-h'), 'keyboard focus follows the next step');
  assert.equal(f.$('home-then').hidden, true);
  assert.equal(f.scope.location.href, 'dashboard.html', 'Skip must not also open the match');
  assert.equal(skip.disabled, false);
});

test('skipping with more to review moves the next match up and returns focus to Skip', async () => {
  let current = snapshot([pendingMatch, { ...pendingMatch, gameId: 41, championName: 'Ahri' }]);
  const f = fixture(async () => current);
  await f.hooks.loadDashboard();
  const skip = f.$('home-next-skip');
  current = snapshot([{ ...pendingMatch, gameId: 41, championName: 'Ahri' }]);
  await f.emit('click', skip);
  assert.equal(f.$('home-next-h').textContent, 'Review Ahri vs Kindred');
  assert.equal(skip.dataset.gameId, '41');
  assert.equal(f.focused(), skip);
});

test('an open session leads with its own actions and dates, and the reviews follow it', () => {
  const f = fixture();
  for (const carriedOver of [false, true]) {
    const blockDate = carriedOver ? '2026-09-12' : '2026-09-13';
    f.hooks.render(snapshot([pendingMatch], 1, {
      sessionIntention: 'Check the map before a trade', debriefRating: null,
      carriedOver, blockDate, withCoach: true, stintBlockNumber: 2,
    }));
    assert.equal(f.$('home-next').hidden, true);
    assert.equal(f.$('nextstep').parentElement, f.$('home-lead-slot'));
    assert.deepEqual(f.rows().map(row => row.title), ['Review Qiyana vs Kindred']);
    assert.equal(f.$('home-then-h').textContent, carriedOver ? 'After that' : "When you're done playing");
    assert.equal(f.$('nextstep-cta').textContent, 'Finish session');
    assert.equal(f.$('nextstep-cta').dataset.action, 'end_block');
    assert.equal(f.$('nextstep-cta').dataset.blockDate, blockDate);
    assert.equal(f.$('nextstep-cta').classList.contains('ui-btn-primary'), carriedOver, 'while playing, the next step is a game and not this button');
    assert.equal(f.$('nextstep-k').textContent, `${carriedOver ? 'Previous session' : 'Session in progress'} · Block #2 · With coach`);
    assert.equal(f.$('nextstep-h').textContent, carriedOver ? 'Finish your last session' : 'Check the map before a trade');
    assert.equal(f.$('nextstep-p').textContent.includes('Check the map before a trade'), carriedOver, 'the old focus is still named');
  }
  f.hooks.render(snapshot([pendingMatch], 1, { sessionIntention: 'Done', debriefRating: 8 }));
  assert.equal(f.$('nextstep-cta').dataset.action, 'start_block');
  assert.equal(f.$('nextstep-cta').dataset.blockDate, undefined, 'Completing a session removes its old write target');
  assert.equal(f.$('home-next').hidden, false, 'the review leads again');
});

test('the session\'s AI clips lead Home as soon as they are found and the session is over', () => {
  const f = fixture();
  f.hooks.render(snapshot([pendingMatch]));
  assert.equal(f.$('home-next-h').textContent, 'Review Qiyana vs Kindred');
  f.hooks.onClips({ waiting: 0, from: '', earlier: false, over: true, searching: 3, missed: 0 });
  assert.equal(f.$('home-next-h').textContent, 'Review Qiyana vs Kindred');
  assert.deepEqual(f.rows(), [{ title: 'Finding AI clips', sub: 'Still looking through 3 games', href: 'clips.html', icon: '#home-i-clips' }]);
  const found = { waiting: 12, from: '5 games, for 3 learning objectives', earlier: false, over: false, searching: 1, missed: 0 };
  f.hooks.onClips(found);
  assert.equal(f.$('home-next-h').textContent, 'Review Qiyana vs Kindred', 'the next game may be minutes away');
  assert.deepEqual(f.rows().map(row => row.title), ['Go through 12 AI clips']);
  f.hooks.onClips({ ...found, over: true });
  assert.equal(f.$('home-next-h').textContent, 'Go through 12 AI clips');
  assert.equal(f.$('home-next-go').href, 'clips.html');
  assert.equal(f.$('home-next-skip').hidden, true);
  assert.deepEqual(f.rows().map(row => row.title), ['Review Qiyana vs Kindred']);
  f.hooks.onClips(null);
  assert.equal(f.$('home-next-h').textContent, 'Review Qiyana vs Kindred');
  assert.deepEqual(f.rows(), []);
});

test('a mistake trend joins the plan when it lands and leaves it when a game starts', () => {
  const f = fixture();
  const trend = { moments: 4, games: 3, title: 'Track the jungler', href: 'patterns.html?pattern=obj3' };
  f.hooks.onTrend(trend);
  f.hooks.render(snapshot([pendingMatch]));
  assert.deepEqual(f.rows(), [{ title: 'Go over 4 repeated mistakes', sub: 'Track the jungler, across 3 games', href: trend.href, icon: '#home-i-patterns' }]);
  f.hooks.onTrend(null);
  assert.deepEqual(f.rows(), []);
  assert.equal(f.$('home-then').hidden, false, 'the session is still a later step');
  f.hooks.render(snapshot([]));
  f.hooks.onTrend(trend);
  assert.equal(f.$('home-next-h').textContent, 'Go over 4 repeated mistakes');
  assert.equal(f.$('home-next-go').href, trend.href);
});
