import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { RecordingService, recordingSettings } from '../recording-service.mjs';
import { gameClockIsRunning } from '../recording-registration.mjs';
import { fixture, settle, start } from './recording-fixture.mjs';

test('recording preferences are explicit and cannot smuggle sources or encoder flags', () => {
  assert.deepEqual(recordingSettings({ enabled: true, preset: '1080p30' }), { enabled: true, preset: '1080p30' });
  // Recording is always game first, so a saved preference can never raise the recorder's priority.
  for (const value of [{ enabled: 1, preset: '720p30' }, { enabled: true, preset: '4k' }, { enabled: true, preset: '720p30', microphone: true },
    { enabled: true, preset: '720p30', priority: 'normal' }]) assert.throws(() => recordingSettings(value));
});
test('no access leaves app usable and preserves the opt-in without starting capture', async t => {
  const f = await fixture(t);
  await f.service.saveSettings({ enabled: true, preset: '1080p30' });
  assert.equal(f.service.getStatus().state, 'unavailable');
  assert.equal(f.service.getStatus().settings.enabled, true);
  assert.deepEqual(f.calls, []);
});

test('hardware detection, actual active encoder and last encoder are visible while durable settings retain the actual ID', async t => {
  for (const encoder of ['obs_nvenc_h264_tex', 'h264_texture_amf', 'obs_qsv11_v2']) {
    const f = await fixture(t, { recordingTest: true });
    f.driver.initialize = async () => ({ encoders: [encoder], selectedEncoder: encoder });
    const original = f.driver.start;
    f.driver.start = async args => ({ ...await original(args), encoder });
    await start(f);
    assert.deepEqual(f.service.getStatus().encoders, [encoder]);
    assert.equal(f.service.getStatus().selectedEncoder, encoder);
    assert.equal(f.service.getStatus().activeEncoder, encoder);
    assert.equal(f.service.getStatus().lastEncoder, encoder);
    f.service.getStatus().encoders.push('obs_x264');
    assert.deepEqual(f.service.getStatus().encoders, [encoder]);
    const directory = f.service.current.directory;
    f.service.onGame({ pid: 100, running: false }); await settle(f.service);
    assert.equal(f.service.getStatus().activeEncoder, null);
    assert.equal(f.service.getStatus().selectedEncoder, encoder);
    assert.equal(f.service.getStatus().lastEncoder, encoder);
    const disk = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'));
    assert.equal(disk.resolvedSettings.encoder, encoder);
    assert.deepEqual(f.registrations, []);
  }
});

test('missing hardware explains NVIDIA, AMD and Intel support even when recording remains off', async t => {
  const f = await fixture(t);
  f.driver.initialize = async () => { throw Object.assign(new Error('unsupported'), { code: 'hardware-encoder-unavailable' }); };
  await f.service.attachDriver(f.driver);
  assert.equal(f.service.getStatus().available, false);
  assert.equal(f.service.getStatus().state, 'unavailable');
  assert.equal(f.service.getStatus().settings.enabled, false);
  assert.equal(f.service.getStatus().selectedEncoder, null);
  assert.deepEqual(f.service.getStatus().encoders, []);
  assert.match(f.service.message, /No supported hardware encoder.*NVIDIA NVENC, AMD AMF and Intel Quick Sync/);
  assert.deepEqual(f.calls, []);
});

test('unavailable Windows capture or game audio does not falsely blame the hardware encoder', async t => {
  for (const code of ['capture-unavailable', 'wgc-unavailable']) {
    const f = await fixture(t);
    f.driver.initialize = async () => { throw Object.assign(new Error('unsupported'), { code }); };
    await f.service.attachDriver(f.driver);
    assert.equal(f.service.getStatus().available, false);
    assert.equal(f.service.getStatus().state, 'unavailable');
    assert.match(f.service.message, /League window capture or game audio.*Windows PC/);
    assert.doesNotMatch(f.service.message, /folder import/i);
    assert.doesNotMatch(f.service.message, /hardware encoder|graphics driver/);
    assert.deepEqual(f.calls, []);
  }
});

test('changing to libobs clears the old provider opt-in once and preserves a later deliberate choice', async t => {
  const f = await fixture(t);
  await f.service.saveSettings({ enabled: true, preset: '1080p30' });
  await f.service.prepareProvider('libobs');
  assert.equal(f.service.settings.enabled, false); assert.equal(f.service.settings.preset, '1080p30');
  assert.equal(JSON.parse(await readFile(path.join(f.service.profile, 'recording-settings.json'))).enabled, false);
  await f.service.saveSettings({ enabled: true, preset: '1080p30' });
  await f.service.prepareProvider('libobs');
  assert.equal(f.service.settings.enabled, true);
});

test('loading window preflight retries without empty session directories', async t => {
  const f = await fixture(t);
  let ready = false;
  f.driver.prepareStart = async () => { if (!ready) throw Object.assign(new Error('not ready'), { code: 'source-window-not-ready' }); };
  await start(f);
  assert.deepEqual(await readdir(f.service.root), []);
  assert.equal(f.service.current, null); assert.equal(f.service.suppressedPid, null);
  ready = true; await f.service.tick(); await settle(f.service);
  assert.equal(f.service.state, 'recording'); assert.equal(f.calls.filter(value => value === 'start').length, 1);
});

test('a transient missing match context during preflight can recover for the same PID', async t => {
  const f = await fixture(t);
  let ready = false;
  f.driver.prepareStart = async () => { if (!ready) throw Object.assign(new Error('unknown'), { code: 'recording-context-unavailable' }); };
  await start(f);
  assert.deepEqual(await readdir(f.service.root), []);
  assert.equal(f.service.suppressedPid, null);
  ready = true; await f.service.tick(); await settle(f.service);
  assert.equal(f.service.state, 'recording');
});
test('native game launch starts once; confirmed match end validates and attaches exact game', async t => {
  const f = await fixture(t); await start(f);
  assert.equal(f.service.getStatus().recordingTest, false);
  assert.equal(Object.hasOwn(f.service.current, 'testCapture'), false);
  f.service.onGame({ pid: 100, running: true }); await settle(f.service);
  assert.equal(f.calls.filter(x => x === 'start').length, 1);
  assert.equal(f.service.state, 'recording');
  f.context.lastEndedGameId = 501; f.context.isGameInProgress = false;
  await f.service.tick(); await settle(f.service);
  assert.equal(f.service.state, 'saved'); assert.equal(f.registrations.length, 1);
  assert.equal(f.registrations[0].gameId, 501); assert.equal(f.registrations[0].complete, true);
  f.callback(); await settle(f.service); assert.equal(f.registrations.length, 1);
});

test('the recordings size limit is applied once after the match ends and the game closes, never during a game', async t => {
  const f = await fixture(t); await start(f);
  f.context.lastEndedGameId = 501; f.context.isGameInProgress = false;
  await f.service.tick(); await settle(f.service);
  assert.equal(f.service.state, 'saved');
  assert.deepEqual(f.prunes, [], 'League is still open, so nothing is deleted yet');
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  await f.service.tick(); await settle(f.service);
  assert.equal(f.prunes.length, 1);
  assert.equal(f.prunes[0].method, 'POST');
  await f.service.tick(); await settle(f.service);
  assert.equal(f.prunes.length, 1, 'one prune per finished match');
});

test('a failed prune never disturbs recording and waits for the next match end', async t => {
  const f = await fixture(t); await start(f);
  const request = f.service.backend.request;
  f.service.backend.request = async (route, body) => {
    if (route === '/api/recording/prune') { f.prunes.push(body); throw new Error('sidecar busy'); }
    return request(route, body);
  };
  f.context.lastEndedGameId = 501; f.context.isGameInProgress = false;
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  await f.service.tick(); await settle(f.service);
  await f.service.tick(); await settle(f.service);
  assert.equal(f.prunes.length, 1);
  assert.equal(f.service.state, 'saved');
});

test('test capture intent is durable and validated footage saves without match registration or a game clock', async t => {
  const f = await fixture(t, { recordingTest: true });
  f.context.gameTimeSeconds = null; f.context.observedAt = null;
  const original = f.driver.start;
  f.driver.start = async args => {
    const intent = JSON.parse(await readFile(path.join(args.outputDirectory, 'session.json'), 'utf8'));
    assert.equal(intent.testCapture, true); assert.equal(intent.state, 'starting'); assert.equal(intent.complete, false);
    return original(args);
  };
  await start(f);
  assert.equal(f.service.getStatus().recordingTest, true);
  const directory = f.service.current.directory;
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  assert.equal(f.service.state, 'saved'); assert.equal(f.service.pending.size, 0);
  assert.equal(f.service.message, 'Test recording saved. Open recordings folder to play it.');
  assert.deepEqual(f.registrations, []);
  const disk = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'));
  assert.equal(disk.testCapture, true); assert.equal(disk.complete, false); assert.equal(disk.gameClockAnchor, null);
  assert.equal(Object.hasOwn(disk, 'registration'), false);
  f.advance(181_000); await f.service.tick();
  assert.deepEqual(f.registrations, []);
});

test('marked pending test footage is terminal after ordinary-launch recovery and cannot register from a stale queue', async t => {
  const f = await fixture(t, { recordingTest: true }); await start(f);
  const directory = f.service.current.directory;
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  const file = path.join(directory, 'session.json');
  const legacy = { ...JSON.parse(await readFile(file, 'utf8')), state: 'awaiting-match', complete: true,
    registration: { sessionId: path.basename(directory), gameId: 501, complete: true },
    registrationStatus: 'pending', retryAttempts: 10, nextRetryAt: Date.now() + 60_000 };
  await writeFile(file, JSON.stringify(legacy));
  const next = new RecordingService({ root: f.service.root, profile: f.service.profile, backend: f.service.backend });
  t.after(async () => { await next.shutdown(); });
  await next.initialize();
  assert.equal(next.getStatus().recordingTest, false); assert.equal(next.state, 'saved'); assert.equal(next.pending.size, 0);
  let disk = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(disk.state, 'saved'); assert.equal(disk.complete, false);
  assert.equal(Object.hasOwn(disk, 'registration'), false); assert.equal(Object.hasOwn(disk, 'nextRetryAt'), false);
  const stale = { ...legacy, directory };
  next.pending.set(stale.sessionId, stale);
  await next.reconcile(stale); await next.tick();
  assert.equal(next.pending.size, 0); assert.deepEqual(f.registrations, []);
  disk = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(disk.complete, false); assert.equal(Object.hasOwn(disk, 'registration'), false);
});

test('test recordings retain validation failures and interrupted captures as partial without registration', async t => {
  const invalid = await fixture(t, { recordingTest: true });
  invalid.driver.validate = async () => { throw new Error('invalid media'); };
  await start(invalid);
  invalid.service.onGame({ pid: 100, running: false }); await settle(invalid.service);
  assert.equal(invalid.service.state, 'partial'); assert.equal(invalid.service.pending.size, 0);
  assert.deepEqual(invalid.registrations, []);
  const interrupted = await fixture(t, { recordingTest: true }); await start(interrupted);
  const directory = interrupted.service.current.directory;
  await interrupted.service.saveSettings({ enabled: false, preset: '720p30' }); await settle(interrupted.service);
  const disk = JSON.parse(await readFile(path.join(directory, 'session.json'), 'utf8'));
  assert.equal(disk.state, 'partial'); assert.equal(disk.reason, 'recording-disabled'); assert.equal(disk.complete, false);
  assert.equal(interrupted.service.pending.size, 0);
  assert.deepEqual(interrupted.registrations, []);
});
test('game process exit alone never claims full-match completion', async t => {
  const f = await fixture(t); await start(f);
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  assert.equal(f.registrations.length, 0);
  f.advance(181_000); await f.service.tick();
  assert.equal(f.registrations[0].complete, false); assert.equal(f.service.state, 'partial');
});

test('successful native EOF before the eventual match end cannot become a full recording', async t => {
  const f = await fixture(t); await start(f);
  f.callback(); await settle(f.service);
  assert.equal(f.registrations.length, 0);
  f.advance(60_000);
  f.context.lastEndedGameId = 501; f.context.lastEndedGameTimeSeconds = 120.5;
  f.context.lastEndedObservedAt = f.context.lastEndedConfirmedAt = '2026-09-12T12:01:00Z';
  await f.service.tick(); await settle(f.service);
  assert.equal(f.registrations[0].complete, false);
  assert.equal(f.service.state, 'partial');
});

test('missing or stale final game clock cannot prove full-match coverage', async t => {
  for (const observedAt of [null, '2026-09-12T11:59:40Z']) {
    const f = await fixture(t); await start(f);
    f.context.lastEndedGameId = 501; f.context.lastEndedObservedAt = observedAt;
    await f.service.tick(); await settle(f.service);
    assert.deepEqual(f.registrations, [], 'the length of the match can still arrive');
    f.advance(181_000); await f.service.tick();
    assert.equal(f.registrations[0].complete, false);
  }
});
test('reconnect preserves separate partial segments associated with the same match', async t => {
  const f = await fixture(t); await start(f);
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  f.service.onGame({ pid: 101, running: true }); await settle(f.service);
  f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  assert.equal(f.registrations.length, 2);
  assert.ok(f.registrations.every(row => row.gameId === 501 && !row.complete));
  assert.notEqual(f.registrations[0].filePath, f.registrations[1].filePath);
});
test('opting out during a match stops capture and retains footage as partial', async t => {
  const f = await fixture(t); await start(f);
  await f.service.saveSettings({ enabled: false, preset: '720p30' }); await settle(f.service);
  assert.equal(f.registrations[0].complete, false); assert.ok(f.calls.includes('stop'));
  await f.service.tick(); assert.equal(f.calls.filter(x => x === 'start').length, 1);
});
test('late startup cannot label the available tail as a full match', async t => {
  const f = await fixture(t); f.context.gameTimeSeconds = 120; await start(f);
  f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  assert.equal(f.registrations[0].complete, false);
});

test('a loading screen clock that stands still never anchors the video; the running clock does', async t => {
  const f = await fixture(t);
  let gameZero = null; // wall time of game clock zero; null while the loading screen shows
  f.context.gameClock = now => gameZero == null || now < gameZero ? 0.04 : 0.04 + (now - gameZero) / 1000;
  const startedAt = f.now();
  await start(f);
  for (let i = 0; i < 16; i++) { f.advance(5000); await f.service.tick(); await settle(f.service); }
  assert.equal(f.service.current.gameClockAnchor, null);
  // The game starts 2 s after a reading: the next one moved 3 s in 5, the one after moved with the wall clock.
  gameZero = f.now() + 2000;
  f.advance(5000); await f.service.tick(); await settle(f.service);
  assert.equal(f.service.current.gameClockAnchor, null);
  f.advance(5000); await f.service.tick(); await settle(f.service);
  assert.deepEqual(f.service.current.gameClockAnchor, { gameTimeSeconds: 8.04, observedAt: new Date(f.now()).toISOString() });
  const disk = JSON.parse(await readFile(path.join(f.service.current.directory, 'session.json'), 'utf8'));
  assert.deepEqual(disk.gameClockAnchor, f.service.current.gameClockAnchor);
  assert.equal(Object.hasOwn(disk, 'clockReading'), false);
  f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  // Video zero is the recording's start, 84 s of loading screen before game clock 0.04.
  assert.ok(Math.abs(f.registrations[0].gameTimeAtVideoStart - (0.04 - (gameZero - startedAt) / 1000)) < 1e-9);
  assert.ok(Math.abs(f.registrations[0].gameTimeAtVideoStart + 83.96) < 1e-9);
});
test('a game clock is running only when two readings moved together', () => {
  const at = (gameTimeSeconds, seconds) => ({ gameTimeSeconds, observedAt: new Date(Date.parse('2026-09-12T12:00:00Z') + seconds * 1000).toISOString() });
  assert.equal(gameClockIsRunning(null, at(5, 5)), false);
  assert.equal(gameClockIsRunning(at(0.04, 0), at(0.04, 5)), false);   // loading screen
  assert.equal(gameClockIsRunning(at(0.04, 0), at(3.04, 5)), false);   // started between the readings
  assert.equal(gameClockIsRunning(at(3.04, 5), at(8.04, 10)), true);
  assert.equal(gameClockIsRunning(at(600, 0), at(605.4, 5)), true);    // a reconnect, mid-game
  assert.equal(gameClockIsRunning(at(600, 0), at(600.5, 0.5)), false); // too close to tell
  assert.equal(gameClockIsRunning(at(600, 0), at(660, 60)), false);    // too far apart to trust
  assert.equal(gameClockIsRunning(at(600, 0), { gameTimeSeconds: 605, observedAt: null }), false);
});

test('out-of-range provider timing is retained as partial with a valid registration body', async t => {
  const f = await fixture(t);
  const validate = f.driver.validate;
  f.driver.validate = async value => ({ ...await validate(value), startedAt: '2026-09-12T11:40:00Z' });
  await start(f);
  f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  assert.equal(f.registrations.length, 1);
  assert.equal(f.registrations[0].complete, false);
  assert.equal(f.registrations[0].gameTimeAtVideoStart, null);
  assert.equal(f.service.state, 'partial');
});
test('a native stop timeout blocks new capture even after a new game launch', async t => {
  const f = await fixture(t, { deadlines: { start: 50, stop: 5, callback: 5, validate: 50 } }); await start(f);
  f.driver.stop = () => new Promise(() => {});
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  f.service.onGame({ pid: 101, running: true }); await settle(f.service);
  assert.equal(f.service.blocked, true); assert.equal(f.service.state, 'partial');
  assert.equal(f.calls.filter(x => x === 'start').length, 1);
});
test('registration retries reuse the exact durable body after a lost response', async t => {
  const f = await fixture(t); await start(f); const original = f.service.backend.request;
  let lost = true;
  f.service.backend.request = async (route, options) => {
    const result = await original(route, options);
    if (route.endsWith('/register') && lost) { lost = false; throw new Error('lost reply'); }
    return result;
  };
  f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  f.context.lastEndedGameId = null; f.advance(2000); await f.service.tick();
  assert.equal(f.registrations.length, 2); assert.deepEqual(f.registrations[0], f.registrations[1]);
  assert.equal(f.service.state, 'saved');
  const metadata = JSON.parse(await readFile(path.join(f.registrations[0].filePath, '../session.json'), 'utf8'));
  assert.equal(metadata.complete, true); assert.equal(metadata.reason, null);
  assert.equal(metadata.registration.gameTimeAtVideoStart, 0.5);
});
test('recovery preserves interrupted output and never silently registers it complete', async t => {
  const f = await fixture(t); await start(f);
  clearInterval(f.service.timer); f.service.timer = null;
  const next = new RecordingService({ root: f.service.root, profile: f.service.profile, backend: f.service.backend });
  await next.initialize();
  assert.equal(next.state, 'partial'); assert.equal(f.registrations.length, 0);
  const dirs = await readdir(f.service.root);
  const metadata = JSON.parse(await readFile(path.join(f.service.root, dirs[0], 'session.json'), 'utf8'));
  assert.equal(metadata.complete, false); assert.equal(metadata.reason, 'host-interrupted');
});
test('isolated previews cannot enable or initialize the native Recorder', async t => {
  const f = await fixture(t, { isolated: true });
  await assert.rejects(f.service.saveSettings({ enabled: true, preset: '720p30' }));
  let initialized = false;
  await f.service.attachDriver({ initialize() { initialized = true; }, dispose() {} });
  assert.equal(initialized, false);
});

test('exit, opt-out and shutdown during disk preparation cannot enter native capture', async t => {
  for (const action of ['exit', 'disable', 'shutdown']) {
    let ready, release;
    const entered = new Promise(resolve => { ready = resolve; });
    const space = new Promise(resolve => { release = resolve; });
    const f = await fixture(t, { space: () => { ready(); return space; } });
    await f.service.saveSettings({ enabled: true, preset: '720p30' });
    await f.service.attachDriver(f.driver);
    f.service.onGame({ pid: 100, running: true });
    await entered;
    let operation;
    if (action === 'exit') f.service.onGame({ pid: 100, running: false });
    else if (action === 'disable') operation = f.service.saveSettings({ enabled: false, preset: '720p30' });
    else operation = f.service.shutdown();
    release(10 * 1024 ** 3);
    await operation; await settle(f.service);
    assert.equal(f.calls.includes('start'), false, action);
    assert.equal(f.service.current, null, action);
  }
});

test('opt-out cancels an in-flight native setup and prevents its late continuation', async t => {
  const f = await fixture(t);
  let entered, rejected = false;
  const began = new Promise(resolve => { entered = resolve; });
  f.driver.start = ({ signal }) => new Promise((resolve, reject) => {
    entered();
    signal.addEventListener('abort', () => { rejected = true; reject(Object.assign(new Error('cancelled'), { code: 'recording-aborted' })); }, { once: true });
  });
  await f.service.saveSettings({ enabled: true, preset: '720p30' });
  await f.service.attachDriver(f.driver);
  f.service.onGame({ pid: 100, running: true }); await began;
  await f.service.saveSettings({ enabled: false, preset: '720p30' }); await settle(f.service);
  assert.equal(rejected, true); assert.equal(f.service.current, null);
  assert.equal(f.service.settings.enabled, false); assert.ok(f.calls.includes('stop'));
});

test('a native callback before start resolves finalizes once without announcing a live recording', async t => {
  const states = [];
  const f = await fixture(t, { onChange: value => states.push(value.state) });
  const original = f.driver.start;
  f.driver.start = async args => { const configured = await original(args); f.callback(); return configured; };
  await start(f);
  assert.equal(states.includes('recording'), false);
  assert.equal(f.service.current, null);
  f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  // It ended before the game clock was seen running, so nothing places it on the game clock: kept as partial.
  assert.equal(f.registrations.length, 1); assert.equal(f.registrations[0].complete, false);
  assert.equal(f.registrations[0].gameTimeAtVideoStart, null); assert.equal(f.service.state, 'partial');
});

test('late start completion after deadline is stopped again and cannot resurrect a timed-out session', async t => {
  const f = await fixture(t, { deadlines: { start: 5, stop: 50, callback: 5, validate: 50 } });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const original = f.driver.start;
  f.driver.start = async args => { await original(args); return pending; };
  f.driver.stop = async () => { f.calls.push('stop'); };
  await start(f);
  assert.equal(f.service.blocked, true); assert.equal(f.service.current, null);
  const before = f.calls.filter(value => value === 'stop').length;
  release({ encoder: 'fake' });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.calls.filter(value => value === 'stop').length > before);
  f.callback(); await settle(f.service);
  assert.equal(f.service.current, null); assert.equal(f.registrations.length, 0);
});

test('late callbacks after an unconfirmed stop preserve partial status and never attach', async t => {
  const f = await fixture(t, { deadlines: { start: 50, stop: 5, callback: 5, validate: 50 } });
  await start(f);
  f.driver.stop = async () => {};
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  f.context.lastEndedGameId = 501; f.callback(); await settle(f.service);
  assert.equal(f.service.state, 'partial'); assert.equal(f.service.blocked, true);
  assert.equal(f.registrations.length, 0);
});

test('failed recording journal writes cannot prevent native stop or disposal', async t => {
  const f = await fixture(t); await start(f);
  let disposed = 0;
  f.driver.dispose = async () => { disposed++; };
  f.service.persist = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  assert.ok(f.calls.includes('stop'));
  assert.equal(f.service.current, null); assert.equal(f.service.blocked, true);
  assert.equal(f.registrations.length, 0);
  await f.service.shutdown(); await f.service.shutdown();
  assert.equal(disposed, 1);
});

test('an unwritable preference file still stops the active recording when the user opts out', async t => {
  const f = await fixture(t); await start(f);
  await rename(f.service.profile, f.service.profile + '-unavailable');
  await assert.rejects(f.service.saveSettings({ enabled: false, preset: '720p30' }), { code: 'ENOENT' });
  await settle(f.service);
  assert.ok(f.calls.includes('stop')); assert.equal(f.service.current, null);
  assert.equal(f.service.settings.enabled, false); assert.equal(f.service.requestedEnabled, false);
});

test('media validation deadlines abort owned work and keep output explicitly unverified', async t => {
  const f = await fixture(t, { deadlines: { start: 50, stop: 50, callback: 50, validate: 5 } });
  await start(f);
  let cancelled = false;
  f.driver.validate = (_result, signal) => new Promise(() => {
    signal.addEventListener('abort', () => { cancelled = true; }, { once: true });
  });
  f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  assert.equal(cancelled, true); assert.equal(f.service.state, 'partial'); assert.equal(f.registrations.length, 0);
});

test('saved pending registrations resume after restart without developer access and preserve their durable meaning', async t => {
  const f = await fixture(t); await start(f);
  const original = f.service.backend.request;
  f.service.backend.request = async (route, options) => {
    if (route.endsWith('/register')) throw new Error('offline');
    return original(route, options);
  };
  f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  const pending = [...f.service.pending.values()][0];
  const originalBody = { ...pending.registration };
  clearInterval(f.service.timer); f.service.timer = null; f.service.pending.clear();
  f.context.lastEndedGameId = 999; f.service.backend.request = original;
  const next = new RecordingService({ root: f.service.root, profile: f.service.profile, backend: f.service.backend });
  t.after(async () => { await next.shutdown(); });
  await next.initialize();
  assert.ok(next.timer); assert.equal(next.driver, null);
  await next.tick();
  assert.deepEqual(f.registrations[0], originalBody);
  assert.equal(next.state, 'saved'); assert.equal(next.pending.size, 0);
  const disk = JSON.parse(await readFile(path.join(pending.directory, 'session.json'), 'utf8'));
  assert.equal(disk.complete, true); assert.equal(disk.gameTimeAtVideoStart, 0.5);
  await next.shutdown();
});

test('source window readiness retries end 30 seconds after the first launch observation', async t => {
  const f = await fixture(t);
  f.driver.start = async () => { f.calls.push('start'); throw Object.assign(new Error('window pending'), { code: 'source-window-not-ready' }); };
  await start(f, { secondReading: false }); assert.equal(f.calls.filter(value => value === 'start').length, 1);
  f.advance(10_000); f.service.onGame({ pid: 100, running: true }); await settle(f.service);
  assert.equal(f.calls.filter(value => value === 'start').length, 2);
  f.advance(21_000); f.service.onGame({ pid: 100, running: true }); await settle(f.service);
  assert.equal(f.calls.filter(value => value === 'start').length, 2);
  assert.equal(f.service.suppressedPid, 100);
});

test('normal process exit does not abort the active capture signal before the provider stop callback', async t => {
  const f = await fixture(t); let signal;
  const original = f.driver.start;
  f.driver.start = args => { signal = args.signal; return original(args); };
  await start(f);
  f.driver.stop = async () => { assert.equal(signal.aborted, false); f.callback(); };
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  assert.equal(signal.aborted, false);
});

test('terminal recorder metrics and callback latency are durable without per-frame journal work', async t => {
  const f = await fixture(t); const original = f.driver.start;
  f.driver.start = args => original({ ...args, onStopped: result => args.onStopped({ ...result,
    stats: { outputSkippedFrames: 2, renderSkippedFrames: 3, outputTotalFrames: 1800 }, requestToCallbackMs: 123 }) });
  await start(f); f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  const disk = JSON.parse(await readFile(path.join(f.registrations[0].filePath, '../session.json'), 'utf8'));
  assert.deepEqual(disk.finalStats, { outputSkippedFrames: 2, renderSkippedFrames: 3, outputTotalFrames: 1800 });
  assert.equal(disk.requestToCallbackMs, 123);
});

test('per-minute repeated and lagged frame counts are saved with the recording', async t => {
  const f = await fixture(t); const original = f.driver.start;
  const perMinute = { frames: [3600, 3600], repeated: [41, 2], lagged: [3, 0] };
  f.driver.start = args => original({ ...args, onStopped: result => args.onStopped({ ...result,
    stats: { frames: 7200, laggedFrames: 3, repeatedFrames: 43, perMinute } }) });
  await start(f); f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  const disk = JSON.parse(await readFile(path.join(f.registrations[0].filePath, '../session.json'), 'utf8'));
  assert.deepEqual(disk.finalStats, { frames: 7200, laggedFrames: 3, repeatedFrames: 43, perMinute });
});

test('an intent timestamp never substitutes for the missing provider video-start timestamp', async t => {
  const f = await fixture(t); const original = f.driver.validate;
  f.driver.validate = async value => ({ ...await original(value), startedAtVerified: false });
  await start(f); f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  assert.equal(f.registrations[0].complete, false);
  assert.equal(f.registrations[0].gameTimeAtVideoStart, null);
  assert.equal(f.service.state, 'partial');
});

test('closing after the native recording has stopped does not downgrade validation already in progress', async t => {
  const f = await fixture(t);
  let entered, release;
  const validating = new Promise(resolve => { entered = resolve; });
  const pause = new Promise(resolve => { release = resolve; });
  const original = f.driver.validate;
  f.driver.validate = async value => { entered(); await pause; return original(value); };
  await start(f); f.context.lastEndedGameId = 501;
  const finishing = f.service.tick(); await validating;
  const stopping = f.service.shutdown(); release();
  await finishing; await stopping;
  assert.equal(f.registrations[0].complete, true);
});

test('a settings change cannot advertise readiness when native reuse is blocked', async t => {
  const f = await fixture(t); await start(f);
  f.service.blocked = true;
  f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  await f.service.saveSettings({ enabled: true, preset: '1080p30' });
  assert.equal(f.service.state, 'partial'); assert.match(f.service.message, /restart Revu/);
});

test('unidentified recordings leave the finalizing state after the reconciliation deadline', async t => {
  const f = await fixture(t); f.context.gameId = null;
  await start(f); f.service.onGame({ pid: 100, running: false }); await settle(f.service);
  assert.equal(f.service.state, 'finalizing');
  f.advance(181_000); await f.service.tick();
  assert.equal(f.service.state, 'partial'); assert.equal(f.service.pending.size, 0);
  assert.match(f.service.message, /could not be identified/);
});

const GiB = 1024 ** 3;
/** Comes in like an answer from disk or from a pipe: it is there at once, but waits until the event loop reads it. */
const answer = () => new Promise(resolve => {
  const { port1, port2 } = new MessageChannel();
  port2.once('message', () => { port2.close(); resolve(); });
  port1.postMessage(null);
});
/** Blocks this whole process inside such an answer, as a slow log write does, while the next one is on its way. When the
 * process runs again, Node runs the overdue timers before it reads the answer that waits. */
async function heldUp(milliseconds) {
  await answer();
  const onItsWay = answer();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  await onItsWay;
}
/** A running recording. `check(ask)` lets `ask` answer its next free-space check and returns the saved session once the
 * service has acted on that. */
async function recording(t, limit) {
  let next = null;
  const f = await fixture(t, { deadlines: { space: limit }, space: async () => {
    const ask = next; next = null;
    return ask ? ask() : 10 * GiB;
  } });
  await start(f);
  const file = path.join(f.service.current.directory, 'session.json');
  const check = async ask => {
    await new Promise(resolve => { next = () => { resolve(); return ask(); }; void f.service.tick(); });
    await settle(f.service);
    return JSON.parse(await readFile(file, 'utf8'));
  };
  return { ...f, check };
}
const never = () => new Promise(() => {});

test('Revu being held up while the free-space answer is on its way does not end a healthy recording', async t => {
  // Each limit runs out during the hold-up. The second answer asks the disk once more after it, as the app does while a
  // speed-up copy exists, so reading what already waits is not enough.
  for (const [limit, holdUp, asksAgain] of [[100, 150, false], [550, 600, true]]) {
    const f = await recording(t, limit);
    const session = await f.check(async () => { await heldUp(holdUp); if (asksAgain) await answer(); return 10 * GiB; });
    assert.equal(session.state, 'recording'); assert.equal(session.reason, null);
    assert.equal(f.service.state, 'recording'); assert.deepEqual(f.calls, ['start']);
  }
});

test('a disk that never answers the free-space check still stops the recording, also after a hold-up', async t => {
  for (const ask of [never, async () => { await heldUp(150); return never(); }]) {
    const f = await recording(t, 100), session = await f.check(ask);
    assert.equal(session.reason, 'storage-unavailable'); assert.deepEqual(f.calls, ['start', 'stop']);
    assert.equal(f.service.blocked, false); assert.equal(f.service.settings.enabled, true, 'later matches are still recorded');
  }
});

test('too little free space still stops the recording, also after a hold-up', async t => {
  for (const ask of [async () => 2 * GiB - 1, async () => { await heldUp(150); return 2 * GiB - 1; }]) {
    const f = await recording(t, 100), session = await f.check(ask);
    assert.equal(session.reason, 'low-disk'); assert.deepEqual(f.calls, ['start', 'stop']);
  }
});

test('Revu being held up during the free-space check before a recording does not cost the match its recording', async t => {
  let checks = 0;
  const f = await fixture(t, { deadlines: { space: 550 }, space: async () => {
    if (!checks++) { await heldUp(600); await answer(); }
    return 10 * GiB;
  } });
  await start(f);
  assert.ok(checks > 0); assert.equal(f.service.state, 'recording'); assert.deepEqual(f.calls, ['start']);
});

test('a stop that finished while Revu was held up is a clean stop and recording stays available', async t => {
  const f = await fixture(t, { deadlines: { stop: 100 } }); await start(f);
  f.driver.stop = async () => { await heldUp(150); f.callback(); };
  f.context.lastEndedGameId = 501; await f.service.tick(); await settle(f.service);
  assert.equal(f.service.blocked, false); assert.equal(f.service.state, 'saved');
  assert.equal(f.registrations[0].complete, true);
});
