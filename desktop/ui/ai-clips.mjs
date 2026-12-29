// AI clips on the VOD page: finds the moments of this recording that match the learning objectives and
// shows them one at a time. The player watches one first; then they can write the lesson in their own
// words, and keep or drop it; a clip is saved only on Keep. The search runs in the sidecar, by itself after a recording
// is saved or from Find clips, and aiClipsProgress events (forwarded by shell-outer as
// `revu:ai-clips-progress`) say when to read its status again. Hidden unless the server allows the account.

const ACTIVE = new Set(['queued', 'running']);
const DRAFTS = 'revu-ai-clip-lessons'; // rebrand: keep (storage key)
const PROBLEMS = {
  needs_login: 'Sign in again in Settings to find clips.',
  not_allowed: 'AI clips are not turned on for this account.',
  unavailable: 'AI clips are switched off right now.',
  busy: 'The AI is busy right now. Try again in a few minutes.',
  no_recording: 'This game has no recording on this computer.',
  no_objective: 'No active learning objective applies to this game. Add one first.',
  video: 'The recording could not be read.',
  interrupted: 'The search was interrupted.',
  save_failed: 'The clip could not be saved. Try again.',
};
const RESULTS = {
  none: 'No clear moments for your objectives in this game.',
  not_visible: 'A recording can\'t show these objectives, so there is nothing to clip.',
  too_short: 'This game ended too early to find clips.',
};

// The loader: a word for the mood, and a 3x3 grid (a tiny minimap) whose dots light up in turn.
const WORDS = ['Scouting', 'Warding', 'Roaming', 'Face-checking', 'Pondering', 'Kiting', 'Last-hitting', 'Rewinding',
  'Shot-calling', 'Tracking the jungler', 'Checking the minimap', 'Holding the wave', 'Theorycrafting', 'Side-eyeing that trade',
  'Counting cooldowns', 'Pathing', 'Contesting', 'Zoning', 'Peeling', 'Squinting at the fog of war'];
const PATTERNS = [
  [[0], [1], [2], [5], [8], [7], [6], [3]],
  [[0], [1, 3], [2, 4, 6], [5, 7], [8]],
  [[4], [1, 3, 5, 7], [0, 2, 6, 8], [1, 3, 5, 7]],
  [[0, 3, 6], [1, 4, 7], [2, 5, 8], [1, 4, 7]],
];
const TICK_MS = 180, TICKS_PER_WORD = 24;

/** What the search is doing now, in game-clock times. */
export function aiClipStep({ step, stepFromS: from, stepToS: to, objective }) {
  const goal = objective ? ` for “${objective}”` : '';
  const span = `${aiClipClock(from)} to ${aiClipClock(to)}`;
  return step === 'plan' ? `Working out what to look for${goal}`
    : step === 'watch' ? `Watching ${span}${goal}`
      : step === 'pick' ? `Picking out moments from ${span}${goal}`
        : step === 'look' ? `Taking a closer look at ${aiClipClock(from)}${goal}`
          : 'Getting the recording ready';
}

/** The daily limit starts over at midnight UTC, whatever hour that is on this computer. */
export const limitHour = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
  .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
// A search that stopped at the limit says so on later days as well, so the words hold on any day.
export const aiClipProblem = code => (code === 'quota' ? `The daily AI clip limit stopped this search. It resets every day at ${limitHour()}.`
  : PROBLEMS[code] || 'Something went wrong. Try again.');
export const aiClipClock = seconds => {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// A clip can wait for days, so a lesson typed for it outlives a restart. Only the newest are kept.
const KEPT_DRAFTS = 50;

/** Lessons written but not saved yet, by clip id. The recording page and the AI clips page share them. */
export function lessonDrafts(storage = globalThis.localStorage) {
  const read = () => { try { return JSON.parse(storage?.getItem(DRAFTS) || '{}') || {}; } catch { return {}; } };
  return {
    get: id => read()[id] || '',
    set(id, text) {
      if (!id) return;
      const all = read();
      delete all[id];
      if (text) all[id] = text;
      try { storage?.setItem(DRAFTS, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-KEPT_DRAFTS)))); } catch { /* the field still holds it */ }
    },
  };
}

/**
 * @param host the section; every part is found by its [data-ai] hook
 * @param play (startS, endS) => void: play that stretch of the recording
 * @param onKept async (bookmarkId) => void: the page re-reads its saved clips
 * @param canRecord () => boolean, record (bookmarkId, button) => void: narrate the kept clip
 */
export function createAiClips({ host, invoke, play, onKept, canRecord = () => false, record = () => {},
  target = globalThis.window, storage = globalThis.localStorage, timers = globalThis, pollMs = 5000,
  still = !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches, random = Math.random }) {
  const el = name => host.querySelector(`[data-ai="${name}"]`);
  const show = (name, on) => { el(name).hidden = !on; };
  let gameId = 0, status = null, busy = false, problem = '', dropped = null, shownId = '', pinned = '', watched = new Set(), timer = null, reads = 0;
  let motion = null, tick = 0, pattern = 0, words = [];
  const drafts = lessonDrafts(storage);

  const waiting = () => (status?.clips || []).filter(clip => clip.state === 'new');
  // The clip on screen stays put while another objective's search adds earlier ones.
  const current = () => waiting().find(clip => clip.id === pinned) || waiting()[0] || null;
  const searching = () => ACTIVE.has(status?.state);

  // Every word once, in a new order, before any comes back.
  function nextWord() {
    if (!words.length) words = WORDS.map(word => [random(), word]).sort((a, b) => a[0] - b[0]).map(([, word]) => word);
    if (words.length > 1 && `${words.at(-1)}…` === el('word').textContent) words.unshift(words.pop());
    el('word').textContent = `${words.pop()}…`;
  }
  function move() {
    if (tick % TICKS_PER_WORD === 0) { nextWord(); pattern = Math.floor(random() * PATTERNS.length); }
    // With reduced motion the words still change; the dots keep still.
    if (!still || tick === 0) {
      const lit = PATTERNS[pattern][tick % PATTERNS[pattern].length];
      [...el('dots').children].forEach((dot, i) => dot.classList.toggle('is-lit', still ? i === 4 : lit.includes(i)));
    }
    tick++;
  }
  function animate(on) {
    show('loader', on);
    if (on && !motion) { tick = 0; move(); motion = timers.setInterval(move, TICK_MS); }
    if (!on && motion) { timers.clearInterval(motion); motion = null; }
  }

  function poll(on) {
    if (on && !timer) timer = timers.setInterval(() => { void read(); }, pollMs);
    if (!on && timer) { timers.clearInterval(timer); timer = null; }
  }

  function paint() {
    host.hidden = !(status?.allowed && gameId);
    if (host.hidden) { shownId = ''; animate(false); poll(false); return; }
    const clip = current(), left = waiting().length, more = searching() ? 0 : status.more || 0;
    el('count').textContent = left ? `${left} to look at` : '';
    show('card', !!clip);
    if (clip && clip.id !== shownId) {
      el('clock').textContent = aiClipClock(clip.atS);
      el('objective').textContent = clip.objective;
      el('note').value = drafts.get(clip.id);
      if (el('note').value) watched.add(clip.id);
    }
    // Watching comes first: until then it is the one bright button, and there is nothing to decide.
    const seen = !!clip && watched.has(clip.id);
    show('decide', seen);
    el('watch-label').textContent = seen ? 'Watch again' : 'Watch clip';
    el('watch').classList.toggle('ui-btn-primary', !seen);
    el('watch').classList.toggle('ui-btn-quiet', seen);
    shownId = pinned = clip?.id || '';
    show('record', !!clip && canRecord());
    for (const name of ['watch', 'keep', 'drop', 'record', 'note', 'find', 'undo']) el(name).disabled = busy;

    const percent = Math.max(0, Math.min(100, Math.round((status.progress || 0) * 100)));
    show('bar', searching());
    animate(status.state === 'running' && !status.waiting);
    el('percent').textContent = `${percent}%`;
    el('fill').style.width = `${percent}%`;
    el('message').textContent = problem ? aiClipProblem(problem)
      : searching() ? (status.waiting ? 'Waiting until you are out of champ select and your game.'
        : status.state === 'queued' ? 'Up next. It starts as soon as it can.' : aiClipStep(status))
        : dropped ? 'Skipped.'
          // A plain failure names the search: a clip may just have been saved here, and that went well.
          : status.state === 'failed' ? (status.reason !== 'failed' ? aiClipProblem(status.reason)
            : more && status.clips?.length ? 'Not every learning objective could be searched.' : 'The search could not be completed.')
            : clip ? ''
              : status.state === 'done' ? RESULTS[status.reason] || 'You have been through every clip.'
                : 'Finds the moments in this recording that match your learning objectives.';
    el('message').classList.toggle('is-error', !!problem || (status.state === 'failed' && !dropped));
    show('message', !!el('message').textContent);
    show('undo', !!dropped && !busy);
    show('stop', searching());
    show('find', !searching() && (!clip || more > 0));
    el('find').textContent = more ? `Search ${more} more objective${more === 1 ? '' : 's'}` : ['done', 'failed', 'cancelled'].includes(status.state) ? 'Search again' : 'Find clips';
    poll(searching());
  }

  async function read() {
    const id = gameId, turn = ++reads;
    if (!id) return;
    let reply = null;
    try { reply = await invoke('get_ai_clips_status', { gameId: id }); } catch { return; } // unreachable: keep what shows
    if (id !== gameId || turn !== reads || !reply) return;
    status = reply;
    paint();
  }

  /** One write at a time. A refusal is worded in the panel; the status is always read again. */
  async function send(command, payload, after = () => {}) {
    if (busy) return;
    const id = gameId;
    busy = true; problem = ''; dropped = null;
    paint();
    let reply;
    try { reply = await invoke(command, { payload: { gameId: id, ...payload } }); } catch { reply = { ok: false }; }
    busy = false;
    if (id !== gameId) return;
    if (reply?.ok) await after(reply); else problem = reply?.error || 'failed';
    paint();
    await read();
  }

  const watch = clip => {
    if (!clip) return;
    watched.add(clip.id);
    play(clip.startS, clip.endS);
  };
  // The decision itself is what moves on: the next clip plays without another click.
  function decided(clip, state) {
    clip.state = state;
    drafts.set(clip.id, '');
    watch(current());
  }
  function keep(thenRecord) {
    const clip = current();
    if (!clip) return;
    return send('keep_ai_clip', { clipId: clip.id, note: el('note').value.trim() }, async reply => {
      if (thenRecord) { clip.state = 'kept'; drafts.set(clip.id, ''); } else decided(clip, 'kept');
      await onKept(reply.bookmarkId);
      if (thenRecord) record(reply.bookmarkId, el('record'));
    });
  }

  el('find').addEventListener('click', () => send('find_ai_clips', {}));
  el('stop').addEventListener('click', () => send('cancel_ai_clips', {}));
  el('watch').addEventListener('click', () => { watch(current()); paint(); });
  el('keep').addEventListener('click', () => keep(false));
  el('record').addEventListener('click', () => keep(true));
  el('drop').addEventListener('click', () => {
    const clip = current();
    if (clip) void send('drop_ai_clip', { clipId: clip.id, dropped: true }, () => { decided(clip, 'dropped'); dropped = clip.id; });
  });
  el('undo').addEventListener('click', () => {
    const id = dropped;
    if (id) void send('drop_ai_clip', { clipId: id, dropped: false }, () => {
      pinned = id;
      for (const clip of status.clips) if (clip.id === id) clip.state = 'new';
    });
  });
  el('note').addEventListener('input', () => drafts.set(shownId, el('note').value));
  target?.addEventListener('revu:ai-clips-progress', event => {
    if (Number(event.detail?.gameId) === gameId) void read();
  });

  return {
    /** The page shows this game's recording (0 = none). */
    check(id) {
      if (id !== gameId) { status = null; problem = ''; dropped = null; shownId = ''; }
      gameId = id;
      if (!id) reads++;
      paint();
      return read();
    },
  };
}
