import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { APP_NAME } from '../brand.mjs';
import { registrationFor } from '../recording-registration.mjs';
import { recordingStatusText } from '../../ui/recording-settings.mjs';
import { fixture, settle, start } from './recording-fixture.mjs';

// The fixture's video runs from 0.5 s to 60.5 s on the game clock of match 501.
const tick = async f => { await f.service.tick(); await settle(f.service); };
const closeLeague = async f => { f.service.onGame({ pid: 100, running: false }); await settle(f.service); };
const leaveMatch = f => Object.assign(f.context, { isGameInProgress: false, gameId: null, gameTimeSeconds: null });
const at = time => new Date(time).toISOString();
// The match ended: its clock was read last `age` ms before the client confirmed the end.
const endMatch = (f, { clock = 57, age = 0, length } = {}) => Object.assign(leaveMatch(f), { lastEndedGameId: 501,
  lastEndedGameTimeSeconds: clock, lastEndedObservedAt: clock === null ? null : at(f.now() - age),
  lastEndedConfirmedAt: at(f.now()), lastEndedGameLengthSeconds: length });
const saved = async f => JSON.parse(await readFile(path.join(f.registrations[0].filePath, '../session.json'), 'utf8'));

test('a last clock reading just too old to prove the end waits for the length of the match', async t => {
  const f = await fixture(t); await start(f); await closeLeague(f);
  endMatch(f, { age: 10_010 }); await tick(f);
  assert.deepEqual(f.registrations, [], 'nothing is decided while the proof can still arrive');
  assert.equal(f.service.state, 'finalizing');
  f.context.lastEndedGameLengthSeconds = 58; await tick(f);
  assert.equal(f.registrations[0].complete, true);
  assert.equal(recordingStatusText(f.service.getStatus()), 'Recording saved. Recording saved for this match.');
  const session = await saved(f);
  assert.equal(session.state, 'saved'); assert.equal(session.reason, null);
  assert.equal(session.matchEndEvidence.lengthSeconds, 58);
});

test('a match that ended without a post-game phase is complete once match history gives its end', async t => {
  const f = await fixture(t); await start(f); await closeLeague(f);
  leaveMatch(f); f.advance(7000); await tick(f);
  assert.deepEqual(f.registrations, []);
  endMatch(f, { age: 17_000, length: 62 }); await tick(f);
  assert.equal(f.registrations[0].complete, true); assert.equal(f.service.state, 'saved');
});

test('a fresh clock and the length of the match each prove the end alone', async t => {
  for (const proof of [{ clock: 60, age: 10_000 }, { clock: null, length: 62 }]) {
    const f = await fixture(t); await start(f); await closeLeague(f);
    endMatch(f, proof); await tick(f);
    assert.equal(f.registrations[0].complete, true, JSON.stringify(proof));
  }
});

test('an end that could not be confirmed is saved and says so; it is never called partial', async t => {
  const f = await fixture(t); await start(f);
  const request = f.service.backend.request;
  f.service.backend.request = async (route, options) => {
    const reply = await request(route, options);
    return route.endsWith('/register') ? { ...reply, status: 'linked-partial' } : reply;
  };
  await closeLeague(f); leaveMatch(f);
  f.advance(179_000); await tick(f);
  assert.deepEqual(f.registrations, []);
  f.advance(2000); await tick(f);
  assert.equal(f.registrations[0].complete, false, 'it is still not claimed to be complete');
  assert.equal(recordingStatusText(f.service.getStatus()),
    `Recording saved. ${APP_NAME} could not confirm that it runs to the end of the match.`);
  const session = await saved(f);
  assert.equal(session.state, 'saved'); assert.equal(session.complete, false);
  assert.equal(session.reason, 'match-end-unverified');
});

test('a recording that misses part of its match stays partial when the length is known', async t => {
  const partial = async (f, reason, status = /^Partial recording saved\./) => {
    assert.ok(f.registrations.length > 0 && f.registrations.every(row => row.complete === false), reason);
    assert.match(recordingStatusText(f.service.getStatus()), status, reason);
    const session = await saved(f);
    assert.equal(session.state, 'partial'); assert.equal(session.reason, reason);
  };
  const cut = await fixture(t); await start(cut); await closeLeague(cut);
  endMatch(cut, { clock: 1795, length: 1800 }); await tick(cut);
  await partial(cut, 'ended-before-match');

  const late = await fixture(t); late.context.gameTimeSeconds = 120; await start(late); await closeLeague(late);
  endMatch(late, { clock: 178, length: 180 }); await tick(late);
  await partial(late, 'late-or-unverified-start');

  const off = await fixture(t); await start(off);
  endMatch(off, { length: 62 });
  await off.service.saveSettings({ enabled: false, preset: '720p30' }); await settle(off.service);
  await partial(off, 'recording-disabled', /^Recording off\./);

  const reconnect = await fixture(t); await start(reconnect); await closeLeague(reconnect);
  reconnect.service.onGame({ pid: 101, running: true }); await settle(reconnect.service);
  endMatch(reconnect, { length: 62 }); await tick(reconnect);
  assert.equal(reconnect.registrations.length, 2);
  await partial(reconnect, 'reconnect');
});

test('a match still in progress long after League closed went on without the video', async t => {
  const f = await fixture(t); await start(f); await closeLeague(f);
  f.advance(181_000); await tick(f);
  assert.equal((await saved(f)).reason, 'ended-before-match'); assert.equal(f.service.state, 'partial');
  // Another match in progress by then says nothing about this one.
  const next = await fixture(t); await start(next); await closeLeague(next);
  next.context.gameId = 502; next.advance(181_000); await tick(next);
  assert.equal((await saved(next)).reason, 'match-end-unverified'); assert.equal(next.service.state, 'saved');
  // Seconds after League closed the client gives the same answer at an ordinary end.
  const closing = await fixture(t); await start(closing); await closeLeague(closing);
  await closing.service.shutdown();
  assert.equal((await saved(closing)).reason, 'match-end-unverified'); assert.equal(closing.service.state, 'saved');
});

test('a whole video may stop up to ten seconds before the length of its own match', () => {
  const session = { sessionId: 'a', gameId: 501, startedAt: '2026-09-12T12:00:00Z', startedAtVerified: true, durationSeconds: 1830,
    gameClockAnchor: { gameTimeSeconds: 30, observedAt: '2026-09-12T12:01:00Z' } }; // from -30 s to 1800 s
  const decide = (lastEndedGameLengthSeconds, lastEndedGameId = 501) =>
    registrationFor(session, { lastEndedGameId, lastEndedGameLengthSeconds });
  assert.equal(decide(1810).complete, true); assert.equal(decide(1810).reason, undefined);
  assert.equal(decide(1811).complete, false); assert.equal(decide(1811).reason, 'ended-before-match');
  assert.equal(decide(1800, 502).complete, false, 'another match proves nothing');
  assert.equal(decide(1800, 502).reason, 'match-end-unverified');
});
