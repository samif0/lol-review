// AI clips on the VOD page: finds the moments of this recording that match a learning objective and
// shows them one at a time. The player watches one, says the lesson in their own words, and keeps or
// drops it; a clip is saved only on Keep. The search runs in the sidecar, by itself after a recording
// is saved or from Find clips, and aiClipsProgress events (forwarded by shell-outer as
// `revu:ai-clips-progress`) say when to read its status again. Hidden unless the server allows the account.

const ACTIVE = new Set(['queued', 'running']);
const DRAFTS = 'revu-ai-clip-lessons'; // rebrand: keep (storage key)
const PROBLEMS = {
  needs_login: 'Sign in again in Settings to find clips.',
  not_allowed: 'AI clips are not turned on for this account.',
  unavailable: 'AI clips are switched off right now.',
  quota: 'Today\'s AI clip limit is used up. Try again tomorrow.',
  busy: 'The AI is busy right now. Try again in a few minutes.',
  no_recording: 'This game has no recording on this computer.',
  no_objective: 'Add a learning objective you practise in game first.',
  video: 'The recording could not be read.',
  interrupted: 'The search was interrupted.',
  save_failed: 'The clip could not be saved. Try again.',
};
const RESULTS = {
  none: 'No clear moments for this objective in this game.',
  not_visible: 'A recording can\'t show this objective, so there is nothing to clip.',
  too_short: 'This game ended too early for this objective.',
};

export const aiClipProblem = code => PROBLEMS[code] || 'Something went wrong. Try again.';
export const aiClipClock = seconds => {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * @param host the section; every part is found by its [data-ai] hook
 * @param objective () => ({ id, title }) | null: the objective in focus on the page
 * @param play (startS, endS) => void: play that stretch of the recording
 * @param onKept async (bookmarkId) => void: the page re-reads its saved clips
 * @param canRecord () => boolean, record (bookmarkId, button) => void: narrate the kept clip
 */
export function createAiClips({ host, invoke, objective, play, onKept, canRecord = () => false, record = () => {},
  target = globalThis.window, storage = globalThis.sessionStorage, timers = globalThis, pollMs = 5000 }) {
  const el = name => host.querySelector(`[data-ai="${name}"]`);
  const show = (name, on) => { el(name).hidden = !on; };
  let gameId = 0, status = null, busy = false, problem = '', dropped = null, shownId = '', timer = null, reads = 0;

  const drafts = () => { try { return JSON.parse(storage?.getItem(DRAFTS) || '{}') || {}; } catch { return {}; } };
  function saveDraft(id, text) {
    if (!id) return;
    const all = drafts();
    if (text) all[id] = text; else delete all[id];
    try { storage?.setItem(DRAFTS, JSON.stringify(all)); } catch { /* the field still holds it */ }
  }

  const waiting = () => (status?.clips || []).filter(clip => clip.state === 'new');
  const current = () => waiting()[0] || null;
  const searching = () => ACTIVE.has(status?.state);

  function paint() {
    host.hidden = !(status?.allowed && gameId);
    if (host.hidden) { shownId = ''; return; }
    const clip = current(), left = waiting().length, focus = objective();
    el('count').textContent = left ? `${left} to look at` : '';
    show('card', !!clip);
    if (clip && clip.id !== shownId) {
      el('clock').textContent = aiClipClock(clip.atS);
      el('objective').textContent = clip.objective;
      el('note').value = drafts()[clip.id] || '';
    }
    shownId = clip?.id || '';
    show('record', !!clip && canRecord());
    for (const name of ['watch', 'keep', 'drop', 'record', 'note', 'find', 'undo']) el(name).disabled = busy;

    const percent = Math.max(0, Math.min(100, Math.round((status.progress || 0) * 100)));
    show('bar', searching());
    el('fill').style.width = `${percent}%`;
    el('message').textContent = problem ? aiClipProblem(problem)
      : searching() ? (status.waiting ? 'Waiting until you are out of champ select and your game.'
        : status.state === 'queued' ? 'Waiting for another recording to finish.' : `Looking through the recording… ${percent}%`)
        : dropped ? 'Dropped.'
          : clip ? ''
            : status.state === 'failed' ? aiClipProblem(status.reason)
              : status.state === 'done' ? RESULTS[status.reason] || 'You have been through every clip.'
                : focus ? `Finds the moments in this recording that match “${focus.title}”.` : 'Finds the moments in this recording that match your objective.';
    el('message').classList.toggle('is-error', !!problem || (status.state === 'failed' && !clip && !dropped));
    show('message', !!el('message').textContent);
    show('undo', !!dropped && !busy);
    show('stop', searching());
    show('find', !searching() && !clip);
    el('find').textContent = ['done', 'failed', 'cancelled'].includes(status.state) ? 'Search again' : 'Find clips';
    if (searching() && !timer) timer = timers.setInterval(() => { void read(); }, pollMs);
    if (!searching() && timer) { timers.clearInterval(timer); timer = null; }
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

  const watch = clip => { if (clip) play(clip.startS, clip.endS); };
  // The decision itself is what moves on: the next clip plays without another click.
  function decided(clip, state) {
    clip.state = state;
    saveDraft(clip.id, '');
    watch(current());
  }
  function keep(thenRecord) {
    const clip = current();
    if (!clip) return;
    return send('keep_ai_clip', { clipId: clip.id, note: el('note').value.trim() }, async reply => {
      if (thenRecord) { clip.state = 'kept'; saveDraft(clip.id, ''); } else decided(clip, 'kept');
      await onKept(reply.bookmarkId);
      if (thenRecord) record(reply.bookmarkId, el('record'));
    });
  }

  el('find').addEventListener('click', () => send('find_ai_clips', { objectiveId: objective()?.id ?? null }));
  el('stop').addEventListener('click', () => send('cancel_ai_clips', {}));
  el('watch').addEventListener('click', () => watch(current()));
  el('keep').addEventListener('click', () => keep(false));
  el('record').addEventListener('click', () => keep(true));
  el('drop').addEventListener('click', () => {
    const clip = current();
    if (clip) void send('drop_ai_clip', { clipId: clip.id, dropped: true }, () => { decided(clip, 'dropped'); dropped = clip.id; });
  });
  el('undo').addEventListener('click', () => {
    if (dropped) void send('drop_ai_clip', { clipId: dropped, dropped: false });
  });
  el('note').addEventListener('input', () => saveDraft(shownId, el('note').value));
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
    /** The objective in focus changed. */
    refresh: paint,
  };
}
