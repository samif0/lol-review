import test from 'node:test';
import assert from 'node:assert/strict';
import { CLIPS_HREF, finishOpensClips, leadView, pendingReviews, planHome, QUEUE_HREF, rowView, sessionState, sessionView, suggestedFocus, todayLine } from '../ui/home-plan.mjs';

// What Home says to do next: one step leads, the rest follow in order, and nothing is
// listed twice.
const match = (gameId, extra = {}) => ({ gameId, championName: 'Jinx', enemyChampion: 'Caitlyn', win: true, kills: 8, deaths: 2, assists: 11,
  duration: '32:11', datePlayed: 'Jun 14, 20:42', hasReview: false, ...extra });
const queue = (items, count = items.length) => ({ count, allReviewed: count === 0, items });
const objectives = [{ id: 2, title: 'Ward the river' }, { id: 1, title: 'Plan every recall', isPriority: true }];
const trend = { moments: 4, games: 3, title: 'Track the jungler', href: 'patterns.html?pattern=obj3' };
const open = { sessionIntention: 'Trade when their spell is down', debriefRating: null };
const clips = (extra = {}) => ({ waiting: 12, from: '5 games, for 3 learning objectives', earlier: false, over: true, ended: 0, searching: 0, missed: 0, limit: '', ...extra });
const kinds = (d, options) => planHome(d, options).map(step => step.kind);

test('without a session: newest match, the rest of the queue, repeated mistakes, then a session', () => {
  const d = { unreviewed: queue([match(5), match(4), match(3)], 5), activeObjectives: objectives, intent: {} };
  const steps = planHome(d, { trend });
  assert.deepEqual(steps.map(step => step.kind), ['review', 'queue', 'patterns', 'session']);
  assert.equal(steps[0].game.gameId, 5);
  assert.equal(steps[1].count, 4, 'the lead match is not counted again');
  assert.deepEqual(steps[1].games.map(game => game.gameId), [4, 3]);
  assert.deepEqual(kinds({ ...d, unreviewed: queue([match(5)]) }), ['review', 'session']);
  assert.deepEqual(kinds({ ...d, unreviewed: queue([]) }), ['session'], 'nothing waiting: the session leads');
  assert.deepEqual(kinds({ ...d, unreviewed: queue([]) }, { trend }), ['patterns', 'session']);
});

test('one match left after the lead is named instead of counted', () => {
  const steps = planHome({ unreviewed: queue([match(5), match(4)]), activeObjectives: objectives });
  assert.deepEqual(steps.map(step => step.kind), ['review', 'review', 'session']);
  assert.equal(steps[1].game.gameId, 4);
  // The snapshot can count more than it lists.
  const capped = planHome({ unreviewed: queue([match(5)], 2), activeObjectives: objectives });
  assert.deepEqual(capped.map(step => step.kind), ['review', 'queue', 'session']);
  assert.equal(rowView(capped[1]).title, 'Review 1 more match');
  assert.equal(rowView(capped[1]).sub, 'In your Match library');
});

test('an open session leads, and reviews wait until after it', () => {
  const d = { unreviewed: queue([match(5), match(4)]), activeObjectives: [], intent: open };
  assert.deepEqual(kinds(d, { trend }), ['session', 'queue', 'patterns'], 'no new objective or second session is offered mid-session');
  assert.equal(planHome(d)[1].count, 2);
  assert.deepEqual(kinds({ ...d, unreviewed: queue([match(5)]) }), ['session', 'review']);
  assert.equal(sessionState(d), 'running');
  assert.equal(sessionState({ intent: { ...open, carriedOver: true } }), 'carried');
  assert.equal(sessionState({ intent: { ...open, debriefRating: 7 } }), 'idle');
  assert.equal(sessionState({}), 'idle');
});

test('the last session\'s AI clips come first, and during a session right after it', () => {
  const d = { unreviewed: queue([match(5), match(4), match(3)]), activeObjectives: objectives };
  assert.deepEqual(kinds(d, { trend, clips: clips() }), ['clips', 'review', 'queue', 'patterns', 'session']);
  assert.deepEqual(kinds({ ...d, unreviewed: queue([]) }, { clips: clips({ waiting: 1 }) }), ['clips', 'session']);
  for (const carriedOver of [false, true]) {
    assert.deepEqual(kinds({ ...d, intent: { ...open, carriedOver } }, { trend, clips: clips() }), ['session', 'clips', 'queue', 'patterns']);
  }
});

test('while another game may follow, the AI clips are a row under the lead', () => {
  const d = { unreviewed: queue([match(5), match(4), match(3)]), activeObjectives: objectives };
  const between = clips({ over: false });
  assert.deepEqual(kinds(d, { trend, clips: between }), ['review', 'clips', 'queue', 'patterns', 'session']);
  assert.deepEqual(kinds({ ...d, unreviewed: queue([]) }, { clips: between }), ['session', 'clips']);
  assert.deepEqual(kinds({ ...d, intent: open }, { clips: between }), ['session', 'clips', 'queue']);
  assert.deepEqual(kinds(d, { clips: clips({ over: false, earlier: true }) }), ['review', 'queue', 'clips', 'session']);
});

test('AI clips of earlier games wait until the reviews are done', () => {
  const d = { unreviewed: queue([match(5), match(4), match(3)]), activeObjectives: objectives };
  const earlier = clips({ earlier: true });
  assert.deepEqual(kinds(d, { trend, clips: earlier }), ['review', 'queue', 'clips', 'patterns', 'session']);
  assert.deepEqual(kinds({ ...d, intent: open }, { trend, clips: earlier }), ['session', 'queue', 'clips', 'patterns']);
  // They never lead: with the reviews done they follow whatever is next.
  const done = { ...d, unreviewed: queue([]) };
  assert.deepEqual(kinds(done, { clips: earlier }), ['session', 'clips']);
  assert.deepEqual(kinds(done, { trend, clips: earlier }), ['patterns', 'clips', 'session']);
  assert.deepEqual(kinds({ ...done, activeObjectives: [] }, { clips: earlier }), ['objective', 'clips', 'session']);
});

test('finishing a session goes on to its clips, and yesterday\'s does so only right after playing', () => {
  const now = Date.UTC(2026, 11, 28, 5), hoursAgo = hours => now / 1000 - hours * 3600;
  const today = { intent: open }, yesterday = { intent: { ...open, carriedOver: true } };
  assert.equal(finishOpensClips(today, clips({ ended: hoursAgo(9) }), now), true);
  assert.equal(finishOpensClips(yesterday, clips({ ended: hoursAgo(0.2) }), now), true, 'played past midnight');
  assert.equal(finishOpensClips(yesterday, clips({ ended: hoursAgo(9) }), now), false, 'closed on the way into the next game');
  for (const none of [null, clips({ waiting: 0, searching: 2 }), clips({ earlier: true })]) assert.equal(finishOpensClips(today, none, now), false);
});

test('a search with nothing to look at is a row after a session, and never the lead', () => {
  const d = { unreviewed: queue([match(5), match(4), match(3)]), activeObjectives: objectives };
  for (const search of [{ searching: 3 }, { missed: 2 }]) {
    const none = clips({ waiting: 0, from: '', ...search });
    assert.deepEqual(kinds(d, { trend, clips: none }), ['review', 'clips', 'queue', 'patterns', 'session']);
    assert.deepEqual(kinds({ ...d, unreviewed: queue([]) }, { clips: none }), ['session', 'clips']);
    assert.deepEqual(kinds({ ...d, intent: open }, { clips: none }), ['session', 'queue'], 'the open session comes first');
  }
  // Under a used up daily limit there is nothing to do yet, so everything else comes first.
  const limited = clips({ waiting: 0, from: '', missed: 2, limit: 'at 7:00 PM' });
  assert.deepEqual(kinds(d, { trend, clips: limited }), ['review', 'queue', 'patterns', 'session', 'clips']);
  assert.deepEqual(kinds(d, { trend, clips: { ...limited, searching: 1 } }), ['review', 'clips', 'queue', 'patterns', 'session']);
});

test('a player with no learning objectives is asked to choose one; a snapshot that says nothing is not', () => {
  assert.deepEqual(kinds({ unreviewed: queue([]), activeObjectives: [] }), ['objective', 'session']);
  assert.deepEqual(kinds({ unreviewed: queue([match(5)]), activeObjectives: [] }), ['review', 'objective', 'session']);
  assert.deepEqual(kinds({}), ['session']);
  assert.deepEqual(kinds(null), ['session']);
});

test('the queue count is the server\'s, and reviewed matches are never offered', () => {
  assert.equal(pendingReviews({ unreviewed: queue([match(5)], 12) }).count, 12);
  const reviewed = pendingReviews({ unreviewed: queue([match(5, { hasReview: true })], 2) });
  assert.deepEqual([reviewed.count, reviewed.games.length], [2, 0]);
  assert.deepEqual(kinds({ unreviewed: queue([match(5, { hasReview: true })], 2), activeObjectives: objectives }), ['queue', 'session']);
  assert.deepEqual(pendingReviews({ unreviewed: { count: 3, allReviewed: true, items: [match(5)] } }), { count: 0, games: [] });
  assert.equal(pendingReviews({ unreviewed: { items: [match(5), match(4)] } }).count, 2, 'no count: the items are the queue');
});

test('the lead names the match, its result and the objective to check, and can be skipped', () => {
  const d = { today: '2026-06-14', unreviewed: queue([match(5)]), activeObjectives: objectives };
  const view = leadView(planHome(d)[0], d);
  assert.deepEqual([view.title, view.result, view.meta], ['Review Jinx vs Caitlyn', { word: 'Victory', key: 'win' }, '8 / 2 / 11 · 32:11 · Today']);
  assert.deepEqual([view.focusLabel, view.focus], ['Learning objective: ', 'Plan every recall']);
  assert.deepEqual([view.action, view.href, view.skipId], ['Review match', 'review.html?gameId=5', '5']);
  const bare = leadView({ kind: 'review', game: match(6, { enemyChampion: '', isRemake: true, kills: undefined, kdaText: '3/9/8' }) }, {});
  assert.deepEqual([bare.title, bare.result.key, bare.focusLabel, bare.focus], ['Review Jinx', 'remake', '', '']);
  assert.match(bare.meta, /^3 \/ 9 \/ 8 · 32:11/);
  assert.equal(leadView({ kind: 'review', game: match('5&other=7') }, {}).href, 'review.html?gameId=5%26other%3D7');
});

test('every other step has a title, one action and a page to open', () => {
  const steps = [{ kind: 'clips', clips: clips() }, { kind: 'queue', count: 2, games: [] }, { kind: 'patterns', trend }, { kind: 'objective' }];
  assert.deepEqual(steps.map(step => { const v = leadView(step, {}); return [v.title, v.action, v.href, v.skipId]; }), [
    ['Go through 12 AI clips', 'Watch them', CLIPS_HREF, ''],
    ['Review 2 matches', 'Open Match library', QUEUE_HREF, ''],
    ['Go over 4 repeated mistakes', 'Watch them', trend.href, ''],
    ['Choose one thing to practice', 'Add a learning objective', 'objectives.html', ''],
  ]);
  const one = leadView({ kind: 'clips', clips: clips({ waiting: 1, from: '1 game, for 1 learning objective' }) }, {});
  assert.deepEqual([one.title, one.action], ['Go through 1 AI clip', 'Watch it']);
  assert.equal(one.why, 'From 1 game, for 1 learning objective.');
  assert.equal(leadView({ kind: 'clips', clips: clips({ searching: 1 }) }, {}).why, 'From 5 games, for 3 learning objectives. 1 game is still being searched.');
  assert.match(leadView({ kind: 'clips', clips: clips({ searching: 2 }) }, {}).why, /2 games are still being searched\.$/);
  assert.equal(leadView({ kind: 'patterns', trend: { ...trend, moments: 1, games: 0 } }, {}).title, 'Go over 1 repeated mistake');
  assert.doesNotMatch(leadView({ kind: 'patterns', trend: { ...trend, games: 0 } }, {}).why, /game/);
});

test('rows name up to two matches and count the rest', () => {
  const row = (games, count, more = true) => rowView({ kind: 'queue', games, count, more });
  const ashe = match(4, { championName: 'Ashe', enemyChampion: 'Lucian' });
  assert.deepEqual([row([match(5), ashe, match(3)], 4).title, row([match(5), ashe, match(3)], 4).sub],
    ['Review 4 more matches', 'Jinx vs Caitlyn, Ashe vs Lucian and 2 more']);
  assert.equal(row([match(5), ashe], 2, false).title, 'Review 2 matches');
  assert.equal(row([match(5), ashe], 2).sub, 'Jinx vs Caitlyn and Ashe vs Lucian');
  assert.equal(rowView({ kind: 'review', game: ashe }, { today: '2026-06-14' }).sub, 'Victory · 8 / 2 / 11 · 32:11 · Today');
  assert.equal(rowView({ kind: 'patterns', trend }).sub, 'Track the jungler, across 3 games');
  assert.deepEqual(rowView({ kind: 'clips', clips: clips() }),
    { icon: 'clips', title: 'Go through 12 AI clips', sub: 'From 5 games, for 3 learning objectives', href: CLIPS_HREF });
  assert.deepEqual(rowView({ kind: 'clips', clips: clips({ waiting: 0, from: '', searching: 1 }) }),
    { icon: 'clips', title: 'Finding AI clips', sub: 'Still looking through 1 game', href: CLIPS_HREF });
  assert.deepEqual(rowView({ kind: 'clips', clips: clips({ waiting: 0, from: '', missed: 3 }) }),
    { icon: 'clips', title: 'Find AI clips in 3 games', sub: 'Not fully searched yet', href: CLIPS_HREF });
  assert.equal(rowView({ kind: 'clips', clips: clips({ waiting: 0, from: '', missed: 3, limit: 'Tuesday at 7:00 PM' }) }).sub,
    "Today's limit is used up. It resets Tuesday at 7:00 PM");
  // A clip left over from an earlier game does not hide how far the session's own searches are.
  const old = extra => rowView({ kind: 'clips', clips: clips({ waiting: 1, from: '1 earlier game, for 1 learning objective', earlier: true, ...extra }) }).sub;
  assert.equal(old({}), 'From 1 earlier game, for 1 learning objective');
  assert.equal(old({ searching: 4 }), 'From 1 earlier game, for 1 learning objective. Still looking through 4 games');
  assert.equal(old({ missed: 1 }), 'From 1 earlier game, for 1 learning objective. 1 game not fully searched yet');
  assert.equal(old({ searching: 4, over: false }), 'From 1 earlier game, for 1 learning objective');
});

test('the session speaks for its state', () => {
  const running = sessionView({ intent: { ...open, stintBlockNumber: 2, withCoach: true } });
  assert.deepEqual([running.kicker, running.title, running.own], ['Session in progress · Block #2 · With coach', open.sessionIntention, true]);
  const carried = sessionView({ intent: { ...open, carriedOver: true } });
  assert.deepEqual([carried.kicker, carried.title, carried.own], ['Previous session', 'Finish your last session', false]);
  assert.match(carried.detail, /^Your focus was "Trade when their spell is down"\./);
  assert.equal(sessionView({ intent: { ...open, debriefRating: 8 } }).title, "You're all caught up");
  assert.equal(sessionView({}).title, 'Start a session');
});

test('a new session starts from the priority objective', () => {
  assert.equal(suggestedFocus({ activeObjectives: objectives }), 'Plan every recall');
  assert.equal(suggestedFocus({ activeObjectives: [{ title: ' ' }, { title: 'Ward the river' }] }), 'Ward the river');
  assert.equal(suggestedFocus({ activeObjectives: [{ title: 'x'.repeat(200) }] }).length, 120, 'the intention field holds 120');
  assert.equal(suggestedFocus({}), '');
});

test('the line under the greeting counts today\'s games', () => {
  assert.equal(todayLine({ totalGames: 2, wins: 1, losses: 1 }), '2 games today: 1 win, 1 loss.');
  assert.equal(todayLine({ totalGames: 3, wins: 0, losses: 3 }), '3 games today: 3 losses.');
  assert.equal(todayLine({ totalGames: 1 }), '1 game today.');
  assert.equal(todayLine({}), 'No games yet today.');
  assert.equal(todayLine(undefined), 'No games yet today.');
});
