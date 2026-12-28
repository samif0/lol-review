import { aiClipClock, aiClipProblem, lessonDrafts } from './ai-clips.mjs';
import { clear, tpl as defaultTpl } from './dom.mjs';
import { matchupOf, plural, resultOfMatch } from './home-plan.mjs';
import { relativeDay } from './journal-takeaway.mjs';
import { SPEED_UP_HELD } from './recording-optimize.mjs';
import { byObjective, clipsFrom, limitLeft, nextClip, readSession, searchNote, waitingClips, waits } from './session-clips.mjs';
import { nudgeLiveChange } from './shell-patterns.mjs';

// Goes through every AI clip of the last session on the AI clips page, one at a time. The player watches
// a clip, writes the lesson in their own words, and saves or skips it; that decision plays the next one,
// except at a new learning objective, whose first clip waits for the player. Nothing here is lost by
// leaving: each decision is saved at once, and a lesson that was only typed waits for its clip. Clips that
// a search finds meanwhile join the list without moving the one on screen.

// What keeps one game from being searched. Any other refusal holds for every game.
const ONE_GAME = new Set(['no_objective', 'no_recording', 'not_found']);
const REPLACED = 'A newer search replaced this clip.';
const QUIET = { text: '' };

/**
 * @param host the page; every part is found by its [data-clips] hook
 * @param read () => a get_session_clips reply; invoke (command, {payload}) => a reply with ok
 * @param player the clip player (clip-player.mjs); the page reports its events to started() and unplayable()
 * @param held async (gameId) => whether Settings is speeding up that game's recording, which locks the file
 * @param writing (on) => void: whether the lesson field holds words that are not saved yet
 */
export function createClipWalk({ host, read, invoke, player, held = async () => false, writing = () => {}, tpl = defaultTpl, storage,
  timers = globalThis, pollMs = 15_000, settleMs = 3000 }) {
  const el = name => host.querySelector(`[data-clips="${name}"]`);
  const show = (name, on) => { el(name).hidden = !on; };
  const say = (name, words) => { el(name).textContent = words; show(name, !!words); };
  const drafts = lessonDrafts(storage);
  // `problems` holds why a clip's last save or skip failed, for when the player comes back to it.
  const watched = new Set(), rows = new Map(), problems = new Map();
  let session = null, failed = false, earlier = false, shown = '', filled = '', listed = '', gameStarts = 0;
  let busy = null, notice = QUIET, findProblem = '', skipped = null, poll = null, soon = null, reset = null, queued = false, line = Promise.resolve();
  let blocked = null; // {text} while the clip on screen cannot be played

  const gameOf = clip => session.games.get(clip.gameId);
  const find = id => session?.clips.find(clip => clip.id === id) || null;
  // The clips being gone through: this session's, or those of earlier games.
  const pool = () => session.clips.filter(clip => gameOf(clip).inSession !== earlier);

  // One request at a time. An answer is then never older than a decision, and the host never has two sets
  // of recordings to grant.
  function inLine(job) {
    const run = line.then(job);
    line = run.catch(() => {});
    return run;
  }
  const send = (command, payload) => inLine(async () => {
    try { return await invoke(command, { payload }) || { ok: false }; } catch (_) { return { ok: false }; }
  });

  function open(clip, play) {
    shown = clip?.id || '';
    blocked = null;
    if (!clip) { player.pause(); return; }
    if (play) {
      // The video sends no event when it goes on playing from one clip of a recording to the next.
      watched.add(clip.id);
      // In a small window the card and the list are below the video.
      el('stage').scrollIntoView({ block: 'nearest' });
    }
    const game = gameOf(clip);
    if (!player.open({ path: game.vodPath, start: clip.startS, end: clip.endS, origin: game.gameTimeAtVideoStart }, play)) {
      void unplayable(game.vodPath ? 'video' : 'no_recording');
    }
  }

  // A clip that cannot be played can only be skipped, or tried again.
  async function unplayable(reason = 'video') {
    const clip = find(shown);
    if (!clip) return;
    const mine = blocked = { text: aiClipProblem(reason) };
    watched.delete(clip.id);
    paint();
    if (reason === 'video' && await held(clip.gameId) && blocked === mine) { mine.text = SPEED_UP_HELD; paint(); }
  }

  function take(next) {
    failed = !next && !session; // when a later read fails, what is on screen stays
    if (next) {
      const first = !session;
      session = next;
      const on = find(shown), fresh = waitingClips(next).length;
      // A new game can turn this session's games into earlier ones: the list then follows the clip on
      // screen. Without one, the session's own clips come first.
      if (on) earlier = !gameOf(on).inSession;
      else if (first || fresh) earlier = !fresh && waitingClips(next, true).length > 0;
      if (!on) {
        const clip = nextClip(pool(), '');
        if (clip || shown) open(clip, false);
      }
    }
    paint();
  }

  function refresh() {
    if (queued) return line;
    queued = true;
    return inLine(async () => {
      queued = false;
      let next = null;
      try { next = readSession(await read()); } catch (err) { console.warn('[clips] could not read the clips:', err); }
      take(next);
    });
  }

  // Space and the arrows belong to the video after a decision, so focus moves from the button to the heading.
  function settleFocus() { el(find(shown) ? 'objective' : 'done-title').focus({ preventScroll: true }); }

  /** Saves or skips the clip on screen, then goes on to the next one. */
  async function decide(command, state, extra) {
    const clip = find(shown), before = gameStarts;
    if (!clip || busy) return;
    busy = { id: clip.id, command }; notice = QUIET; skipped = null;
    problems.delete(clip.id);
    paint();
    const reply = await send(command, { gameId: clip.gameId, clipId: clip.id, ...extra });
    busy = null;
    if (!reply.ok) { refused(reply, text => problems.set(clip.id, text)); return; }
    // A read may have replaced the clips while this waited its turn.
    const mine = find(clip.id);
    if (mine) mine.state = state;
    // A skipped clip keeps its words, in case it comes back.
    if (state === 'kept') drafts.set(clip.id, ''); else skipped = clip;
    // The player may have gone to another clip meanwhile; then that one stays.
    const move = shown === clip.id;
    if (move) {
      const next = nextClip(pool(), clip.id);
      // A new learning objective is read before it is watched. Champ select and a game keep the quiet, also when
      // one began meanwhile.
      open(next, next?.objectiveId === clip.objectiveId && gameStarts === before && !session.playing);
    }
    paint();
    if (move) settleFocus();
  }

  // A clip that another search replaced is gone, and the list says what is there instead.
  function refused(reply, tell) {
    if (reply.error === 'not_found') { notice = { text: REPLACED }; void refresh(); } else tell(aiClipProblem(reply.error || 'failed'));
    paint();
  }

  async function undo() {
    const clip = skipped || find(shown), from = shown;
    if (!clip || busy) return;
    busy = { id: clip.id, command: 'undo' }; notice = QUIET;
    paint();
    const reply = await send('drop_ai_clip', { gameId: clip.gameId, clipId: clip.id, dropped: false });
    busy = null;
    const back = find(clip.id), stay = shown !== from;
    if (reply.ok && back) {
      back.state = 'new'; skipped = null;
      watched.add(clip.id);
      // A search may have brought this session's clips on screen since: the list follows the clip.
      if (!stay) { earlier = !gameOf(back).inSession; open(back, false); }
      paint();
    } else {
      if (reply.error === 'not_found') skipped = null;
      refused(reply, text => { notice = { text, bad: true }; });
    }
    if (!stay) settleFocus();
  }

  /** Searches the session's games that have none yet, one after another. */
  async function findMore() {
    if (busy) return;
    busy = { id: '', command: 'find' }; findProblem = '';
    paint();
    for (const gameId of searchNote(session).find) {
      const reply = await send('find_ai_clips', { gameId });
      if (reply.ok) continue;
      findProblem = reply.error || 'failed';
      if (!ONE_GAME.has(findProblem)) break;
    }
    busy = null;
    await refresh();
  }

  function goTo(id) {
    const clip = find(id);
    if (!clip) return;
    skipped = null; notice = QUIET;
    open(clip, true);
    paint();
    settleFocus();
  }

  // Another try at a clip that could not be played asks for its recording again first.
  async function watch() {
    const id = shown;
    if (blocked) await refresh();
    if (shown === id) goTo(id);
  }

  function turnTo() {
    earlier = !earlier; skipped = null; notice = QUIET;
    open(nextClip(pool(), ''), false);
    paint();
    settleFocus();
  }

  // ── painting ──────────────────────────────────────────────────────────────
  function dayOf(game) {
    const day = relativeDay(game.datePlayed) || String(game.datePlayed || '').split(',')[0].trim();
    return day && day[0].toUpperCase() + day.slice(1);
  }

  // Scrolls the list alone: the page stays where the video is.
  function reveal(row) {
    const list = el('list'), top = row.offsetTop, bottom = top + row.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }

  const tellWriting = () => { const clip = find(shown); writing(!!clip && waits(clip) && !!el('note').value.trim()); };

  function paintCard(clip) {
    show('card', !!clip);
    if (!clip) return;
    const game = gameOf(clip), result = resultOfMatch(game), waiting = waits(clip);
    if (clip.id !== filled) { filled = clip.id; el('note').value = drafts.get(clip.id); }
    if (el('note').value) watched.add(clip.id);
    el('objective').textContent = clip.objective;
    el('match').textContent = matchupOf(game);
    el('result').textContent = result.word;
    el('result').dataset.result = result.key;
    el('day').textContent = game.inSession ? '' : dayOf(game);
    el('clock').textContent = aiClipClock(clip.atS);
    // Watching comes first: until then it is the one bright button, and there is nothing to decide.
    const seen = !waiting || (watched.has(clip.id) && !blocked);
    el('watch-label').textContent = seen ? 'Watch again' : 'Watch clip';
    el('watch').classList.toggle('ui-btn-primary', !seen);
    el('watch').classList.toggle('ui-btn-quiet', seen);
    show('decide', waiting && (seen || !!blocked));
    for (const name of ['lesson', 'save']) show(name, !blocked);
    say('outcome', waiting ? '' : clip.state === 'kept' ? 'Saved.' : 'Skipped.');
    const saving = busy?.id === clip.id && busy.command === 'keep_ai_clip';
    el('save').textContent = saving ? 'Saving…' : 'Save clip';
    for (const name of ['save', 'skip']) el(name).disabled = !!busy;
    el('note').disabled = saving;
    el('recording').href = `vodplayer.html?gameId=${encodeURIComponent(clip.gameId)}&t=${Math.max(0, Math.floor(clip.startS))}`;
  }

  // The other list: earlier games while this one is the session's, and the other way round.
  function offerOther(name, on) {
    const count = on ? waitingClips(session, !earlier).length : 0;
    show(name, count > 0);
    el(name).textContent = `Go through ${count} from ${earlier ? 'this session' : 'earlier games'}`;
    return count > 0;
  }

  function paintDone(clips, searching) {
    const decided = state => clips.filter(clip => clip.state === state).length;
    show('done', true);
    el('done-title').textContent = searching ? 'You have been through every clip so far' : 'You have been through every clip';
    el('done-text').textContent = `${decided('kept')} saved, ${decided('dropped')} skipped.`;
    const more = offerOther('more', true);
    el('home').classList.toggle('ui-btn-primary', !more);
    el('home').classList.toggle('ui-btn-quiet', more);
  }

  function paintList(clips) {
    const groups = byObjective(clips);
    const order = JSON.stringify(groups.map(group => [group.objective, ...group.clips.map(clip => clip.id)]));
    if (order !== listed) {
      listed = order;
      const held = el('list').querySelector(':focus')?.dataset.clip;
      rows.clear();
      clear(el('list'));
      for (const group of groups) {
        const section = tpl('tpl-clip-group'), items = section.querySelector('.clips-rows');
        section.querySelector('.clips-group-h').textContent = group.objective;
        for (const clip of group.clips) {
          const item = tpl('tpl-clip-row'), row = item.querySelector('.clips-row');
          row.dataset.clip = clip.id;
          row.querySelector('.clips-row-game').textContent = matchupOf(gameOf(clip));
          row.querySelector('.clips-row-clock').textContent = aiClipClock(clip.atS);
          rows.set(clip.id, row);
          items.appendChild(item);
        }
        el('list').appendChild(section);
      }
      rows.get(held)?.focus({ preventScroll: true });
    }
    for (const clip of clips) {
      const row = rows.get(clip.id), current = clip.id === shown;
      if (current && row.getAttribute('aria-current') !== 'true') reveal(row);
      row.setAttribute('aria-current', String(current));
      row.classList.toggle('is-decided', !waits(clip));
      row.querySelector('.clips-row-state').textContent = clip.state === 'kept' ? 'Saved' : clip.state === 'dropped' ? 'Skipped'
        : problems.has(clip.id) ? 'Not saved' : '';
    }
  }

  function paint() {
    show('error', failed);
    if (!session) { say('summary', ''); return; }
    const clips = pool(), clip = find(shown), left = clips.filter(waits).length, note = searchNote(session);
    show('main', clips.length > 0);
    say('summary', clips.length ? `${plural(clips.length, 'clip')} from ${clipsFrom(clips, earlier)}.`
      : note.searching ? 'No clips yet.' : 'No clips to go through.');
    const refusal = findProblem && aiClipProblem(findProblem);
    say('missing', refusal && !note.text.includes(refusal) ? `${note.text} ${refusal}`.trim() : note.text);
    show('find', note.find.length > 0);
    el('find').disabled = !!busy;
    // The end card has the way to the other list. It is up here when the session's own clips arrive while the
    // player goes through older ones, and when nothing in this list waits while a decided clip is on screen.
    offerOther('other', !clips.length || (!!clip && (earlier || !left)));
    say('count', left ? `${left} to look at` : '');
    paintCard(clip);
    if (clip) show('done', false); else paintDone(clips, note.searching);
    const undoable = !busy && (skipped || clip?.state === 'dropped');
    const trouble = blocked?.text || problems.get(shown) || (notice.bad ? notice.text : '');
    say('message', trouble || notice.text || (skipped ? 'Skipped.' : ''));
    el('message').classList.toggle('is-error', !!trouble);
    show('undo', !!undoable);
    paintList(clips);
    tellWriting();
    // While the player is in a game nothing is searched, and its end is an event of its own.
    const moving = note.searching && !session.playing;
    if (moving && !poll) poll = timers.setInterval(() => { void refresh(); }, pollMs);
    if (!moving && poll) { timers.clearInterval(poll); poll = null; }
    // The daily limit starts over without an event.
    const wait = limitLeft(session);
    timers.clearTimeout(reset);
    reset = wait ? timers.setTimeout(() => { void refresh(); }, wait) : null;
  }

  el('note').addEventListener('input', () => { drafts.set(shown, el('note').value); tellWriting(); });

  const ACTIONS = {
    watch_clip: watch,
    open_clip: target => goTo(target.dataset.clip),
    save_clip: () => decide('keep_ai_clip', 'kept', { note: el('note').value.trim() }),
    skip_clip: () => decide('drop_ai_clip', 'dropped', { dropped: true }),
    undo_skip: undo,
    find_clips: findMore,
    more_clips: turnTo,
    reload_clips: refresh,
  };

  return {
    refresh,
    /** One of the page's own actions; false when it is not ours. The second click of a double click (`again`) is
     * left out: the page has moved on, and it would decide on or open a clip the player never aimed at. */
    handle(action, target, again = false) {
      if (!Object.hasOwn(ACTIONS, action)) return false;
      if (again) settleFocus(); else void ACTIONS[action](target);
      return true;
    },
    /** The player started the video with its own controls: the clip on screen counts as watched. */
    started() { if (shown && !watched.has(shown)) { watched.add(shown); paint(); } },
    unplayable,
    /** A live event: a search moved on, a recording was saved, or champ select or a game began or ended. */
    onLive(message) {
      if (message?.type === 'aiClipsProgress' || message?.type === 'vodLinked') {
        // A search reports many small steps; one read a little later covers them.
        soon ??= timers.setTimeout(() => { soon = null; void refresh(); }, settleMs);
        return;
      }
      const change = nudgeLiveChange(message);
      if (change === 'hide') { gameStarts += 1; player.pause(); } // the game gets the computer to itself
      if (change) void refresh();
    },
  };
}
