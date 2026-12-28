import test from 'node:test';
import assert from 'node:assert/strict';
import { createClipPlayer } from '../ui/clip-player.mjs';

// One stretch of a recording at a time: it starts where the clip starts, pauses once where it ends,
// and lets the player look further.
function setup({ addresses = path => `revu-media://${path}` } = {}) {
  const listeners = {}, log = [], problems = [];
  let plays = 0;
  const video = { readyState: 0, playbackRate: 1, defaultPlaybackRate: 1,
    addEventListener: (type, fn) => { listeners[type] = fn; } };
  const transport = { currentTime: 0, options: null,
    load(url, options) { log.push(['load', url, options.startSeconds, options.gameTimeAtVideoStart, options.autoplay]); this.options = options; video.readyState = 0; },
    unload: () => { log.push(['unload']); }, play: () => { log.push(['play']); }, pause: () => { log.push(['pause']); },
    seekTo(time) { log.push(['seek', time]); this.currentTime = time; } };
  const player = createClipPlayer({ video, transport, resolve: addresses, onPlay: () => { plays += 1; }, onProblem: () => problems.push(1) });
  const at = (...times) => { for (const time of times) { transport.currentTime = time; listeners.timeupdate(); } };
  return { video, transport, player, listeners, log, problems, at, get plays() { return plays; }, since: from => log.slice(from) };
}

test('a clip loads at its start and pauses once at its end', () => {
  const f = setup();
  assert.equal(f.player.open({ path: 'a.mp4', start: 85, end: 110 }), true);
  assert.deepEqual(f.log, [['load', 'revu-media://a.mp4', 85, 0, true]]);
  f.at(0, 85.1, 100, 109.9);
  assert.equal(f.log.length, 1);
  f.at(110.1);
  assert.deepEqual(f.since(1), [['pause']]);
  f.at(110.2, 111, 140);
  assert.equal(f.log.length, 2, 'playing on after the clip is up to the player');
});

test('stepping back before the clip keeps its end, and jumping past it does not stop the video', () => {
  const back = setup();
  back.player.open({ path: 'a.mp4', start: 85, end: 110 });
  back.at(86, 100, 60, 84, 109, 110.3);
  assert.deepEqual(back.since(1), [['pause']]);

  const past = setup();
  past.player.open({ path: 'a.mp4', start: 85, end: 110 });
  past.at(86, 100, 140, 141);
  assert.equal(past.log.length, 1);
});

test('the next clip of the same recording only seeks, and another recording loads', () => {
  const f = setup();
  f.player.open({ path: 'a.mp4', start: 85, end: 110 }, false);
  assert.equal(f.log[0][4], false, 'the first clip waits for the player');
  f.player.open({ path: 'a.mp4', start: 185, end: 210 });
  assert.equal(f.log[1][0], 'load', 'a recording that has not loaded yet cannot seek');
  f.video.readyState = 1;
  f.player.open({ path: 'a.mp4', start: 285, end: 310 });
  f.player.open({ path: 'a.mp4', start: 385, end: 410 }, false);
  assert.deepEqual(f.since(2), [['seek', 285], ['play'], ['seek', 385], ['pause']]);
  f.player.open({ path: 'b.mp4', start: 5, end: 30 });
  assert.equal(f.log.at(-1)[1], 'revu-media://b.mp4');
});

test('a recording that starts late in the game is entered at its first frame', () => {
  const f = setup();
  f.player.open({ path: 'a.mp4', start: 595, end: 620, origin: 600 });
  assert.deepEqual(f.log[0].slice(2, 4), [600, 600]);
  f.at(600, 619, 620);
  assert.deepEqual(f.since(1), [['pause']]);
});

test('a recording that is missing or broken is reported, and can be tried again', () => {
  const missing = setup({ addresses: () => null });
  assert.equal(missing.player.open({ path: 'a.mp4', start: 85, end: 110 }), false);
  assert.equal(missing.player.open({ path: null, start: 85, end: 110 }), false);
  assert.deepEqual(missing.log, [['unload'], ['unload']]);

  const broken = setup();
  broken.player.open({ path: 'a.mp4', start: 85, end: 110 });
  broken.transport.options.onError();
  assert.equal(broken.problems.length, 1);
  broken.video.readyState = 1;
  broken.player.open({ path: 'a.mp4', start: 85, end: 110 });
  assert.equal(broken.log.at(-1)[0], 'load');
});

test('playing by any control is reported, and the chosen speed carries over to the next recording', () => {
  const f = setup();
  f.listeners.play();
  assert.equal(f.plays, 1);
  f.video.playbackRate = 0.5;
  f.listeners.ratechange();
  assert.equal(f.video.defaultPlaybackRate, 0.5);
});
