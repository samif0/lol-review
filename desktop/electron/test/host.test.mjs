import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { byteRange, MediaRegistry } from '../media.mjs';
import { commandRequest, validateSender, snapshotMedia } from '../routing.mjs';
import { SseDecoder, validateHandshake } from '../sidecar.mjs';

test('single byte ranges, suffixes, bounded end, and large offsets', () => {
  assert.deepEqual(byteRange('bytes=7-99', 10), { start: 7, end: 9, partial: true });
  assert.deepEqual(byteRange('bytes=-3', 10), { start: 7, end: 9, partial: true });
  assert.deepEqual(byteRange('bytes=4294967296-', 5000000000), { start: 4294967296, end: 4999999999, partial: true });
  for (const range of ['bytes=10-', 'bytes=3-2', 'bytes=-0', 'bytes=0-1,3-4', 'bytes=-', 'cats=0-1']) assert.equal(byteRange(range, 10), null);
});
test('media authorizes records, serves ranges/HEAD, and revokes old grants', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'Revu.Media.'));
  const file = path.join(root, 'VOD ü space.mp4');
  const registry = new MediaRegistry();
  try {
    await writeFile(file, '0123456789');
    const [[, url]] = await registry.replace([file]);
    const response = await registry.respond(new Request(url, { headers: { Range: 'bytes=4-6' } }));
    assert.equal(response.status, 206); assert.equal(await response.text(), '456');
    assert.equal(response.headers.get('Content-Range'), 'bytes 4-6/10');
    const [[, refreshedUrl]] = await registry.replace([file]);
    assert.equal(refreshedUrl, url); // Bookmark refresh must not invalidate video.src.
    assert.equal((await registry.respond(new Request(url, { headers: { Range: 'bytes=8-' } }))).status, 206);
    const head = await registry.respond(new Request(url, { method: 'HEAD' }));
    assert.equal(head.headers.get('Content-Length'), '10'); assert.equal(await head.text(), '');
    assert.equal((await registry.respond(new Request(url, { headers: { Range: 'bytes=10-' } }))).status, 416);
    assert.equal((await registry.respond(new Request('revu-media://file/' + encodeURIComponent(file)))).status, 403);
    registry.clear(); assert.equal((await registry.respond(new Request(url))).status, 403);
    const [[, nextUrl]] = await registry.replace([file]);
    await rm(file); assert.equal((await registry.respond(new Request(nextUrl))).status, 404);
  } finally { registry.clear(); await rm(root, { recursive: true, force: true }); }
});
test('only trusted main-frame IPC, command allowlist, and query encoding', () => {
  const mainFrame = { url: 'revu-app://ui/index.html' }; const contents = { mainFrame };
  validateSender({ sender: contents, senderFrame: mainFrame }, contents);
  assert.throws(() => validateSender({ sender: contents, senderFrame: { url: mainFrame.url } }, contents));
  mainFrame.url = 'https://example.com'; assert.throws(() => validateSender({ sender: contents, senderFrame: mainFrame }, contents));
  const request = commandRequest('get_pregame', { enemy: 'A&B', myChampion: 'Ü', role: 'mid' });
  assert.match(request.route, /enemy=A%26B/);
  assert.throws(() => commandRequest('fetch', { url: 'http://localhost' }));
  assert.throws(() => commandRequest('get_vod', { gameId: '1' }));
  assert.throws(() => commandRequest('scan_vods'));
  const recovery = commandRequest('recover_missing_games');
  assert.equal(recovery.route, '/api/settings/recover-games');
  assert.equal(recovery.method, 'POST');
  assert.deepEqual(recovery.body, {});
  assert.throws(() => commandRequest('recover_missing_games', { games: [{ gameId: 1 }] }));
  assert.throws(() => commandRequest('save_config', { payload: { notes: 'x'.repeat(65536) } }));
  assert.equal(snapshotMedia('get_config', { filePath: 'secret' }), null);
  assert.deepEqual(snapshotMedia('get_patterns', { groups: [{ moments: [{ vodPath: 'vod', clipPath: 'clip' }] }] }), ['vod', 'clip']);
  // Narrated renders are granted only as get_vod snapshot fields of bookmarks and saved-clip evidence.
  assert.deepEqual(snapshotMedia('get_vod', { filePath: 'game.mp4',
    bookmarks: [{ id: 3, clipPath: 'clips/a.mp4', narration: { bookmarkId: 3, narratedClipPath: 'clips/narrated/a_narrated.mp4' } },
      { id: 4, clipPath: null, narration: { narratedClipPath: '' } }],
    savedClips: [{ shareBookmarkId: 5, clipPath: 'clips/b.mp4', narration: { narratedClipPath: 'clips/narrated/b_narrated.mp4' } }] }),
  ['game.mp4', 'clips/a.mp4', 'clips/narrated/a_narrated.mp4', 'clips/b.mp4', 'clips/narrated/b_narrated.mp4']);
  assert.deepEqual(snapshotMedia('get_vod', { narration: { voicePath: 'narration/voice.webm', narratedClipPath: 7 } }), []);
  assert.equal(snapshotMedia('mix_clip_narration', { narration: { narratedClipPath: 'x.mp4' } }), null);
  // The session's clips play from each game's own recording; a game without one grants nothing.
  assert.deepEqual(snapshotMedia('get_session_clips', { games: [{ gameId: 2, vodPath: 'two.mp4' }, { gameId: 1, vodPath: null }],
    clips: [{ id: 'a', gameId: 2, objective: 'C:\\not-a-path.mp4' }] }), ['two.mp4']);
  // Home only counts the clips. Its reads can overlap, so they grant nothing.
  assert.equal(snapshotMedia('check_session_clips', { games: [{ gameId: 2, vodPath: 'two.mp4' }], clips: [] }), null);
  // A failed read leaves the clips on screen, so it takes no recording away either.
  assert.equal(snapshotMedia('get_session_clips', { games: [], clips: [], errorText: "Couldn't load your AI clips." }), null);
  assert.deepEqual(snapshotMedia('get_session_clips', { games: [], clips: [], errorText: '' }), []);
});
test('the media grant cap counts distinct files, so late saved moments keep their video', () => {
  // 600 moments of one game's VOD plus a saved card at the end: occurrences exceed 512, files do not.
  const repeated = Array.from({ length: 600 }, (_, index) => ({ vodPath: 'C:\\vods\\game.mp4', clipPath: `C:\\clips\\${index % 3}.mp4` }));
  const saved = { moments: [{ vodPath: 'C:\\vods\\saved.mp4', clipPath: 'C:\\clips\\saved.mp4' }] };
  const paths = snapshotMedia('get_patterns', { cards: [{ moments: repeated }, saved] });
  assert.deepEqual(paths, ['C:\\vods\\game.mp4', 'C:\\clips\\0.mp4', 'C:\\clips\\1.mp4', 'C:\\clips\\2.mp4',
    'C:\\vods\\saved.mp4', 'C:\\clips\\saved.mp4']);
  const distinct = Array.from({ length: 700 }, (_, index) => ({ vodPath: `C:\\vods\\${index}.mp4` }));
  const capped = snapshotMedia('get_patterns', { moments: distinct });
  assert.equal(capped.length, 512);
  assert.equal(new Set(capped).size, 512);
});
test('stale and foreign handshakes never become an authenticated backend', () => {
  const identity = { launchId: 'test', processId: 12, dataDirectory: path.resolve('scratch') };
  const value = { ...identity, apiVersion: 1, port: 5000, token: 'A'.repeat(64) };
  validateHandshake(value, identity);
  for (const change of [{ launchId: 'foreign' }, { processId: 13 }, { apiVersion: 2 }, { dataDirectory: '/other' }, { token: 'not-a-token' }])
    assert.throws(() => validateHandshake({ ...value, ...change }, identity));
});
test('SSE handles split UTF-8, multiline records, comments, and bounded input', () => {
  const events = []; const decoder = new SseDecoder(event => events.push(event));
  const bytes = Buffer.from(': heartbeat\r\n\r\nevent: liveState\r\ndata: {"name":\r\ndata: "ü"}\r\n\r\n');
  for (const byte of bytes) decoder.push(Uint8Array.of(byte));
  assert.deepEqual(events, [{ type: 'liveState', payload: { name: 'ü' } }]);
  assert.throws(() => decoder.push(Buffer.alloc(262145, 32)), /limit/);
});
