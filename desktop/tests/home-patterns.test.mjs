import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readyTrend, watchPatternTrend } from '../ui/home-patterns.mjs';

// Home's step for a mistake trend ready to review: absent whenever the sidecar holds the
// nudge back or the check fails, and gone at once when champ select or a game starts
// while Home stays open.

const ready = { notify: true, readyCount: 2, patternKey: 'bad_objective_evidence:obj3', title: 'Track the jungler',
  momentCount: 4, gameCount: 3, quietReason: '', errorText: '' };
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };

test('a ready trend carries its counts, its title and its place on the Patterns page', () => {
  assert.deepEqual(readyTrend(ready), { moments: 4, games: 3, title: 'Track the jungler', href: 'patterns.html?pattern=bad_objective_evidence%3Aobj3' });
  for (const quiet of [{ ...ready, notify: false, quietReason: 'recent_review' }, { ...ready, notify: false, quietReason: 'live' },
    { ...ready, errorText: "Couldn't check your patterns." }, { ...ready, momentCount: 0 }, { ...ready, patternKey: '' }, null]) {
    assert.equal(readyTrend(quiet), null, JSON.stringify(quiet));
  }
});

test('a failed read reports no trend', async () => {
  const seen = [];
  await watchPatternTrend(trend => seen.push(trend), { read: async () => { throw new Error('sidecar restarting'); }, getListen: async () => null }).ready;
  assert.deepEqual(seen, [null]);
});

test('champ select or a game drops the trend at once while Home stays open; their end asks again', async () => {
  const reads = [];
  let trend = null, listener = null, reply = ready, release = null;
  const watch = watchPatternTrend(next => { trend = next; }, {
    read: async command => { reads.push(command); if (release) await new Promise(resolve => { release = resolve; }); return structuredClone(reply); },
    getListen: async () => async (name, fn) => { assert.equal(name, 'lcu-event'); listener = fn; },
  });
  await watch.first;
  assert.equal(trend?.moments, 4, 'the first answer is in when `first` settles');
  await watch.ready;
  assert.deepEqual(reads, ['get_pattern_nudge']);

  const emit = (type, payload = {}) => listener({ payload: { type, payload } });
  emit('champSelectStarted');
  assert.equal(trend, null, 'dropped before any read');

  // The sidecar holds the nudge while the lobby is open; a dodge asks again.
  reply = { ...ready, notify: false, quietReason: 'live' };
  emit('champSelectUpdated');
  await settle();
  assert.equal(reads.length, 1, 'other live events change nothing');
  reply = ready;
  emit('champSelectCancelled');
  await settle();
  assert.equal(trend?.moments, 4);

  // A read already in flight when a game starts cannot bring the step back.
  release = () => {};
  const inFlight = watch.refresh();
  emit('gameInProgress');
  release();
  await inFlight;
  assert.equal(trend, null);
  release = null;

  emit('gameEnded', { saved: true });
  await settle();
  assert.equal(trend?.moments, 4);

  emit('liveState', { isGameInProgress: true });
  assert.equal(trend, null);
  emit('lcuConnection', { connected: false });
  await settle();
  assert.equal(trend?.moments, 4, 'closing the client ends the lobby; the sidecar decides');
});

test('the watcher only reads', async () => {
  const code = await readFile(new URL('../ui/home-patterns.mjs', import.meta.url), 'utf8');
  const source = code.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(source, /innerHTML|Notification|showNotification|location\./);
  assert.doesNotMatch(code, /[–—]/);
});
