import { $, show, clear, tpl } from './dom.mjs';
// Revu desktop — VOD player. Plays the linked local recording for a game via an
// HTML <video> fed by the desktop media resolver. Custom transport
// (play/seek/rate), a seek bar with bookmark markers, and a moments list that
// jumps the video. Opened as vodplayer.html?gameId=N.
//
// The transport CORE (play/pause, ◀▶ step seek, the seek-step model, speed, mute,
// enlarge, the time readout, and the transport keyboard keys) lives in the shared
// ./vodtransport.js module — the Patterns inline player uses the same core so the
// two feel identical. This page keeps all its FULL-CHROME features here (event
// timeline + markers, moments list, clip/bookmark/evidence/share tools, the ?t=
// deep-link, OPEN REVIEW) and delegates only the transport to the core (_T).

import { createTransport, resolveAssetUrl, getMedia } from './vodtransport.js';
import { createCorrections } from './vodcorrections.js';
import { createTimelineHover } from './timeline-hover.mjs';
import { objectiveTypeLabel, objectivePhaseLabel } from './objective-labels.mjs';
import { createMatchNavigation } from './match-navigation.mjs';
import { createVodViewRestorer, createVodWriteBarrier, sameVodDraft, vodRestorePlan } from './vod-view-state.mjs';
import { clipRowNarrationContext, openNarrationStudio } from './clip-narration.mjs';
import { noteTranscriptProgress, renderClipTranscript } from './clip-transcript.mjs';
import { shareProgressLabel, waitForShareJob } from './clip-share-wait.mjs';
import { eventTone, polarityTone, resultOf } from './meaning-tone.mjs';
import { buildThread, renderThread, moveNow } from './vod-thread.mjs';
import { takeawayText } from './journal-takeaway.mjs';
import { SPEED_UP_HELD, speedUpHoldsRecording } from './recording-optimize.mjs';
import { createVodShare } from './vod-share.mjs';
import { createAiClips } from './ai-clips.mjs';
import { platform } from './platform/index.mjs';
import { APP_NAME, SITE_HOST } from './brand.mjs';

// Sidecar clip errors that are already written for the player and are shown as they are.
const KNOWN_CLIP_ERROR = new RegExp(`(?:Clips can be up to 10 minutes|${APP_NAME} could not save this clip)\\..*$`);

function clock(s) { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

let _vod = null;       // the loaded VOD snapshot
let _core = null;      // cached platform media interface ({invoke, resolveMedia}) or null
let _gameId = 0;       // the game id from ?gameId=N
let _signInHint = null; // show the sign-in hint (signed out); null until the auth status is known
let _objectives = [];  // active objectives (with prompts) for the objective/prompt pickers
let _autoClipEnabled = false; // config.autoClipObjectivesEnabled — gates the auto-clip button
let _autoClipBusy = false;    // true while an auto-clip run is in flight
let _autoClipHintMsg = '';    // last auto-clip result message (survives objbar re-render)
let _autoClipHintErr = false; // whether _autoClipHintMsg is an error
let _autoClipReportedBatch = ''; // batch id whose result this page's request already showed
let _T = null;         // shared transport core (play/seek/step/rate/mute/enlarge)
let _fx = null;        // timeline corrections module (selection, keys, form, ghosts, list)
let _vodInitialLoading = true;
let _linkedVodPending = false;
let _linkedVodLoading = false;
let _vodReadVersion = 0;
let _narrationOk = false;   // host can save narration takes (not in isolated previews)
let _studio = null;         // the open narration studio, if any
let _vodShare = null;       // "Share full game" action, row and sheet (vod-share.mjs)
let _aiClips = null;        // AI clip suggestions (ai-clips.mjs)
let _stopPassage = null;    // ends the stretch playPassage() is playing
// ── Objective-framed viewer state ────────────────────────────────────────────
// The VOD page opens framed on ONE objective at a time (the default, not a mode).
// _focusedObjId is the currently-framed objective id; its events/moments are loud,
// everything else dims. null only when the user has zero active objectives (the
// viewer then falls back to the full-game timeline + a "set an objective" nudge).
let _focusedObjId = null;   // currently focused objective id (number) or null
let _framed = false;        // true when ≥1 objective and we're framing
// True once the user manually changes the corresponding objective picker. While false,
// that picker FOLLOWS the focused objective (so a clip/bookmark made under a frame ties
// to it — P-034); once the user overrides, we stop auto-syncing it. One flag per picker:
// the Quick Bookmark picker (vp-bm-obj) and the Clip picker (vp-clip-obj) move
// independently, so the user can aim a clip at a different objective than a bookmark.
let _bmObjUserSet = false;
let _clipObjUserSet = false;
let _pendingMediaTime = null; // Keep the same-file position when media is temporarily unavailable.
let _savedVideoSize = null;
let _selectedReviewEvent = '';
// The review read for this game (get_review, best-effort): the KDA for the header and
// the takeaway that closes the Journal thread. null until it arrives or when it fails.
let _reviewSummary = null;
let _revealRestoredClipDraft = false;
let _revealLinkedMoment = false;
const video = () => $('vp-video');
const _viewRestorer = createVodViewRestorer(() => _matchNav.restoreState());
const _viewWrites = createVodWriteBarrier();
const _matchNav = createMatchNavigation({
  view: 'vod', capture: captureVodViewState, restore: restoreVodViewState,
  canCapture: () => _viewRestorer.ready && !!_vod,
  beforeLeave: async showStatus => {
    _T?.pause();
    if (_viewWrites.pending) showStatus?.('Finishing save…');
    await _fx?.flushPending();
    await _viewWrites.flush();
    if (confirmLeaveWithUnsavedNotes()) return true;
    showStatus?.('');
    return false;
  },
});
// The persistent sidebar and Update & restart consult this hook (the narration
// studio chains in front of it during a take). Send a held nudge and finish moment
// writes, including a note that still has focus, before the frame changes.
window.revuBeforeNavigate = async () => {
  const field = document.activeElement;
  if (isMomentNote(field)) queueNoteSave(field);
  await _fx?.flushPending();
  await _viewWrites.flush();
  return confirmLeaveWithUnsavedNotes();
};

// A moment note that still could not be saved asks before the page goes away, so
// a failed write never drops typing silently. Staying keeps the note and its Retry.
function confirmLeaveWithUnsavedNotes() {
  const unsaved = [..._momentFailures.values()].some(failure => failure.message === NOTE_SAVE_FAILED);
  return !unsaved || window.confirm('A moment note couldn’t be saved. Leave without saving it?');
}

function captureVodViewState() {
  if (!_vod || !(_vod.gameId > 0)) return null;
  const v = video();
  return {
    schema: 1, gameId: Number(_vod.gameId), filePath: _vod.filePath || '',
    mediaTime: _pendingMediaTime ?? (Number.isFinite(v?.currentTime) ? v.currentTime : 0),
    videoWidth: v?.videoWidth || _savedVideoSize?.width || 0,
    videoHeight: v?.videoHeight || _savedVideoSize?.height || 0,
    step: _T?.stepSeconds || 5, rate: v?.playbackRate || 1,
    muted: !!v?.muted, volume: v?.volume ?? 1, focusedObjectiveId: _focusedObjId,
    reviewEvent: _selectedReviewEvent,
    filter: _bmFilter, zoom: _tlZoom, pan: _tlPan,
    clip: { start: _clipIn, end: _clipOut, quality: _clipQuality,
      note: $('vp-clip-note')?.value || '', picker: $('vp-clip-obj')?.value || '', userSet: _clipObjUserSet },
    bookmark: { time: _bookmarkTime, note: $('vp-bm-note')?.value || '', picker: $('vp-bm-obj')?.value || '', userSet: _bmObjUserSet },
    corrections: _fx?.captureState() || null,
  };
}

async function restoreVodViewState(state) {
  const v = video();
  const plan = vodRestorePlan(state, {
    gameId: Number(_vod?.gameId), filePath: _vod?.filePath,
    mediaDuration: v?.duration, gameDuration: _vod?.gameDurationSeconds,
    objectiveIds: _objectives.map(o => Number(o.objectiveId)), search: window.location.search,
  });
  if (!plan) return;
  if (v && plan.videoSize) {
    _savedVideoSize = plan.videoSize;
    v.style.aspectRatio = `${plan.videoSize.width} / ${plan.videoSize.height}`;
    v.style.height = 'auto';
  }
  _T?.setStep(plan.step);
  _T?.setRate(plan.rate);
  if (v) { v.muted = plan.muted; v.volume = plan.volume; }
  if (plan.focusedObjectiveId !== null) setFocusedObjective(plan.focusedObjectiveId);
  if (plan.filter) {
    _bmFilter = plan.filter;
    document.querySelectorAll('#vp-tabs .tab').forEach(tab => tab.classList.toggle('on', tab.dataset.filter === _bmFilter));
    renderMoments();
  }
  _tlZoom = plan.zoom; _tlPan = plan.pan;
  applyTimelineZoom();
  _clipIn = plan.clip.start; _clipOut = plan.clip.end; _clipQuality = plan.clip.quality;
  _bookmarkTime = plan.bookmark.time;
  if ($('vp-clip-note')) $('vp-clip-note').value = plan.clip.note;
  if ($('vp-bm-note')) $('vp-bm-note').value = plan.bookmark.note;
  const restorePicker = (id, saved) => {
    const el = $(id);
    if (plan.explicit && !saved.userSet) return false;
    if (!el || !Array.from(el.options).some(option => option.value === saved.picker)) return false;
    el.value = saved.picker;
    return saved.userSet;
  };
  _clipObjUserSet = restorePicker('vp-clip-obj', plan.clip);
  _bmObjUserSet = restorePicker('vp-bm-obj', plan.bookmark);
  renderClipState();
  _revealRestoredClipDraft = !!(plan.clip.note || plan.clip.start >= 0 || plan.clip.end >= 0);
  if (!plan.explicit && typeof state.reviewEvent === 'string') {
    _selectedReviewEvent = state.reviewEvent;
    renderReviewEvents();
  }
  if (plan.corrections) _fx?.restoreState(plan.corrections);
  _pendingMediaTime = plan.mediaTime;
  applyPendingMediaTime();
  // A new explicit moment retains its existing deep-link playback behavior.
  // Ordinary Review → VOD resumes at the saved frame and waits for Play.
  if (!plan.explicit) _T?.pause();
  _T?.refreshReadout();
  renderMarkerStepper();
  renderNoteWhen();
}

function restoreMatchView() {
  // A failed snapshot request gives us no fresh match/asset identity to restore
  // against. Keep the saved view intact for the next successful visit.
  if (!_vod) return Promise.resolve(false);
  return _viewRestorer.finish().then(result => {
    // Shared navigation restores disclosure choices after the raw draft. Reveal a
    // resumed clip once, so its unfinished range/note is immediately discoverable.
    if (_revealRestoredClipDraft) { _revealRestoredClipDraft = false; openClipTools(); }
    if (_revealLinkedMoment) {
      _revealLinkedMoment = false;
      const saved = $('vp-saved-moments'); if (saved) saved.open = true;
    }
    return result;
  }).catch(error => console.warn('[vodplayer] view state restore failed:', error));
}

function applyPendingMediaTime() {
  const v = video();
  if (_pendingMediaTime === null || !(v?.readyState >= 1)) return;
  v.currentTime = Math.min(_pendingMediaTime, Number.isFinite(v.duration) ? v.duration : _pendingMediaTime);
  _pendingMediaTime = null;
}

// This game's MARKERS for an objective: the AUTOMATED extractions only (game events —
// deaths, flashes, recalls, objectives, etc.), sorted by time. Manually-made clips and
// bookmarks are NOT markers — they're "moments" the user chose to save, counted in the
// Moments panel instead. Keeping the two separate means the per-objective marker count
// measures what the game produced for that objective, not how diligently the user clipped
// (a count that would otherwise climb every time you save a clip). Shared-token aware: a
// DEATH event counts for every objective tracking DEATH (objectiveIds list); falls back
// to the single objectiveId for older snapshots.
function markersForObjective(objId) {
  if (objId == null) return [];
  const id = Number(objId);
  return reviewableEvents().filter(e => {
    const hit = Array.isArray(e.objectiveIds)
      ? e.objectiveIds.some((x) => Number(x) === id)
      : (e.objectiveId != null && Number(e.objectiveId) === id);
    return hit;
  }).map(reviewMarker);
}

function reviewableEvents() {
  return (_vod?.gameEvents || []).filter(e => e.removed !== true
    && typeof e.gameTimeSeconds === 'number' && Number.isFinite(e.gameTimeSeconds) && e.gameTimeSeconds >= 0)
    .slice().sort((a, b) => a.gameTimeSeconds - b.gameTimeSeconds);
}

function reviewMarker(e) {
  return { seconds: e.gameTimeSeconds, label: e.label || '', kind: e.kind || '',
    key: e.eventKey || '', id: e.id, type: e.eventType,
    summary: e.summary || '', shortLabel: e.shortLabel || '', teamfight: e.teamfight || null, colorHex: e.colorHex || '' };
}

// The meaning tone of an event row or bar (ui/meaning-tone.mjs). CSS maps it to the theme.
function markTone(mark) {
  return eventTone({ eventType: mark.type, kind: mark.kind, shortLabel: mark.shortLabel,
    teamfight: mark.teamfight, colorHex: mark.colorHex });
}

function reviewEvents() {
  return _framed ? markersForObjective(_focusedObjId) : reviewableEvents().map(reviewMarker);
}

function reviewEventKey(mark) {
  return mark.key ? `key:${mark.key}` : mark.id > 0 ? `id:${mark.id}` : `event:${mark.type || ''}:${mark.seconds}`;
}

function reviewEventLabel(mark) {
  if (String(mark.label || '').trim()) return mark.label.trim();
  const entry = (_vod?.eventTypeCatalog || []).find(e => String(e.type).toUpperCase() === String(mark.type).toUpperCase());
  if (entry?.label) return entry.label;
  const words = String(mark.type || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Game event';
}

// The selected event reads as current in the event list and in the Journal thread.
function highlightReviewEvent() {
  const mark = (row, selected, onClass) => {
    row.classList.toggle(onClass, selected);
    if (selected) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
  };
  document.querySelectorAll('#vp-event-list .vp-review-event').forEach(row => {
    mark(row, row.dataset.reviewKey === _selectedReviewEvent, 'is-current');
  });
  document.querySelectorAll('#vp-thread-list [data-review-key]').forEach(row => {
    mark(row, !!_selectedReviewEvent && row.dataset.reviewKey === _selectedReviewEvent, 'is-on');
  });
}

// The event's name for lists: its label, then the sidecar's summary ("Death · Lee Sin").
function reviewEventName(mark) {
  const label = reviewEventLabel(mark), summary = String(mark.summary || '').trim();
  return summary ? `${label} · ${summary}` : label;
}

// The focus picker names the frame. With no objectives it is a plain heading.
function renderFocusPicker(count) {
  const heading = $('vp-review-objective');
  if (heading) heading.textContent = _framed ? objectiveTitle(_focusedObjId) : 'Match events';
  const kind = $('vp-focus-kind');
  if (kind) kind.textContent = _framed ? 'Your focus' : 'Whole match';
  const total = $('vp-event-count');
  if (total) total.textContent = `${count} ${count === 1 ? 'event' : 'events'}`;
  const picker = document.querySelector('.vp-focus-picker');
  if (!picker) return;
  picker.classList.toggle('is-static', !_framed);
  if (!_framed) picker.open = false;
  const summary = picker.querySelector('summary');
  if (summary && _framed) summary.removeAttribute('aria-disabled');
  else if (summary) summary.setAttribute('aria-disabled', 'true');
}

function renderReviewEvents() {
  const host = $('vp-event-list');
  if (!host) return;
  const marks = reviewEvents();
  const focused = document.activeElement?.closest?.('.vp-review-event')?.dataset.reviewKey;
  if (!marks.some(mark => reviewEventKey(mark) === _selectedReviewEvent)) _selectedReviewEvent = '';
  renderFocusPicker(marks.length);
  const empty = $('vp-event-empty');
  if (empty) empty.textContent = _framed
    ? 'No events linked yet. Watch the recording and add a note for this objective.'
    : 'No events detected. Watch the recording and add a review note.';
  show(empty, marks.length === 0);
  show(document.querySelector('.vp-event-help'), marks.length > 0);
  clear(host);
  marks.forEach((mark, index) => {
    // A calm row: game time, the event's name, then its color. The ordinal stays in the
    // accessible name only.
    const row = document.createElement('button');
    row.type = 'button'; row.className = 'vp-review-event ui-row';
    row.dataset.action = 'review_event'; row.dataset.reviewKey = reviewEventKey(mark);
    const tone = markTone(mark);
    row.dataset.tone = tone;
    const name = reviewEventName(mark);
    row.setAttribute('aria-label', `Watch event ${index + 1}: ${name} at ${clock(mark.seconds)}`);
    const part = (tag, cls, text) => { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; };
    row.appendChild(part('span', 'vp-event-time', clock(mark.seconds)));
    row.appendChild(part('span', 'vp-event-title', name));
    const dot = part('i', 'vp-event-dot', '');
    dot.dataset.tone = tone;
    dot.setAttribute('aria-hidden', 'true');
    row.appendChild(dot);
    host.appendChild(row);
    if (focused === row.dataset.reviewKey) row.focus({ preventScroll: true });
  });
  highlightReviewEvent();
}

function watchReviewEvent(key) {
  const mark = reviewEvents().find(event => reviewEventKey(event) === key);
  if (!mark) return;
  _selectedReviewEvent = key;
  seekTo(Math.max(0, mark.seconds - 10));
  _fx?.selectEvent?.({ key: mark.key, id: mark.id });
  highlightReviewEvent();
  const v = video();
  if (v?.paused) v.play().catch(() => {});
}

// Count of this game's automated markers for an objective. 0 = "empty this game" (the
// objective was tracked but no automated event fired for it — still a lesson).
function markerCountForObjective(objId) {
  return markersForObjective(objId).length;
}

// The CLIPPABLE subset of those markers. The sidecar auto-clipper never clips a fight
// you were NOT in (kind "teamfight-away"), so an away pin is a real marker to step to
// but must not be promised as a clip: an objective tracking only ABSENT_TEAMFIGHT
// would otherwise offer "Auto-clip N fights" and then report "Nothing new to clip".
// Every auto-clip gate/count below uses this; the stepper + tab count keep all markers.
function isClippableMarker(m) {
  return String((m && m.kind) || '') !== 'teamfight-away';
}

function clippableMarkerCountForObjective(objId) {
  return markersForObjective(objId).filter(isClippableMarker).length;
}

function hasObjectiveTie(e) {
  return (Array.isArray(e.objectiveIds) && e.objectiveIds.length > 0) || e.objectiveId != null;
}

// Game-wide count of objective-tied events the auto-clipper WILL clip (drives the
// unscoped "Auto-clip N objective events" panel), so away fights are excluded here too.
function objectiveTiedEventCount() {
  return reviewableEvents().filter((e) => hasObjectiveTie(e) && isClippableMarker(e)).length;
}

function objectiveTitle(objId) {
  const id = Number(objId);
  const o = _objectives.find((x) => Number(x.objectiveId) === id);
  return (o && o.title) ? o.title : 'focused objective';
}

// Does the currently-focused objective track a fight-you-were-in token? Gates
// whether teamfight zones stay loud under the frame. Reads tracksTeamfight (from the
// active-objectives endpoint); falls back to scanning trackedTokens for any token in
// the TEAMFIGHT family (TEAMFIGHT + the verdict tokens) EXCEPT ABSENT_TEAMFIGHT, which
// tracks fights without you and never earns a band. Defaults false when unknown
// (older snapshot) so TF zones dim rather than falsely prioritize.
function objTracksTeamfight(o) {
  if (!o) return false;
  if (typeof o.tracksTeamfight === 'boolean') return o.tracksTeamfight;
  const toks = o.trackedTokens || o.tokens || [];
  return Array.isArray(toks) && toks.some((t) => {
    const tok = String(t).toUpperCase();
    return tok.endsWith('TEAMFIGHT') && tok !== 'ABSENT_TEAMFIGHT';
  });
}

function focusedTracksTeamfight() {
  return objTracksTeamfight(_objectives.find((x) => Number(x.objectiveId) === _focusedObjId));
}

// Objective type → the timeline/chrome token-color family. primary=accent (default),
// mental=teal (win), mini=gold — derived from objective.type, no color column needed.
function objTypeClass(o) {
  if (!o) return 't-primary';
  if (o.isMini || o.type === 'mini') return 't-mini';
  if (o.isMental || o.type === 'mental') return 't-mental';
  return 't-primary';
}

// ── Clip-tool state (in/out points, quality) ────────────────────────────────
// Mirrors the WinUI VodPlayerViewModel clip range: -1 = unset. HasClipRange is a
// range >= 1s. SelectedClipQuality is '' | good | neutral | bad.
let _clipIn = -1;
let _clipOut = -1;
let _clipQuality = '';
let _clipBusy = false;

// ── Seek step ────────────────────────────────────────────────────────────────
// The seek-step model (STEP_CHOICES, current step, the "step Ns" readout, Up/Down
// cycling) now lives entirely in the shared transport core (_T). vodplayer drives it
// via _T.nudgeStep (Up/Down) and _T.seekByStep (◀▶ / Left/Right); the readout is
// rendered by the core through the vp-time ref.

// ── data fetch ──────────────────────────────────────────────────────────────
async function fetchVod() {
  const params = new URLSearchParams(window.location.search);
  const gameId = Number(params.get('gameId') || 0);
  _gameId = gameId;
  const core = await getMedia();
  _core = core;
  if (core && gameId > 0) {
    // The sign-in hint sits above the player, so its state is read alongside the snapshot:
    // render shows it before a resumed view restores its scroll, and it never appears
    // afterwards to push that view down. A local config read; a failure leaves it hidden.
    const signIn = core.invoke('get_auth_status').then((s) => !(s && s.signedIn), () => false);
    // Best-effort and never awaited: the review read adds the KDA to the header and the
    // takeaway to the Journal thread whenever it arrives. The recording never waits on it.
    readReviewSummary(() => core.invoke('get_review', { gameId }), gameId);
    const data = await core.invoke('get_vod', { gameId });
    // Best-effort: active objectives (+ their prompts) feed the objective/prompt pickers.
    try {
      const r = await core.invoke('get_active_objectives');
      _objectives = Array.isArray(r && r.objectives) ? r.objectives : [];
    } catch (_) { _objectives = []; }
    // Best-effort: the auto-clip toggle gates the Auto-clip objectives button.
    try {
      const cfg = await core.invoke('get_config');
      _autoClipEnabled = !!(cfg && cfg.autoClipObjectivesEnabled);
    } catch (_) { _autoClipEnabled = false; }
    try { _narrationOk = await platform.narrationAvailable(); } catch (_) { _narrationOk = false; }
    _signInHint = await signIn;
    return { data, core };
  }
  // Browser preview: use the existing objective cards as well as the VOD sample
  // so the real objective-framed viewer renders here (no playable local video).
  const [res, objectivesRes] = await Promise.all([
    fetch('./sample-vod.json'), fetch('./sample-objectives.json'),
  ]);
  if (!res.ok) throw new Error(`sample-vod.json ${res.status}`);
  if (!objectivesRes.ok) throw new Error(`sample-objectives.json ${objectivesRes.status}`);
  const sampleObjectives = await objectivesRes.json();
  const active = Array.isArray(sampleObjectives.activeObjectives) ? sampleObjectives.activeObjectives : [];
  const focus = Array.isArray(sampleObjectives.focusObjectives) ? sampleObjectives.focusObjectives : [];
  const uniqueObjectives = new Map([...active, ...focus].map(objective => [objective.id, objective]));
  _objectives = [...uniqueObjectives.values()].map(objective => ({ ...objective, objectiveId: objective.id }));
  const data = await res.json();
  readReviewSummary(() => fetch('./sample-review.json').then(r => (r.ok ? r.json() : null)), Number(data.gameId));
  return { data, core: null };
}

// Keep the review read only when it answers for this game, then refresh what shows it.
function readReviewSummary(read, gameId) {
  return Promise.resolve().then(read).then(reply => {
    const subject = reply && reply.subject;
    if (!subject || !(gameId > 0) || Number(subject.gameId) !== gameId) return;
    _reviewSummary = {
      gameId,
      kdaText: String(subject.header?.kdaText || '').trim(),
      takeaway: takeawayText(subject.form),
    };
    if (_vod && Number(_vod.gameId) === gameId) { renderContextDetails(); renderThreadPanel(); }
  }).catch(err => console.warn('[vodplayer] review summary unavailable:', err));
}

// "Victory", "Defeat" or the remake label from the VOD snapshot, as a data-result value.
function vodResult(text) {
  const word = String(text || '').trim().toLowerCase();
  if (!word) return '';
  return resultOf({ win: word === 'victory', isRemake: word !== 'victory' && word !== 'defeat' });
}

// Header details: the result word in its theme color, the queue, the length and the KDA.
function renderContextDetails() {
  const ctx = $('vp-ctx-details');
  if (!ctx || !_vod) return;
  clear(ctx);
  const add = (text, className) => {
    const span = document.createElement('span');
    if (className) span.className = className;
    span.textContent = text;
    ctx.appendChild(span);
    return span;
  };
  if (_vod.resultText) {
    const result = add(_vod.resultText, 'vp-result');
    const tone = vodResult(_vod.resultText);
    if (tone) result.dataset.result = tone;
  }
  if (_vod.gameMode) add(_vod.gameMode);
  if (_vod.isPartial) add('Partial recording').title = 'This recording covers only part of the match.';
  if (Number(_vod.gameDurationSeconds) > 0) add(clock(_vod.gameDurationSeconds), 'vp-ctx-num');
  const kda = _reviewSummary && _reviewSummary.gameId === Number(_vod.gameId) ? _reviewSummary.kdaText : '';
  if (kda) add(kda, 'vp-ctx-num');
}

// Post-game map-state pass finished for a game (shell-outer forwards the sidecar's
// mapStateUpdated SSE into this iframe). If it's THE game on screen, soft-refresh the
// timeline so the fresh jungle-proximity / fog-death markers appear without a reload —
// reloadBookmarks() already re-renders every marker lane and never touches playback.
// gameId 0 is the backfill's broadcast (many games stamped at once): refresh whatever
// game is open; reloadBookmarks() is a no-op without a real game.
function hasLoadedRecording() {
  const v = video();
  return !!(v?.currentSrc || v?.getAttribute('src') || v?.srcObject
    || (_vod?.hasVod && _vod.filePath && $('vp-novod')?.hidden));
}

window.addEventListener('revu:vod-linked', event => {
  const gameId = Number(event.detail?.gameId);
  const shown = _gameId || Number(new URLSearchParams(window.location.search).get('gameId'));
  if (!Number.isSafeInteger(gameId) || gameId <= 0 || gameId !== shown || hasLoadedRecording()) return;
  _linkedVodPending = true;
  return refreshLinkedRecording();
});

async function refreshLinkedRecording() {
  if (_vodInitialLoading || _linkedVodLoading || !_linkedVodPending || !_core || _gameId <= 0) return;
  if (hasLoadedRecording()) { _linkedVodPending = false; return; }
  _linkedVodPending = false;
  _linkedVodLoading = true;
  ++_vodReadVersion; // an older passive metadata response must not undo this link
  const gameId = _gameId, core = _core;
  try {
    await restoreMatchView();
    const data = await core.invoke('get_vod', { gameId });
    if (gameId !== _gameId || core !== _core || Number(data?.gameId) !== gameId || hasLoadedRecording()) return;
    if (!data.hasVod || !data.filePath) return;
    const draft = captureVodViewState();
    render(data, core);
    if (draft) await restoreVodViewState(draft);
    show($('errpanel'), false);
  } catch (error) {
    console.warn('[vodplayer] linked recording refresh failed:', error);
  } finally {
    _linkedVodLoading = false;
    if (_linkedVodPending) void refreshLinkedRecording();
  }
}

window.addEventListener('revu:map-state-updated', (ev) => {
  const gid = Number(ev && ev.detail && ev.detail.gameId);
  if (gid === 0 || (gid > 0 && gid === _gameId)) reloadBookmarks();
});

// v3.11: a timeline correction landed (this panel, the review page's death links,
// or another window). Same gate as above; coalesced 300 ms so a burst of SSE
// events (a nudge stream, a revert) costs one refetch. An event that arrives while
// a refetch is in flight runs one more refetch afterwards. Never touches playback.
let _fxReloadTimer = null;
let _fxReloadBusy = false;
let _fxReloadAgain = false;
window.addEventListener('revu:events-corrected', (ev) => {
  const gid = Number(ev && ev.detail && ev.detail.gameId);
  if (!(gid === 0 || (gid > 0 && gid === _gameId))) return;
  clearTimeout(_fxReloadTimer);
  _fxReloadTimer = setTimeout(async () => {
    if (_fxReloadBusy) { _fxReloadAgain = true; return; }
    _fxReloadBusy = true;
    try {
      do { _fxReloadAgain = false; await reloadBookmarks(); } while (_fxReloadAgain);
    } finally { _fxReloadBusy = false; }
  }, 300);
});

// 3.14: a narration render or transcript changed (shell-outer forwards the sidecar's
// clipNarrationUpdated SSE). Coalesced like corrections; never touches playback, and
// skipped while the studio is saving because the studio reloads itself. Transcript
// progress arrives for the whole transcription, so the reload waits while a field in
// the moments list has focus: re-rendering the rows would wipe a half-typed note
// (notes save on blur) and drop focus onto the page shortcuts.
let _narrationReloadTimer = null;
function momentsFieldInUse() {
  const el = document.activeElement;
  if (!el || !el.closest || !el.closest('#vp-bookmarks')) return false;
  return !!el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}
function scheduleNarrationReload(delay) {
  clearTimeout(_narrationReloadTimer);
  _narrationReloadTimer = setTimeout(() => {
    if (_studio?.state === 'saving') return;
    if (momentsFieldInUse()) { scheduleNarrationReload(1000); return; }
    reloadBookmarks();
  }, delay);
}
window.addEventListener('revu:clip-narration-updated', (ev) => {
  const detail = (ev && ev.detail) || {};
  noteTranscriptProgress(detail);
  if (Number(detail.gameId) !== _gameId || _gameId <= 0) return;
  scheduleNarrationReload(300);
});

// Re-fetch the VOD snapshot after a write and re-render the bookmark/marker UI
// WITHOUT touching the <video> element (so playback position is preserved).
// Manual invalidation — there's no message bus.
async function reloadBookmarks() {
  if (!_core || _gameId <= 0 || _vodInitialLoading || _linkedVodLoading) return;
  const gameId = _gameId, version = ++_vodReadVersion;
  try {
    const data = await _core.invoke('get_vod', { gameId });
    if (gameId !== _gameId || version !== _vodReadVersion) return;
    _vod = data;
    const v = video();
    placeMarkers(_T?.duration || _vod.gameDurationSeconds || 0);
    renderMoments();
    // Marker counts per objective may have changed (a write can add/retag a marker),
    // so refresh the tab-bar counts + the in-objective stepper too.
    renderObjBar();
    renderAutoClipPanel();
    renderMarkerStepper();
  } catch (err) {
    console.error('[vodplayer] reload after write failed:', err);
  }
}

// ── render ──────────────────────────────────────────────────────────────────
// Plain copy only: never show the internal media URL or host details. One message
// covers both a path that cannot be resolved and a video that fails to load.
const VIDEO_LOAD_ERROR = 'This local video could not be opened. It may have moved or be unavailable.';
let _renderCount = 0; // a late answer about an earlier render must not overwrite a newer one

function render(data, core) {
  const rendered = ++_renderCount;
  _vod = data;
  if (Number.isSafeInteger(Number(data.gameId)) && Number(data.gameId) > 0) _gameId = Number(data.gameId);
  _matchNav.setGame(Number(data.gameId || _gameId || 0));
  _T?.setTimeOrigin(data.gameTimeAtVideoStart || 0);
  const champ = data.championName || 'Game';
  const matchup = data.enemyChampion ? `${champ} vs ${data.enemyChampion}` : champ;
  $('vp-title').textContent = matchup;
  const statusB = document.querySelector('#statusline b');
  statusB.textContent = [data.resultText, data.gameMode, data.datePlayed].filter(Boolean).join(' · ');
  // Placed before either path restores a resumed view (see fetchVod).
  if (_signInHint !== null) show($('vp-signin-hint'), _signInHint);

  if (!data.hasVod || !data.filePath) {
    show($('vp-novod'), true);
    show($('vp-wrap'), false);
    // Still offer the way OUT: the review page routes death/clip jumps here
    // expecting a no-recording state, so link back to this game's review
    // instead of stranding the user on a cul-de-sac.
    const back = $('vp-novod-review');
    if (back) {
      const gid = Number(data.gameId || _gameId || 0);
      if (gid > 0) {
        const href = `review.html?gameId=${encodeURIComponent(gid)}`;
        back.setAttribute('href', href);
        back.onclick = event => { event.preventDefault(); _matchNav.navigate(href); };
      }
      show(back, gid > 0);
    }
    // A live link stays visible (and stoppable) even when the recording is gone.
    _vodShare?.check(core ? data : null);
    _aiClips?.check(0);
    restoreMatchView();
    return;
  }
  show($('vp-novod'), false);
  show($('vp-wrap'), true);
  $('vp-stage-note').textContent = '';

  // Context line takes over from the loading statusline (the old eyebrow/hero are gone).
  show($('statusline'), false);
  show($('vp-context'), true);
  renderContextDetails();

  // OPEN REVIEW → the structured review for this game (this nav IS wired). Now a link
  // in the context line (was the big primary card). Keep both href + onclick robust.
  const openBtn = $('vp-open-review');
  if (openBtn) {
    const gid = data.gameId;
    const href = gid ? `review.html?gameId=${encodeURIComponent(gid)}` : 'review.html';
    openBtn.setAttribute('href', href);
    openBtn.onclick = (e) => { e.preventDefault(); _matchNav.navigate(href); };
  }

  // Establish the objective frame BEFORE first paint: pick the focused objective and
  // decide framed vs. the zero-objective full-game fallback.
  initObjectiveFrame();

  // Populate the timeline + moments + tools FIRST, off the snapshot, so the event
  // timeline (coded bars) and moments render even before (or without) a playable
  // video. onMeta re-places markers with the real duration once it loads.
  populateObjectivePicker();
  renderObjBar();
  renderAutoClipPanel();
  placeMarkers(_vod.gameDurationSeconds || 0);
  renderMoments();
  renderMarkerStepper();
  renderClipState();
  // P-027: honor the &clip=<evidenceId> deep-link the review page's clip cards
  // build — surface the right Moments lane, scroll to the row, flash it.
  applyClipDeepLink();
  // Never awaited: the share status reads the proxy, and the player never waits on it.
  _vodShare?.check(core ? data : null);
  _aiClips?.check(core ? Number(data.gameId || _gameId) : 0);
  // Drafts and controls are usable before a recording finishes loading. Restore
  // them now; metadata only applies the pending media position afterwards.
  restoreMatchView();

  // The key step: convert the absolute file path → an asset URL the webview can
  // stream (with range requests, so seeking works).
  const v = video();
  const assetUrl = resolveAssetUrl(core, data.filePath);
  if (!assetUrl) {
    // Speed up (Settings > Recording) holds the file while it rewrites it: say so in the
    // player, where the user is looking, and not as a load error below the timeline.
    void speedUpHoldsRecording(core, Number(data.gameId)).then(held => {
      if (rendered !== _renderCount) return;
      if (held) $('vp-stage-note').textContent = SPEED_UP_HELD;
      else renderError(new Error(VIDEO_LOAD_ERROR));
    });
    restoreMatchView();
    return;
  }
  // The transport core (_T) owns the per-video listeners that drive the play/pause
  // + mute icons, click-to-toggle, and the time readout + seek-fill + playhead
  // (via the refs handed to createTransport in boot()). Its load() replaces any
  // earlier load's error listener, so a linked-recording refresh never stacks them.
  // The page adds only onMeta (timeline markers + the ?t= deep-link); a repeated
  // add of the same listener is ignored. No seek and no autoplay on metadata.
  v.addEventListener('loadedmetadata', onMeta, { once: true });
  _T.load(assetUrl, { startSeconds: null, gameTimeAtVideoStart: data.gameTimeAtVideoStart || 0, autoplay: false,
    onError: () => {
      console.warn('[vodplayer] recording failed to load, media error', v.error ? v.error.code : '?');
      renderError(new Error(VIDEO_LOAD_ERROR));
      restoreMatchView();
    } });
}

// (resolveAssetUrl now lives in ./vodtransport.js — imported above — and is shared
// byte-for-byte with the Patterns inline player.)

function onMeta() {
  const v = video();
  const dur = _T?.duration || _vod.gameDurationSeconds || 0;
  // The mono time readout + seek-fill + playhead are owned by the transport core
  // (its timeupdate listener, wired in boot() via the seekFillEl/playheadEl/timeEl
  // refs); refresh the readout once here so the right duration shows immediately.
  if (_T) _T.refreshReadout();
  placeMarkers(dur);
  // Reposition any clip In/Out markers now the real duration is known (they were
  // % of a possibly-stale fallback duration before metadata loaded).
  renderClipOverlay();
  // A ?t=SECONDS param (from a pattern moment / bookmark) jumps straight there.
  // t=0 is a real target (a moment at the game start), so key on presence.
  const tRaw = new URLSearchParams(window.location.search).get('t');
  const t = tRaw == null || tRaw.trim() === '' ? NaN : Number(tRaw);
  if (Number.isFinite(t) && t >= 0) { if (_T) _T.seekTo(t); v.play().catch(() => {}); }
  restoreMatchView().then(applyPendingMediaTime);
}


// ── OBJECTIVE FRAMING ─────────────────────────────────────────────────────────
// Decide the initial focused objective + whether we frame at all. Framed when ≥1
// active objective. Pick: highest-priority objective WITH markers this game, else
// the first objective with markers, else the first active objective. When zero
// objectives, _framed=false → full-game fallback + nudge banner.
function initObjectiveFrame() {
  if (!_objectives.length) {
    _framed = false; _focusedObjId = null;
    const nudge = $('vp-nudge');
    if (nudge && !nudge.dataset.dismissed) show(nudge, true);
    show($('vp-objbar'), false);
    return;
  }
  _framed = true;
  show($('vp-nudge'), false);
  const withMarks = _objectives.filter((o) => markerCountForObjective(o.objectiveId) > 0);
  const pool = withMarks.length ? withMarks : _objectives;
  const priority = pool.find((o) => o.isPriority) || pool[0];
  _focusedObjId = priority != null ? Number(priority.objectiveId) : null;
}

// Compact native selectors keep the objective frame visible while the event list
// carries the review actions. Rebuilding counts preserves keyboard focus.
function renderObjBar() {
  const bar = $('vp-objbar');
  show($('vp-objective-heading'), _framed);
  if (!bar) return;
  if (!_framed) { show(bar, false); clear(bar); return; }
  const focusedId = document.activeElement?.closest?.('.vp-objtab')?.dataset.objId;
  show(bar, true);
  clear(bar);
  for (const o of _objectives) {
    const id = Number(o.objectiveId);
    const count = markerCountForObjective(id);
    const active = id === _focusedObjId;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = `vp-objtab ui-row ${objTypeClass(o)}` + (active ? ' is-active' : '') + (count === 0 ? ' is-empty' : '');
    tab.dataset.objId = String(id);
    tab.setAttribute('aria-pressed', String(active));
    const typeLabel = objectiveTypeLabel(o) || 'Gameplay skill';
    const phase = objectivePhaseLabel(o.phaseLabel);
    const top = document.createElement('span');
    top.className = 'vp-objtab-top';
    const typeEl = document.createElement('span');
    typeEl.className = 'vp-objtab-type';
    typeEl.textContent = phase ? `${typeLabel} · ${phase}` : typeLabel;
    const countEl = document.createElement('span');
    countEl.className = 'vp-objtab-count';
    countEl.textContent = `${count} ${count === 1 ? 'event' : 'events'}`;
    top.appendChild(typeEl); top.appendChild(countEl);
    tab.appendChild(top);
    const nameEl = document.createElement('span');
    nameEl.className = 'vp-objtab-name';
    nameEl.textContent = o.title || '(untitled objective)';
    tab.appendChild(nameEl);
    bar.appendChild(tab);
    if (focusedId === tab.dataset.objId) tab.focus({ preventScroll: true });
  }
}

function renderAutoClipPanel() {
  if (_fx) _fx.renderPanel();
  const host = $('vp-autoclip-tools');
  const btn = $('vp-autoclip-btn');
  const meta = $('vp-autoclip-meta');
  if (!host || !btn) return;

  const hasRecording = !!(_vod && _vod.hasVod && _vod.filePath);
  show(host, hasRecording);
  if (!hasRecording) return;

  const scoped = _framed && _focusedObjId != null;
  const objId = scoped ? Number(_focusedObjId) : null;
  // Clippable markers only: away fights are never clipped by the sidecar.
  const count = scoped ? clippableMarkerCountForObjective(objId) : objectiveTiedEventCount();
  const eventWord = count === 1 ? 'event' : 'events';
  const title = scoped ? objectiveTitle(objId) : '';

  btn.dataset.objId = objId != null ? String(objId) : '';
  btn.disabled = true;

  let label = 'Auto-clip objective events';
  let detail = '';
  let isErr = false;

  if (!_autoClipEnabled) {
    label = 'Auto-clip off in Settings';
    detail = 'Turn on Auto-clip objective events in Settings to batch-save clips.';
  } else if (count <= 0) {
    label = 'No objective events to auto-clip';
    detail = scoped
      ? `The focused objective (${title}) has no tied timeline events in this game.`
      : 'No objective-tied timeline events were detected for this game.';
  } else if (_autoClipBusy) {
    label = 'Auto-clipping...';
    detail = _autoClipHintMsg || (scoped
      ? `Saving clips for ${title}.`
      : 'Saving clips for all objective-tied events.');
    isErr = _autoClipHintErr;
  } else {
    btn.disabled = false;
    label = scoped
      ? `Auto-clip ${count} focused ${eventWord}`
      : `Auto-clip ${count} objective ${eventWord}`;
    detail = scoped
      ? `Clips events tied to ${title}.`
      : 'Clips every objective-tied event in this game.';
  }

  if (_autoClipHintMsg && !_autoClipBusy) {
    detail = _autoClipHintMsg;
    isErr = _autoClipHintErr;
  }

  btn.textContent = label;
  if (meta) {
    meta.textContent = detail;
    meta.classList.toggle('err', isErr);
    show(meta, !!detail);
  }
}

// Switch the focused objective. Reframes the timeline + moments + marker stepper
// IN PLACE — no video reload, so playback position is preserved (mirrors the
// reloadBookmarks philosophy). No writes; pure client-side re-render.
function setFocusedObjective(objId) {
  if (!_framed || objId == null) return;
  const id = Number(objId);
  if (id === _focusedObjId || !_objectives.some(o => Number(o.objectiveId) === id)) return;
  _focusedObjId = id;
  _selectedReviewEvent = '';
  _autoClipHintMsg = ''; _autoClipHintErr = false; // clear stale auto-clip status from the prior objective
  const v = video();
  renderObjBar();
  renderAutoClipPanel();
  placeMarkers(_T?.duration || _vod.gameDurationSeconds || 0);
  renderMoments();
  renderMarkerStepper();
  // Keep the Quick Bookmark + Clip pickers tracking the frame so the next bookmark/clip
  // ties to the objective now in focus. populateObjectivePicker() skips whichever picker
  // the user has overridden, so this never clobbers a deliberate pick.
  populateObjectivePicker();
  _aiClips?.refresh();
}

// The 1-based ordinal of the marker nearest the current playhead (the one the user
// is "on" or just passed). Position-aware so the readout tracks where you ARE as the
// video scrubs, not a stale click index — that off-by-one was bug #2.
function currentMarkerOrdinal(marks) {
  if (!marks.length) return 0;
  const v = video();
  const t = _T?.currentTime || 0;
  // The last marker at/<= the playhead (with a small tolerance), else the first one.
  let idx = -1;
  for (let i = 0; i < marks.length; i++) { if (marks[i].seconds <= t + 0.25) idx = i; else break; }
  return (idx < 0 ? 0 : idx) + 1;
}

// In-objective marker stepper: ◀ ▶ jump between THIS objective's markers (distinct
// from the tab bar that switches objectives — two nav levels). Hidden when unframed
// or when the focused objective has no markers this game. The "i / N" readout is
// derived from the PLAYHEAD each render, so it stays honest as the video scrubs.
function renderMarkerStepper() {
  const wrap = $('vp-mkstep');
  if (!wrap) return;
  const marks = _framed ? markersForObjective(_focusedObjId) : [];
  if (!marks.length) { show(wrap, false); return; }
  show(wrap, true);
  const ord = currentMarkerOrdinal(marks);
  const cnt = $('vp-mk-count');
  if (cnt) cnt.innerHTML = `marker <b>${ord}</b> / ${marks.length}`;
  const v = video();
  const t = _T?.currentTime || 0;
  const prev = $('vp-mk-prev'); const next = $('vp-mk-next');
  // Disable based on whether a marker exists strictly before / after the playhead.
  if (prev) prev.disabled = !marks.some((m) => m.seconds < t - 0.25);
  if (next) next.disabled = !marks.some((m) => m.seconds > t + 0.25);
}

// Step to the next (delta +1) or previous (delta -1) marker RELATIVE TO THE PLAYHEAD,
// not a stored index. ▶ = first marker after the current time, ◀ = first before. This
// fixes the off-by-one where ▶ from the start jumped to the 2nd marker (bug #2).
function stepMarker(delta) {
  const marks = markersForObjective(_focusedObjId);
  if (!marks.length) return;
  const v = video();
  const t = _T?.currentTime || 0;
  let target = null;
  if (delta > 0) {
    target = marks.find((m) => m.seconds > t + 0.25);          // first strictly after
  } else {
    for (const m of marks) { if (m.seconds < t - 0.25) target = m; else break; } // last before
  }
  if (target && _T) {
    _selectedReviewEvent = reviewEventKey(target);
    highlightReviewEvent();
    _T.seekTo(target.seconds);
    if (v && v.paused) v.play().catch(() => {});
  }
  renderMarkerStepper();
}

// Markers on the EVENT TIMELINE. Two layers:
//  1. Live game events (kills/deaths/objectives) rendered as the original Revu
//     "3-letter code + bar" markers: a vertical bar at the event time topped with
//     its shortLabel (KIL/DTH/DRG/…), colored win/loss/gold/neutral via the
//     server-supplied kind + colorHex. Click-to-seek.
//  2. Bookmark markers (clip = gold, plain = accent) below the track so saved
//     moments stay visible. Click-to-seek.
// When FRAMED, only events tied to the focused objective render loud (the objective
// lane); every other event dims to a faint clickable tick (evbar-dim).
function placeMarkers(dur) {
  const host = $('vp-markers');
  clear(host);
  renderTimelineAxis(dur);
  // Tone -> event types drawn in color, for the legend. Dim ticks stay out of it.
  const legend = new Map();
  const noteLegend = (tone, type) => {
    if (!legend.has(tone)) legend.set(tone, new Set());
    if (type) legend.get(tone).add(String(type).toUpperCase());
  };
  if (!dur) { renderTimelineLegend(legend); return; }

  const pctOf = (s) => Math.max(0, Math.min(100, (s / dur) * 100));

  // 0. Teamfight zones — clusters of combat events drawn as a soft band so the user
  //    can SEE where fights happened. These are WHOLE-GAME context, not tied to a
  //    specific objective — so when FRAMED they must respect the frame: stay loud
  //    ONLY if the focused objective actually tracks TEAMFIGHT, otherwise dim like
  //    every other non-focused element. (Bug: a 0-marker objective showed loud TF
  //    bands, making teamfighting look prioritized when it wasn't tracked at all.)
  const tfFocused = !_framed || focusedTracksTeamfight();
  // v3.11: the snapshot appends ghost entries (removed === true, id 0) for events the
  // user removed; they are drawn ONLY by appendGhosts() below and never band or bar.
  const liveEvents = (_vod.gameEvents || []).filter((e) => e.removed !== true);
  for (const tf of teamfightZones(liveEvents)) {
    const band = document.createElement('span');
    band.className = 'evtf' + (tfFocused ? '' : ' evtf-dim');
    band.dataset.tone = 'fight';
    if (tfFocused) noteLegend('fight', 'TEAMFIGHT');
    band.style.left = `${pctOf(tf.startS)}%`;
    band.style.width = `${Math.max(0.8, pctOf(tf.endS) - pctOf(tf.startS))}%`;
    // A stored fight carries the numbers at your commitment ("3v2") and counts kills;
    // a synthetic cluster keeps the event count.
    band.title = tf.numbers
      ? `Teamfight ${tf.numbers} ${clock(tf.startS)} to ${clock(tf.endS)} · ${tf.count} kill${tf.count === 1 ? '' : 's'}`
      : `Teamfight ${clock(tf.startS)} to ${clock(tf.endS)} · ${tf.count} events`;
    // The band is the soft BACKDROP spanning the fight. The labeled "TF" pin is now a
    // real synthetic TEAMFIGHT event (rendered in the events pass below) so it's
    // countable/steppable/clickable; the band no longer draws its own TF text, which
    // would double up with that pin. The faint band still shows WHERE the fight spans.
    host.appendChild(band);
  }

  // 1. Live events → coded bars with importance-tiered HEIGHTS so the timeline
  //    reads at a glance: major objectives (Baron/Dragon/Herald/Tower/Inhibitor)
  //    are tall, kills/deaths medium, everything else short. The tiering also
  //    spreads the code labels onto different rows so they collide less. A final
  //    anti-overlap pass hides a label when it would sit too close to the last
  //    shown label IN THE SAME TIER (kept reachable via the bar's hover/title).
  const events = liveEvents
    .slice()
    .sort((a, b) => (a.gameTimeSeconds || 0) - (b.gameTimeSeconds || 0));

  // Track the last label x-position per COLLISION BUCKET so near-duplicates drop their
  // label. A bucket is a label ROW: .evbar-code hangs at bottom:calc(var(--evh) + 4px),
  // so tiers sharing a bar height share a row. 'fight' (--evh:34px, same as 'major')
  // therefore collides in the major bucket; giving it its own bucket let a "3v2" and a
  // "DRG" a few pixels apart both draw, overprinting each other.
  const labelBucket = (tier) => (tier === 'fight' ? 'major' : tier);
  const lastLabelPctByBucket = { objective: -99, major: -99, medium: -99, summoner: -99, trade: -99, recall: -99, minor: -99 };
  // The tier that wrote the last label in each bucket (decides the fight-vs-fight gap).
  const lastLabelTierByBucket = {};
  // Wider than a bare code's width so labels get real breathing room and the
  // timeline never turns into a wall of text (the dense-text complaint).
  const MIN_LABEL_GAP_PCT = 5.5;
  // Fights cluster around objectives and their "3v2" numbers are the whole point, so
  // a fight following ANOTHER FIGHT keeps a tighter gap. A fight following an
  // objective code (or vice versa) keeps the full gap: they share a label row.
  const FIGHT_LABEL_GAP_PCT = 2.5;
  // Objective-tied labels reserve a wider exclusion so neighboring NON-objective
  // labels yield around them (objective takes priority + no overlap).
  const OBJ_RESERVE_PCT = 4.0;
  // x-positions where an objective marker reserved space; non-objective labels
  // within OBJ_RESERVE_PCT of any of these are suppressed so the objective wins.
  const objectiveLabelXs = [];
  // Focused labels always show. Two that would touch take two rows instead: the later
  // one rises to a second row (evbar-code-alt), so neither code prints over the other.
  const FOCUS_LABEL_GAP_PCT = 3.5;
  const focusRowX = [-99, -99];

  // What counts as "focused" (loud) depends on framing:
  //  • FRAMED → an event is loud when the FOCUSED objective is among the objectives
  //    that track its token (objectiveIds — a list, because a shared token like DEATH
  //    or SPELL_FLASH can be tracked by several objectives at once). Falls back to the
  //    single objectiveId for older snapshots. Everything else dims to a tick.
  //  • UNFRAMED (zero objectives) → original behavior: any objective-tied event loud.
  const matchesFocus = (e) => Array.isArray(e.objectiveIds)
    ? e.objectiveIds.some((id) => Number(id) === _focusedObjId)
    : (e.objectiveId != null && Number(e.objectiveId) === _focusedObjId);
  const isFocused = (e) => _framed ? matchesFocus(e) : (e.objectiveId != null);

  // TWO-PASS placement so FOCUSED events take priority: focused first (they always
  // render their label + reserve their slot), the rest second (they yield + dim).
  const ordered = events.filter(isFocused).concat(events.filter((e) => !isFocused(e)));

  for (const e of ordered) {
    // Always a SHORT code on the track — never a long raw label. Even if the
    // server sends a verbose shortLabel for a new event type, clamp it so it
    // can't sprawl across the timeline (the "Lower Drag Objective Contest" leak).
    const code = shortCode(e.shortLabel || deriveShortLabel(e.eventType, e.label));
    const kind = e.kind || 'neutral';
    const focused = isFocused(e);
    // FRAMED + not focused → a faint dim tick (still clickable, code on hover).
    const dimmed = _framed && !focused;
    // Focused events ride a dedicated 'objective' lane (tall, own row, distinct ring).
    const tier = focused ? 'objective' : eventTier(e.eventType, e.label, e.kind);
    const leftPct = pctOf(e.gameTimeSeconds);

    const bar = document.createElement('span');
    // Focused events ride the objective lane (its own color + height), so DON'T also
    // stamp the per-kind class. Dimmed events get the faint tick. Otherwise (unframed
    // untied) the per-kind color + tier height as before.
    bar.className = focused
      ? 'evbar evbar-objective'
      : dimmed
        ? 'evbar evbar-dim'
        : `evbar evbar-${kind} evbar-${tier}`;
    bar.style.left = `${leftPct}%`;
    // Every drawn bar carries its meaning tone; CSS maps it to the theme's event color.
    // Focused bars stand out by height and their cap, not by a second palette. Dim
    // ticks stay neutral.
    if (!dimmed) {
      bar.dataset.tone = eventTone(e);
      noteLegend(bar.dataset.tone, e.eventType);
    }
    bar.style.pointerEvents = 'auto';
    bar.style.cursor = 'pointer';
    const objSuffix = e.objectiveId != null && e.objectiveTitle ? ` · ◎ ${e.objectiveTitle}` : '';
    bar.title = `${e.timeLabel} ${e.label}${e.summary ? ' · ' + e.summary : ''}${objSuffix}`.trim();
    bar.dataset.action = 'jump';
    bar.dataset.seconds = String(e.gameTimeSeconds);
    // Correction identity + state (event key, anchor, fixed/added rings, selection).
    if (_fx) _fx.decorateBar(bar, e);

    // Label policy. Focused events ALWAYS label (never suppressed) and reserve a
    // slot. Dimmed ticks NEVER show a static label (code on hover only — that's the
    // point of dimming). Unframed untied events label when clear of their tier
    // neighbor AND clear of every focused reservation.
    const labellessTier = tier === 'minor' || tier === 'recall';
    const bucket = labelBucket(tier);
    let showLabel, focusRow = 0;
    if (focused) {
      showLabel = true;
      objectiveLabelXs.push(leftPct);
      // The base row when clear, else whichever row's last label is farther away.
      if (leftPct - focusRowX[0] < FOCUS_LABEL_GAP_PCT && focusRowX[1] <= focusRowX[0]) focusRow = 1;
      focusRowX[focusRow] = leftPct;
    } else if (dimmed) {
      showLabel = false;
    } else {
      // Read AND write the shared bucket (fight → major) so labels on one row never
      // stack; the tight fight gap applies only when the row's last label was a fight.
      const fightAfterFight = tier === 'fight' && lastLabelTierByBucket[bucket] === 'fight';
      const gapPct = fightAfterFight ? FIGHT_LABEL_GAP_PCT : MIN_LABEL_GAP_PCT;
      const clearOfTier = leftPct - lastLabelPctByBucket[bucket] >= gapPct;
      const clearOfObjective = objectiveLabelXs.every((x) => Math.abs(leftPct - x) >= OBJ_RESERVE_PCT);
      showLabel = !labellessTier && clearOfTier && clearOfObjective;
    }
    if (showLabel) {
      const lbl = document.createElement('span');
      lbl.className = 'evbar-code';
      lbl.textContent = code;
      if (focusRow === 1) lbl.classList.add('evbar-code-alt');
      bar.appendChild(lbl);
      lastLabelPctByBucket[bucket] = leftPct;
      lastLabelTierByBucket[bucket] = tier;
    } else {
      // Keep the code available on hover even when the static label is suppressed.
      bar.classList.add('evbar-nolabel');
      bar.dataset.code = code;
    }

    host.appendChild(bar);
  }
  // 1b. Ghost bars for events the user removed (dashed, label-less, restorable).
  if (_fx) _fx.appendGhosts(host, pctOf);

  // 2. Bookmarks (clip → gold, plain → accent) as small markers under the track.
  for (const b of (_vod.bookmarks || [])) {
    const m = document.createElement('span');
    m.className = 'ev ev-bm' + (b.hasClip ? ' ev-clip' : '');
    m.style.left = `${pctOf(b.gameTimeSeconds)}%`;
    m.style.pointerEvents = 'auto';
    m.style.cursor = 'pointer';
    m.title = `${b.timeLabel} ${b.note || ''}`.trim();
    m.dataset.action = 'jump';
    m.dataset.seconds = String(b.gameTimeSeconds);
    m.dataset.tone = b.hasClip ? 'clip' : 'note';
    noteLegend(m.dataset.tone);
    host.appendChild(m);
  }
  renderTimelineLegend(legend);
}

// Game-clock ticks inside the scalable content, so they zoom and pan with the events.
function renderTimelineAxis(dur) {
  const axis = $('vp-tl-axis');
  if (!axis) return;
  clear(axis);
  if (!(dur > 0)) return;
  const step = dur >= 20 * 60 ? 600 : 300;
  for (let s = 0; s <= dur; s += step) {
    const pct = (s / dur) * 100;
    const tick = document.createElement('span');
    tick.className = 'vp-tl-tick' + (s === 0 ? ' is-start' : pct > 97 ? ' is-end' : '');
    tick.style.left = `${pct}%`;
    tick.textContent = clock(s);
    axis.appendChild(tick);
  }
}

// The legend names only the colors this timeline draws, in a fixed order.
const LEGEND_TONES = ['kill', 'assist', 'death', 'dragon', 'void', 'structure', 'fight', 'trade', 'summoner',
  'proximity', 'loss', 'win', 'recall', 'away', 'neutral', 'clip', 'note'];
function legendLabel(tone, types) {
  const has = type => types.has(type);
  switch (tone) {
    case 'kill': return 'Kill';
    case 'assist': return 'Assist';
    case 'death': return 'Death';
    case 'dragon': return 'Dragon';
    case 'void': return has('BARON') && has('HERALD') ? 'Baron, Herald' : has('HERALD') ? 'Herald' : 'Baron';
    case 'structure': return has('TURRET') || has('INHIBITOR') ? 'Tower' : 'Other';
    case 'fight': return 'Fight';
    case 'trade': return 'Trade';
    case 'summoner': return 'Summoner';
    case 'proximity': return 'Jungler near';
    case 'loss': return has('JUNGLE_PROXIMITY') ? 'Enemy jungler' : 'Other';
    case 'win': return has('JUNGLE_PROXIMITY') ? 'Ally jungler' : 'Other';
    case 'recall': return 'Recall';
    case 'away': return 'Fight without you';
    case 'clip': return 'Clip';
    case 'note': return 'Note';
    default: return 'Other';
  }
}
function renderTimelineLegend(legend) {
  const host = $('vp-tl-sub');
  if (!host) return;
  clear(host);
  const shown = new Set();
  for (const tone of LEGEND_TONES) {
    if (!legend.has(tone)) continue;
    const label = legendLabel(tone, legend.get(tone));
    if (shown.has(label)) continue;
    shown.add(label);
    const item = document.createElement('span');
    item.className = 'vp-legend-item';
    item.dataset.tone = tone;
    item.textContent = label;
    host.appendChild(item);
  }
}

// Importance tier for an event → drives the bar height + label policy. Major =
// map objectives (decisive), fight = a teamfight you were in (as tall as major, so its
// "3v2" label shares the major row and placeMarkers collides it there), medium =
// kills/deaths (player-relevant), summoner = flash/summoner casts (always labeled so
// the user can spot spell usage), minor = everything else, including a fight you
// were NOT in (kind "teamfight-away": a dim, label-less pin). Keeps the busiest
// timelines readable.
function eventTier(eventType, label, kind) {
  if (String(kind || '') === 'teamfight-away') return 'minor';
  const t = String(eventType || label || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (/TEAMFIGHT/.test(t)) return 'fight';
  if (/BARON|DRAGON|ELDER|HERALD|RIFT|TOWER|TURRET|INHIB|NEXUS|ACE|OBJECTIVE|CONTEST/.test(t)) return 'major';
  if (/KILL|DEATH|MULTIKILL|FIRSTBLOOD|PENTA|QUADRA|TRIPLE|DOUBLE|GANK|JUNGLEGANK|SKIRMISH/.test(t)) return 'medium';
  if (/FLASH|SUMMONER|SPELL|IGNITE|TELEPORT|SMITE|EXHAUST|HEAL|BARRIER|CLEANSE|GHOST/.test(t)) return 'summoner';
  if (/RECALL|BACK/.test(t)) return 'recall';
  if (/TRADE/.test(t)) return 'trade';
  return 'minor';
}

// Derive teamfight zones from the event stream, as { startS, endS, count, numbers }.
//  1. Stored fights YOU were in (a post-game TEAMFIGHT row: e.teamfight.stored with
//     self "in") are authoritative: the zone is the fight's own window, count = its
//     kills, numbers = the count at your commitment ("3v2"). Fights without you
//     (self "away") never draw a band; they stay a dim pin.
//  2. Today's combat clustering (kills/deaths/assists/multikills/first-blood where
//     consecutive events are within GAP seconds and the cluster holds at least
//     MIN_EVENTS) fills in fights the server has not stamped yet. A cluster that
//     overlaps a stored own fight (GAP pad either side) is dropped so no fight ever
//     gets two bands. Synthetic zones carry numbers "".
function teamfightZones(events) {
  const GAP = 14;        // seconds between consecutive combat events to stay one fight
  const MIN_EVENTS = 3;  // a fight needs at least this many combat events
  const stored = [];
  for (const e of events) {
    const tf = e && e.teamfight;
    if (!tf || String(e.eventType || '').toUpperCase() !== 'TEAMFIGHT') continue;
    if (!tf.stored || tf.self !== 'in') continue;
    const startS = Math.max(0, Number(tf.startSeconds) || 0);
    const endS = Math.max(startS, Number(tf.endSeconds) || 0);
    stored.push({ startS, endS, count: Number(tf.kills) || 0, numbers: String(tf.numbers || '') });
  }
  const overlapsStored = (a, b) => stored.some((z) => a <= z.endS + GAP && b >= z.startS - GAP);
  const combat = events
    .filter((e) => /KILL|DEATH|ASSIST|MULTI|FIRST/.test(String(e.eventType || e.label || '').toUpperCase()))
    .map((e) => e.gameTimeSeconds || 0)
    .filter((s) => s > 0)
    .sort((a, b) => a - b);
  const zones = stored.slice();
  let cluster = [];
  const flush = () => {
    if (cluster.length >= MIN_EVENTS) {
      const startS = cluster[0];
      const endS = cluster[cluster.length - 1];
      if (!overlapsStored(startS, endS)) zones.push({ startS, endS, count: cluster.length, numbers: '' });
    }
    cluster = [];
  };
  for (const s of combat) {
    if (cluster.length === 0 || s - cluster[cluster.length - 1] <= GAP) {
      cluster.push(s);
    } else {
      flush();
      cluster.push(s);
    }
  }
  flush();
  return zones.sort((a, b) => a.startS - b.startS);
}

// Clamp any label to a compact track code: strip to letters/digits, upper-case,
// keep it short so the timeline stays legible no matter what the server sends.
// Multi-word labels collapse to an acronym of their initials (e.g.
// "Lower Drag Objective Contest" → "LDOC", then trimmed to 4).
function shortCode(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'EVT';
  // Teamfight numbers ("3v2") keep their lowercase v: "3V2" would read as a code.
  if (/^\d+v\d+$/.test(s)) return s;
  // Already a tidy code (<= 5 chars, no spaces): use as-is, upper-cased.
  if (!/\s/.test(s) && s.length <= 5) return s.toUpperCase();
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    return words.map((w) => w[0]).join('').toUpperCase().slice(0, 4);
  }
  return s.replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase() || 'EVT';
}

// Fallback 3-letter code when the server didn't supply shortLabel (older
// snapshots). Maps the common event types to the original Revu codes.
function deriveShortLabel(eventType, label) {
  const t = String(eventType || label || '').toUpperCase();
  const map = {
    KILL: 'KIL', DEATH: 'DTH', ASSIST: 'AST', MULTIKILL: 'MTK',
    DRAGON: 'DRG', BARON: 'BAR', HERALD: 'HLD', RIFTHERALD: 'HLD',
    TOWER: 'TWR', TURRET: 'TWR', INHIBITOR: 'INH', ELDER: 'ELD',
    FIRSTBLOOD: 'FB', ACE: 'ACE', GANK: 'GNK', WARD: 'WRD', RECALL: 'RCL',
    FLASH: 'FLS', SUMMONERSPELL: 'SUM', LEVELUP: 'LVL',
    TRADE: 'TRD', SHORT_TRADE: 'STR', EXTENDED_TRADE: 'XTR',
    JUNGLE_GANK: 'GNK', JUNGLE_PROXIMITY: 'JPX',
    TEAMFIGHT: 'TF', OUTNUMBERED_TEAMFIGHT: 'OTF', EVEN_TEAMFIGHT: 'ETF',
    NUMBERS_UP_TEAMFIGHT: 'UTF', ABSENT_TEAMFIGHT: 'ATF',
  };
  if (map[t]) return map[t];
  // Generic: first three letters of the type, upper-cased.
  return (t.replace(/[^A-Z]/g, '').slice(0, 3) || 'EVT');
}

// Current right-panel filter: 'auto' | 'clips' | 'bm'.
let _bmFilter = 'auto';

// Build the three 'Moments to Review' lanes from the snapshot:
//   auto  → evidence inbox auto-detected moments (timeline_region)
//   clips → saved clips (evidence rows with a clip)
//   bm    → plain bookmarks (no clip) from the bookmarks list
// Falls back gracefully when a lane is empty (older snapshots without evidence
// still render bookmarks/clips from the bookmarks list).
function momentLanes() {
  const v = _vod || {};
  let auto = (v.autoMoments || []).map((m) => normMoment(m, 'Auto moment'));
  // Saved clips: the evidence-inbox clip rows PLUS any bookmark-backed clip that has
  // no evidence row of its own. A clip saved as a bookmark-with-clip (e.g. via Quick
  // Bookmark, or before an evidence row was minted) would otherwise be invisible the
  // moment ANY evidence clip exists — the old `if (clips.length === 0)` fallback only
  // showed bookmark clips when there were zero evidence clips, silently dropping the
  // odd one out. Merge instead, de-duped on the underlying bookmark id so a clip with
  // both an evidence row and a bookmark row isn't listed twice.
  let clips = (v.savedClips || []).map((m) => normMoment(m, 'Saved clip'));
  const evidenceBmIds = new Set(
    clips.map((c) => c.shareBookmarkId).filter((id) => id)
  );
  const bookmarkClips = (v.bookmarks || [])
    .filter((b) => b.hasClip && !evidenceBmIds.has(b.id))
    .map((b) => normBookmark(b, true));
  clips = clips.concat(bookmarkClips);
  // Bookmarks lane = plain (non-clip) bookmarks.
  let bm = (v.bookmarks || []).filter((b) => !b.hasClip).map((b) => normBookmark(b, false));
  // FRAMED → scope every lane to the focused objective, BUT keep UNTAGGED moments
  // (objectiveId == null) visible in every frame. A clip/bookmark the user saved is a
  // real moment regardless of whether it happens to be tagged to the objective now in
  // focus; hiding an untagged clip just because you're framed is the "my clips don't
  // show" bug (P-034). Only moments tagged to a DIFFERENT objective are scoped out.
  // Unframed (zero objectives) shows everything, as before.
  if (_framed && _focusedObjId != null) {
    const inFrame = (m) => m.objectiveId == null || Number(m.objectiveId) === _focusedObjId;
    auto = auto.filter(inFrame);
    clips = clips.filter(inFrame);
    bm = bm.filter(inFrame);
  }
  // Order every lane chronologically (by game time) so the moment list reads in the
  // same left-to-right order as the event timeline — a clip made out of sequence
  // (e.g. an early-game moment tagged last) sits where it belongs on the clock, not
  // at the bottom by insertion order. Stable numeric sort on the shared `seconds`.
  const byTime = (a, b) => (a.seconds || 0) - (b.seconds || 0);
  auto.sort(byTime);
  clips.sort(byTime);
  bm.sort(byTime);
  return { auto, clips, bm };
}

// Normalize an evidence-inbox row → a uniform moment shape the renderer consumes.
function normMoment(m, srcLabel) {
  return {
    id: null,                       // not a plain bookmark (no bookmark id)
    evidenceId: m.id != null ? m.id : null, // the evidence row id (for tag + note writes)
    seconds: m.startTimeSeconds != null ? m.startTimeSeconds : 0,
    startTimeSeconds: m.startTimeSeconds != null ? m.startTimeSeconds : null,
    endTimeSeconds: m.endTimeSeconds != null ? m.endTimeSeconds : null,
    timeLabel: m.timeLabel || clock(m.startTimeSeconds || 0),
    srcLabel: m.hasClip ? 'Saved clip' : srcLabel,
    isClip: !!m.hasClip,
    // Prefer the user's note, then the auto title; the editable buffer is the note
    // (title is the auto-detected name and shouldn't overwrite a real note).
    note: m.note || '',
    title: m.title || '',
    // Card text never shows a bare placeholder for a clip — fall back title → time.
    noteDisplay: m.note || m.title
      || (m.hasClip ? `Clip @ ${m.timeLabel || clock(m.startTimeSeconds || 0)}` : '(no note)'),
    objectiveId: m.objectiveId != null ? m.objectiveId : null,
    promptId: m.promptId != null ? m.promptId : null, // evidence rows may carry a prompt tag (P-027)
    objectiveTitle: m.objectiveTitle || '',
    polarity: m.polarity || 'neutral',
    polarityColorHex: m.polarityColorHex || '',
    status: m.status || '',
    editable: false,
    // Evidence rows (auto + clip) get the objective tag picker + editable note.
    evidenceEditable: m.id != null,
    // Evidence-backed clips write via the evidence route, not the bookmark route.
    bookmarkObjEditable: false,
    bookmarkId: null,
    // Saved-clip rows carry the underlying bookmark id (= SourceId) + share state.
    shareBookmarkId: m.shareBookmarkId || 0,
    shareUrl: m.shareUrl || '',
    narrationCtx: m.hasClip ? clipRowNarrationContext(m) : null,
  };
}

// Normalize a bookmark → the same uniform moment shape. Carries the bookmark id
// so plain (non-clip) bookmark rows can offer inline note-edit + delete.
function normBookmark(b, isClip) {
  // A bookmark-backed clip carries its own range, so its row can say "12:30 to 12:55".
  const clipStart = isClip && Number.isFinite(b.clipStartSeconds) ? b.clipStartSeconds : null;
  const clipEnd = isClip && Number.isFinite(b.clipEndSeconds) ? b.clipEndSeconds : null;
  return {
    id: b.id != null ? b.id : null,
    evidenceId: null,               // bookmark-derived rows have no evidence id
    seconds: b.gameTimeSeconds || 0,
    startTimeSeconds: clipStart ?? (b.gameTimeSeconds || 0),
    endTimeSeconds: clipEnd,
    timeLabel: b.timeLabel || clock(b.gameTimeSeconds || 0),
    srcLabel: isClip ? 'Saved clip' : 'Bookmark',
    isClip: !!isClip,
    note: b.note || '',
    title: '',
    // A clip-bookmark with no note still reads meaningfully (time-stamped) instead
    // of an empty "(no note)" — the "clips lost their text" complaint.
    noteDisplay: b.note
      || (isClip ? `Clip @ ${b.timeLabel || clock(b.gameTimeSeconds || 0)}` : '(no note)'),
    objectiveId: b.objectiveId != null ? b.objectiveId : null,
    promptId: b.promptId != null ? b.promptId : null, // P-027: bookmark/clip prompt tag (drives the row badge)
    objectiveTitle: b.objectiveTitle || '',
    polarity: '',
    polarityColorHex: '',
    status: '',
    editable: !isClip && b.id != null, // only plain bookmarks get edit/delete
    evidenceEditable: false,
    // Clip-bookmarks carry a bookmark id → they CAN be objective-tagged via the
    // bookmark route (set_bookmark_objective), so they get the objective picker too.
    bookmarkObjEditable: !!isClip && b.id != null,
    bookmarkId: b.id != null ? b.id : null,
    // Clip bookmarks can be shared; the bookmark id IS the share target.
    shareBookmarkId: isClip && b.id != null ? b.id : 0,
    shareUrl: b.shareUrl || '',
    narrationCtx: isClip ? clipRowNarrationContext(b) : null,
  };
}

// Saved-moment card actions. Preparing a clip only changes its draft; the source
// bookmark remains intact until the user explicitly chooses Delete.
function bookmarkClipRange(seconds, duration, firstGameTime = 0) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const first = Math.max(0, Math.ceil(Number.isFinite(firstGameTime) ? firstGameTime : 0));
  const last = Number.isFinite(duration) && duration > 0 ? Math.floor(duration) : Infinity;
  const start = Math.max(first, Math.floor(seconds) - 15);
  const end = Math.min(last, Math.floor(seconds) + 15);
  return end - start >= 1 ? { start, end } : null;
}

function renderBookmarkCardActions(el, moment) {
  const bookmarkActions = el.querySelector('.vp-bm-edit');
  if (moment.editable && bookmarkActions) {
    const makeClip = document.createElement('button');
    makeClip.type = 'button';
    makeClip.className = 'key vp-bm-makeclip';
    makeClip.dataset.action = 'make_clip_from_bookmark';
    makeClip.dataset.bmId = String(moment.id);
    makeClip.textContent = 'Make clip';
    makeClip.disabled = !_vod?.filePath;
    makeClip.title = makeClip.disabled ? 'Link a recording to make a clip' : 'Make a clip with 15 seconds before and after this bookmark';
    bookmarkActions.appendChild(makeClip);
  }
  const deletion = el.querySelector(moment.isClip ? '.vp-clipdel-btn' : '.vp-bm-del');
  if (deletion) {
    deletion.type = 'button';
    deletion.classList.add('vp-moment-delete');
    deletion.textContent = 'Delete';
    deletion.setAttribute('aria-label', moment.isClip ? 'Delete clip' : 'Delete bookmark');
  }
}

function makeClipFromBookmark(bookmarkId) {
  if (_clipIn >= 0 || _clipOut >= 0 || $('vp-clip-note')?.value.trim()) {
    openClipTools({ focusNote: true });
    clipHint('You have an unfinished clip. Save or clear it before making another.', true);
    return false;
  }
  const id = Number(bookmarkId);
  if (!Number.isSafeInteger(id) || id <= 0 || !_vod?.filePath) return false;
  const bookmark = (_vod.bookmarks || []).find(item => Number(item.id) === id && !item.hasClip);
  if (!bookmark) return false;
  const range = bookmarkClipRange(Number(bookmark.gameTimeSeconds),
    _T?.duration || _vod.gameDurationSeconds || 0, Number(_vod.gameTimeAtVideoStart) || 0);
  if (!range) {
    openClipTools({ focusNote: true });
    clipHint('This bookmark is outside the available recording.', true);
    return false;
  }
  _clipIn = range.start;
  _clipOut = range.end;
  _clipQuality = '';
  const editedNote = document.querySelector(`#vp-bookmarks [data-bm-id="${id}"] .vp-bm-editnote`);
  const note = $('vp-clip-note');
  if (note) note.value = editedNote?.value ?? bookmark.note ?? '';
  fillObjectivePromptPicker($('vp-clip-obj'), bookmark.objectiveId ?? null, bookmark.promptId ?? null);
  _clipObjUserSet = true;
  _T?.pause();
  seekTo(range.start);
  renderClipState();
  openClipTools({ focusNote: true });
  clipHint('Clip prepared from your bookmark. Add a note, then save.', false);
  return true;
}

function renderMoments() {
  renderReviewEvents();
  const { auto, clips, bm } = momentLanes();
  const total = auto.length + clips.length + bm.length;
  const disclosure = $('vp-saved-moments');
  if (disclosure && !disclosure.dataset.initialized) {
    // Journal reads moments in its thread, so their management list starts closed.
    disclosure.open = total > 0 && !journalTheme();
    disclosure.dataset.initialized = '1';
  }
  document.querySelectorAll('#vp-tabs .tab').forEach(tab => {
    const selected = tab.dataset.filter === _bmFilter;
    tab.classList.toggle('on', selected);
    tab.setAttribute('aria-pressed', String(selected));
  });

  // Tab counts + open badge.
  const setTxt = (id, txt) => { const e = $(id); if (e) e.textContent = txt; };
  setTxt('vp-c-all', String(auto.length));
  setTxt('vp-c-clips', String(clips.length));
  setTxt('vp-c-bm', String(bm.length));
  setTxt('vp-open-count', `${total} saved`);

  const shown = _bmFilter === 'clips' ? clips : _bmFilter === 'bm' ? bm : auto;

  const host = $('vp-bookmarks');
  const rows = [];
  const emptyEl = $('vp-moments-empty');
  if (emptyEl) {
    const kind = _bmFilter === 'clips' ? 'clips' : _bmFilter === 'bm' ? 'bookmarks' : 'suggested moments';
    emptyEl.textContent = `No ${kind} for this ${_framed ? 'objective' : 'match'} yet.`;
  }
  show($('vp-moments-empty'), shown.length === 0);
  for (const m of shown) {
    const el = tpl('tpl-bookmark');
    el.dataset.momentKey = momentKey(m);
    el.dataset.seconds = String(m.seconds);
    // The row is a plain container; its own Watch button carries the jump.
    const jump = el.querySelector('.ricon');
    if (jump) {
      jump.dataset.seconds = String(m.seconds);
      jump.setAttribute('aria-label', `Watch moment at ${m.timeLabel}`);
    }
    const src = el.querySelector('.vp-bm-src');
    src.textContent = m.srcLabel;
    // Tint the source badge by polarity (good/bad) when present. CSS reads the tone.
    if (m.polarity === 'good' || m.polarity === 'bad') src.dataset.tone = polarityTone(m.polarity);
    el.querySelector('.vp-bm-time').textContent = m.isClip && Number.isFinite(m.endTimeSeconds) && Number.isFinite(m.startTimeSeconds)
      && m.endTimeSeconds > m.startTimeSeconds ? `${clock(m.startTimeSeconds)} to ${clock(m.endTimeSeconds)}` : m.timeLabel;
    const title = el.querySelector('.vp-bm-note');
    title.textContent = m.noteDisplay;
    // Only the player's own note reads in their voice; titles and placeholders do not.
    title.classList.toggle('own-words', !!String(m.note || '').trim());
    show(el.querySelector('.vp-bm-clip'), m.isClip);
    // Clips and notes wear their timeline diamond; a suggestion is a dot in its polarity.
    const mark = el.querySelector('.vp-bm-mark');
    if (mark) {
      mark.dataset.tone = m.isClip ? 'clip' : m.evidenceId != null ? polarityTone(m.polarity) : 'note';
      mark.dataset.shape = m.isClip || m.evidenceId == null ? 'diamond' : 'dot';
    }

    // Plain bookmark rows (carry an id) get an inline edit/delete block: a note
    // field that autosaves on blur/Enter, and a delete button. Auto/clip rows
    // keep the block hidden (their triage lives in the shared evidence routes).
    const edit = el.querySelector('.vp-bm-edit');
    if (edit && m.editable) {
      show(edit, true);
      el.dataset.bmId = String(m.id);
      const noteInput = edit.querySelector('.vp-bm-editnote');
      if (noteInput) {
        noteInput.value = m.note;
        noteInput.dataset.savedValue = m.note; // blur and Enter write only a real change
      }
      const del = edit.querySelector('.vp-bm-del');
      if (del) del.dataset.bmId = String(m.id);
    } else if (edit) {
      edit.remove();
    }

    // Evidence edit block — auto-moment + saved-clip rows (carry an evidence id):
    // an objective tag picker + an editable note. The picker attaches/detaches the
    // objective (set_evidence_objective); the note autosaves on blur/Enter
    // (pattern/moment/note → UpdateNoteAsync).
    const evEdit = el.querySelector('.vp-ev-edit');
    if (evEdit && m.evidenceEditable && m.evidenceId != null) {
      show(evEdit, true);
      el.dataset.evId = String(m.evidenceId);
      const sel = evEdit.querySelector('.vp-ev-obj');
      if (sel) {
        // Objective + prompt picker (optgroup per objective, prompt rows beneath).
        // Pre-select the row's saved objective (and prompt, if the row carries one).
        fillObjectivePromptPicker(sel, m.objectiveId, m.promptId);
        sel.dataset.savedValue = sel.value;
        sel.dataset.evId = String(m.evidenceId);
        sel.dataset.route = 'evidence';
      }
      const note = evEdit.querySelector('.vp-ev-note');
      if (note) {
        note.value = m.note;
        note.dataset.savedValue = m.note;
        note.dataset.evId = String(m.evidenceId);
        note.dataset.startS = m.startTimeSeconds != null ? String(m.startTimeSeconds) : '';
        note.dataset.endS = m.endTimeSeconds != null ? String(m.endTimeSeconds) : '';
        note.dataset.hasClip = m.isClip ? '1' : '0';
      }
    } else if (evEdit && m.bookmarkObjEditable && m.bookmarkId != null) {
      // Clip-bookmark rows (no evidence id, but a bookmark id) still get an
      // objective picker — it writes via the bookmark route, not the evidence one.
      // No note field here (the bookmark note edits live in the plain-bookmark path).
      show(evEdit, true);
      const sel = evEdit.querySelector('.vp-ev-obj');
      if (sel) {
        fillObjectivePromptPicker(sel, m.objectiveId, m.promptId);
        sel.dataset.savedValue = sel.value;
        sel.dataset.bmId = String(m.bookmarkId);
        sel.dataset.route = 'bookmark';
      }
      const note = evEdit.querySelector('.vp-ev-note');
      if (note) note.remove();
    } else if (evEdit) {
      evEdit.remove();
    }

    // Share block — only for saved-clip rows that resolve to a bookmark id. The
    // button uploads the clip to revu.lol (or, if already shared, copies the link).
    const shareWrap = el.querySelector('.vp-bm-share');
    if (shareWrap && m.isClip && m.shareBookmarkId) {
      show(shareWrap, true);
      el.dataset.shareBmId = String(m.shareBookmarkId);
      const btn = shareWrap.querySelector('.vp-share-btn');
      const copyBtn = shareWrap.querySelector('.vp-copy-btn');
      const delBtn = shareWrap.querySelector('.vp-clipdel-btn');
      const lbl = shareWrap.querySelector('.vp-share-lbl');
      const urlEl = shareWrap.querySelector('.vp-share-url');
      const shared = !!m.shareUrl;
      if (delBtn) delBtn.dataset.shareBmId = String(m.shareBookmarkId);
      if (btn) {
        btn.dataset.shareBmId = String(m.shareBookmarkId);
        btn.dataset.shareUrl = m.shareUrl || '';
        btn.classList.toggle('is-shared', shared);
        // Set only the label span so the icon survives. Shared rows show "Shared"
        // (the dedicated Copy button handles copying); unshared show "Share clip".
        if (lbl) lbl.textContent = shared ? 'Shared' : 'Share clip';
      }
      if (copyBtn) {
        copyBtn.dataset.shareBmId = String(m.shareBookmarkId);
        copyBtn.dataset.shareUrl = m.shareUrl || '';
        show(copyBtn, shared);
      }
      if (urlEl) {
        if (shared) { urlEl.textContent = m.shareUrl; show(urlEl, true); }
        else { urlEl.textContent = ''; show(urlEl, false); }
      }
      renderShareJobForRow(m.shareBookmarkId, shared);
      renderRowNarration(shareWrap, m);
      // No per-element click listeners here — rows re-render on every reload, which
      // would leak handlers. The document-level delegated handler owns share_clip +
      // copy_clip_link and stops propagation so the row's jump never fires.
    } else if (shareWrap) {
      shareWrap.remove();
    }

    renderBookmarkCardActions(el, m);

    // Optional triage badges: polarity dot tint + objective tag + status. These
    // reuse the existing .b badge slot via the clip badge's neighbors; we append
    // lightweight badges so older templates still render the core row.
    const badges = el.querySelector('.mbadges');
    if (badges) {
      if (m.objectiveTitle) {
        const tag = document.createElement('span');
        tag.className = 'b';
        tag.textContent = m.objectiveTitle;
        badges.appendChild(tag);
      }
      // P-027: prompt badge when the row answers a custom prompt. Resolve the label
      // from the loaded objectives' prompt lists; fall back to "Prompt" if unknown.
      if (m.promptId != null) {
        const pl = promptLabelFor(m.promptId);
        const pb = document.createElement('span');
        pb.className = 'b b-prompt';
        pb.textContent = pl ? `↳ ${pl}` : '↳ Prompt';
        badges.appendChild(pb);
      }
      if (m.status && m.status !== 'needs_review') {
        const st = document.createElement('span');
        st.className = 'b';
        st.textContent = m.status === 'evidence' ? 'Evidence'
          : m.status === 'highlight' ? 'Highlight' : m.status;
        badges.appendChild(st);
      }
    }
    renderMomentStatus(el);
    rows.push(el);
  }
  placeMomentRows(host, rows);
  renderThreadPanel();
}

function journalTheme() {
  return document.documentElement?.dataset?.theme === 'journal';
}

// ── Journal thread (ui/vod-thread.mjs) ─────────────────────────────────────────
// Focus events, the player's notes and clips, and the review takeaway in game time.
// Built from the same framed lanes as the lists, so it follows objective switches.
function threadModel() {
  const { auto, clips, bm } = momentLanes();
  const own = m => String(m.note || '').trim();
  const events = reviewEvents().map(mark => ({ t: mark.seconds, text: reviewEventName(mark),
    key: reviewEventKey(mark), tone: markTone(mark) }));
  // A suggested moment only joins once the player has written on it.
  const notes = bm.concat(auto.filter(own)).map(m => ({ t: m.seconds, text: own(m), key: momentKey(m) }));
  const clipItems = clips.map(m => ({ t: m.startTimeSeconds ?? m.seconds, end: m.endTimeSeconds,
    text: own(m) || m.title || '', own: !!own(m), narrated: !!m.narrationCtx?.narration, key: momentKey(m) }));
  const summary = _reviewSummary && _vod && _reviewSummary.gameId === Number(_vod.gameId) ? _reviewSummary : null;
  return { summary, ...buildThread({ events, notes, clips: clipItems, takeaway: summary?.takeaway || null, now: _T?.currentTime || 0 }) };
}

function renderThreadPanel() {
  const list = $('vp-thread-list');
  if (!list) return;
  const { items, countText, summary } = threadModel();
  const count = $('vp-thread-count');
  if (count) count.textContent = countText;
  // Offer the review only once the read confirms there is no takeaway yet.
  renderThread(list, items, { formatTime: clock, selectedKey: _selectedReviewEvent,
    onReview: summary && !summary.takeaway ? openReviewForTakeaway : undefined });
}

function openReviewForTakeaway(event) {
  event?.preventDefault?.();
  const gid = Number(_vod?.gameId || _gameId || 0);
  if (gid > 0) _matchNav.navigate(`review.html?gameId=${encodeURIComponent(gid)}`);
}

// ── Moment rows: stable identity across refreshes ─────────────────────────────
// A refresh after any write rebuilds the list. The row that holds focus stays in
// the document (only its other parts are refreshed), so a note being typed keeps
// its text, caret and focus, and keys never fall through to the page shortcuts.
// Rebuilt rows keep any unsaved field text from the row they replace.
function momentKey(m) {
  if (m.evidenceId != null) return `ev:${m.evidenceId}`;
  if (m.id != null) return `bm:${m.id}`;
  return `at:${m.seconds}`;
}

const MOMENT_FIELDS = ['.vp-bm-editnote', '.vp-ev-note', '.vp-ev-obj'];

function isMomentNote(el) {
  return !!(el && el.classList && el.closest && el.closest('#vp-bookmarks')
    && (el.classList.contains('vp-bm-editnote') || el.classList.contains('vp-ev-note')));
}

function placeMomentRows(host, rows) {
  if (!host) return;
  const previous = new Map();
  for (const row of Array.from(host.children)) {
    const key = row.dataset && row.dataset.momentKey;
    if (key && !previous.has(key)) previous.set(key, row);
  }
  const active = document.activeElement;
  const focusRow = active && active !== host && host.contains(active) && active.closest ? active.closest('.moment') : null;
  let kept = null;
  const placed = rows.map(row => {
    const before = previous.get(row.dataset.momentKey);
    if (!before) return row;
    for (const selector of MOMENT_FIELDS) {
      const old = before.querySelector(selector), field = row.querySelector(selector);
      if (old && field && old.value !== (old.dataset.savedValue ?? '')) field.value = old.value;
    }
    if (before !== focusRow || kept) return row;
    kept = before;
    Object.assign(before.dataset, row.dataset);
    // Parts pair up by their first class: state classes (own-words) may differ between renders.
    const partKey = node => String(node.className || '').split(' ')[0];
    for (const part of Array.from(row.children)) {
      const match = Array.from(before.children).find(child => partKey(child) === partKey(part));
      if (!match) continue;
      if (!match.contains(active)) { before.replaceChild(part, match); continue; }
      // The part holding focus stays. Its other controls are swapped for fresh ones
      // and the focused field takes the fresh saved state, so later writes read it.
      for (const selector of MOMENT_FIELDS) {
        const old = match.querySelector(selector), field = part.querySelector(selector);
        if (!old || !field) continue;
        if (old === active) Object.assign(old.dataset, field.dataset);
        else if (old.parentNode) old.parentNode.replaceChild(field, old);
      }
    }
    return before;
  });
  for (const child of Array.from(host.children)) if (child !== kept) host.removeChild(child);
  const keptIndex = placed.indexOf(kept);
  placed.forEach((row, index) => {
    if (row === kept) return;
    if (kept && index < keptIndex) host.insertBefore(row, kept);
    else host.appendChild(row);
  });
}

// ── Moment writes: visible failure and retry on the row ──────────────────────
// Note, tag and delete writes report on their own row. A failure keeps the user's
// draft, says what did not save and offers Retry; only a confirmed write refreshes
// the list. Every write joins the view barrier so navigation waits for it.
const _momentFailures = new Map(); // moment key -> { message, retry }
let _momentWriteSeq = 0;

function momentRow(key) {
  return key ? document.querySelector(`#vp-bookmarks [data-moment-key="${key}"]`) : null;
}

function renderMomentStatus(row) {
  const status = row && row.querySelector('.vp-moment-status');
  if (!status) return;
  const failure = _momentFailures.get(row.dataset.momentKey);
  const text = status.querySelector('.vp-moment-status-txt');
  if (text) text.textContent = failure ? failure.message : '';
  const retry = status.querySelector('.vp-moment-retry');
  if (retry) retry.dataset.momentKey = row.dataset.momentKey || '';
  show(status, !!failure);
  row.classList.toggle('has-save-error', !!failure);
}

function setMomentFailure(key, failure) {
  if (!key) return;
  if (failure) _momentFailures.set(key, failure); else _momentFailures.delete(key);
  renderMomentStatus(momentRow(key));
}

function momentWrite(key, message, write, retry) {
  return _viewWrites.run(`moment:${++_momentWriteSeq}`, async () => {
    try {
      const res = await write();
      if (res && res.ok === false) throw new Error(res.error || message);
      setMomentFailure(key, null);
      await reloadBookmarks();
      return true;
    } catch (err) {
      console.error(`[vodplayer] moment write failed (${key || 'no row'}):`, err);
      setMomentFailure(key, { message, retry });
      return false;
    }
  });
}

function retryMomentWrite(key) {
  const failure = _momentFailures.get(key);
  if (failure && typeof failure.retry === 'function') return failure.retry();
  return undefined;
}

// Notes save on blur or Enter, one write at a time per row, and only when the text
// differs from what is saved. A failed note stays in its field for Retry; putting
// back the saved text clears that failure.
const NOTE_SAVE_FAILED = 'Couldn’t save this note.';
const _noteWrites = new Map(); // moment key -> { tail, saved, clipped }
function clearNoteFailure(key) {
  if (_momentFailures.get(key)?.message === NOTE_SAVE_FAILED) setMomentFailure(key, null);
}
function queueNoteSave(field) {
  const row = field && field.closest ? field.closest('.moment') : null;
  const key = row && row.dataset.momentKey;
  if (!key || !_core) return Promise.resolve(false);
  const text = field.value.trim();
  let entry = _noteWrites.get(key);
  if (!entry) {
    const saved = (field.dataset.savedValue ?? '').trim();
    if (text === saved) { clearNoteFailure(key); return Promise.resolve(true); }
    entry = { tail: Promise.resolve(), saved, clipped: false };
    _noteWrites.set(key, entry);
  }
  const evidence = field.classList.contains('vp-ev-note');
  // The first note on an auto moment can extract its clip. A save queued behind it
  // must say the moment is already clipped, or the sidecar extracts a second clip.
  const write = evidence
    ? async () => {
      const res = await saveEvidenceNote(field, text, entry.clipped);
      if (res && res.ok !== false && res.clipped === true) { entry.clipped = true; field.dataset.hasClip = '1'; }
      return res;
    }
    : () => saveBookmarkNote(row.dataset.bmId, text);
  const retry = () => {
    const current = momentRow(key)?.querySelector(evidence ? '.vp-ev-note' : '.vp-bm-editnote');
    return current ? queueNoteSave(current) : undefined;
  };
  const job = entry.tail.then(async () => {
    if (text === entry.saved) { clearNoteFailure(key); return true; }
    const saved = await momentWrite(key, NOTE_SAVE_FAILED, write, retry);
    if (saved) { entry.saved = text; field.dataset.savedValue = text; }
    return saved;
  });
  entry.tail = job;
  const done = () => { if (_noteWrites.get(key) === entry && entry.tail === job) _noteWrites.delete(key); };
  job.then(done, done);
  return _viewWrites.run(`note:${++_momentWriteSeq}`, () => job);
}

// Narrate / Edit narration, the Narrated chip and the transcript for a clip row.
function renderRowNarration(wrap, m) {
  const ctx = m.narrationCtx, narrated = !!ctx?.narration;
  const btn = wrap.querySelector('.vp-narrate-btn');
  if (btn) {
    btn.dataset.shareBmId = String(m.shareBookmarkId);
    btn.textContent = narrated ? 'Edit narration' : 'Narrate';
    show(btn, _narrationOk && !!ctx?.bookmarkId);
  }
  show(wrap.querySelector('.vp-narrated-chip'), narrated);
  const host = wrap.querySelector('.vp-clip-transcript-host');
  if (host) {
    host.dataset.clipStart = String(ctx?.clipStartSeconds ?? m.seconds ?? 0);
    renderClipTranscript(host, ctx?.narration || null);
  }
}

// The freshest studio context for a clip's bookmark id (evidence row first).
function narrationContextFor(bmId) {
  const id = Number(bmId);
  const row = (_vod?.savedClips || []).find(c => Number(c.shareBookmarkId) === id)
    || (_vod?.bookmarks || []).find(b => b.hasClip && Number(b.id) === id);
  return row ? clipRowNarrationContext(row) : null;
}

function openNarrationFor(btn) {
  const bmId = Number(btn?.dataset?.shareBmId) || 0;
  const ctx = narrationContextFor(bmId), dialog = $('vp-narration');
  if (!ctx || !ctx.bookmarkId || !dialog || !_core || !_narrationOk) return;
  _studio?.close();
  _studio = openNarrationStudio({ dialog, ctx, gameId: _gameId, media: _core, invoke: _core.invoke, platform,
    pauseMainVod: () => _T?.pause(), opener: btn,
    onChanged: async () => { await reloadBookmarks(); return narrationContextFor(bmId); } });
}

// Transcript lines seek the VOD to clip start + line time (approximate: stream-copied
// clips begin on the keyframe before the In point).
function seekTranscriptLine(btn) {
  const start = Number(btn.closest('.vp-clip-transcript-host')?.dataset.clipStart), t = Number(btn.dataset.t);
  if (!Number.isFinite(start) || !Number.isFinite(t)) return;
  _selectedReviewEvent = '';
  highlightReviewEvent();
  seekTo(start + t);
  const v = video();
  if (v && v.paused) v.play()?.catch?.(() => {});
}

// Transcript sign-in reuses the share login panel with no clip to upload. A share
// already paused for that login keeps its place, so signing in still resumes it.
function openTranscriptLogin() {
  openShareLogin(_shareQueuePaused ? _pendingShareBmId : 0, _shareEmail, 'Sign in to get a transcript of your narration.');
}

async function retryTranscript(btn) {
  const bookmarkId = Number(btn?.dataset?.bmId) || 0;
  if (!_core || !bookmarkId) return;
  btn.disabled = true;
  try {
    const res = await _core.invoke('transcribe_clip_narration', { payload: { gameId: _gameId, bookmarkId } });
    if (res && res.needsLogin) openTranscriptLogin();
  } catch (err) {
    console.error('[vodplayer] transcribe_clip_narration failed:', err);
  }
  await reloadBookmarks();
}

// 3-way tab filter (Auto / Clips / Bookmarks) — client-side over the lanes.
function wireTabs() {
  const tabs = $('vp-tabs');
  if (!tabs) return;
  tabs.addEventListener('click', (ev) => {
    const tab = ev.target.closest('.tab');
    if (!tab) return;
    _bmFilter = tab.dataset.filter || 'auto';
    tabs.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t === tab));
    renderMoments();
  });
}

// Wire the framed-viewer controls: objective tab bar (switch objective), the
// in-objective marker stepper (◀ ▶), and the zero-objective nudge dismiss. All
// client-side; no writes. Delegated so it survives renderObjBar() rebuilds.
function wireFraming() {
  const bar = $('vp-objbar');
  if (bar) {
    const pick = (target) => {
      const tab = target.closest('.vp-objtab');
      if (!tab || !tab.dataset.objId) return;
      setFocusedObjective(Number(tab.dataset.objId));
      closeFocusPicker(bar);
    };
    bar.addEventListener('click', (ev) => pick(ev.target));
    // Without objectives the picker is a plain heading: its summary never opens it.
    const summary = bar.closest('.vp-focus-picker')?.querySelector('summary');
    if (summary) summary.addEventListener('click', (ev) => { if (!_framed) ev.preventDefault(); });
  }
  const prev = $('vp-mk-prev'); if (prev) prev.addEventListener('click', () => stepMarker(-1));
  const next = $('vp-mk-next'); if (next) next.addEventListener('click', () => stepMarker(1));
  // Keep the "marker i / N" readout + prev/next disabled-state honest as the video
  // scrubs (the ordinal is playhead-derived). Throttled to ~once/sec; only when framed.
  const v = video();
  if (v) {
    let last = 0;
    v.addEventListener('timeupdate', () => {
      if (!_framed) return;
      const now = Math.floor(_T?.currentTime || 0);
      if (now === last) return;
      last = now;
      renderMarkerStepper();
    });
  }
  const nx = $('vp-nudge-x');
  if (nx) nx.addEventListener('click', () => {
    const n = $('vp-nudge'); if (n) { n.dataset.dismissed = '1'; show(n, false); }
  });
  const sbRetry = $('vp-sharebar-retry');
  if (sbRetry) sbRetry.addEventListener('click', retryAllFailedShares);
}

// A choice closes the picker. Focus returns to its summary, so the keyboard stays put.
function closeFocusPicker(inside) {
  const picker = inside && inside.closest ? inside.closest('.vp-focus-picker') : null;
  if (!picker || !picker.open) return;
  const hadFocus = picker.contains(document.activeElement);
  picker.open = false;
  if (hadFocus) picker.querySelector('summary')?.focus({ preventScroll: true });
}

// The note card's time chip and the Journal thread's "You are here" follow playback:
// once per game second while playing, and after every seek. Neither rebuilds a list.
function renderNoteWhen() {
  const when = $('vp-note-when');
  if (!when) return;
  const pinned = _bookmarkTime !== null;
  when.textContent = clock(pinned ? _bookmarkTime : (_T?.currentTime || 0));
  when.classList.toggle('is-pinned', pinned);
}

function tickLiveTime() {
  renderNoteWhen();
  moveNow($('vp-thread-list'), _T?.currentTime || 0, { formatTime: clock });
}

function wireLiveTime() {
  const v = video();
  if (!v) return;
  let last = -1;
  v.addEventListener('timeupdate', () => {
    const now = Math.floor(_T?.currentTime || 0);
    if (now === last) return;
    last = now;
    tickLiveTime();
  });
  v.addEventListener('seeked', () => { last = Math.floor(_T?.currentTime || 0); tickLiveTime(); });
}

// ── transport ───────────────────────────────────────────────────────────────
// seekTo delegates to the transport core (kept as a thin local alias because the
// timeline jump/seek-bar code below calls it). The core clamps to >= 0.
function seekTo(seconds) { if (_T) _T.seekTo(seconds); }

// Play one stretch of the recording and pause at its end. Seeking away lets it play on.
function playPassage(start, end) {
  const v = video();
  if (!v || !_T) return;
  _stopPassage?.();
  _selectedReviewEvent = '';
  highlightReviewEvent();
  let arrived = false;
  const tick = () => {
    const t = _T.currentTime;
    if (t >= start - 1 && t < end) { arrived = true; return; }
    if (!arrived) return;
    _stopPassage();
    if (t >= end && t < end + 2) _T.pause();
  };
  _stopPassage = () => { v.removeEventListener('timeupdate', tick); _stopPassage = null; };
  v.addEventListener('timeupdate', tick);
  seekTo(start);
  if (v.paused) v.play()?.catch?.(() => {});
}

document.addEventListener('click', (ev) => {
  const t = ev.target.closest('[data-action]');
  if (!t) return;
  const action = t.dataset.action;
  const v = video();
  // playpause / seek (◀▶ by current step) / mute / fullscreen-enlarge are all owned
  // by the shared transport core; forward them through its one entry point.
  if (_T && _T.handleAction(action, t)) return;
  if (action === 'review_event') { watchReviewEvent(t.dataset.reviewKey); return; }
  if (action === 'jump') {
    _selectedReviewEvent = '';
    highlightReviewEvent();
    seekTo(Number(t.dataset.seconds || 0));
    if (v.paused) v.play()?.catch?.(() => {});
  }
});

// The speed dropdown's change → playbackRate is wired by the transport core (it
// receives the rateSel ref in boot()), so no separate wireSpeedSelect is needed.

// Cinema uses a viewport-sized player with room reserved for its controls and
// timeline. The transport restores focus and scroll when the player closes.

// ── Quick Bookmark + bookmark CRUD (WRITE) ───────────────────────────────────
// Add a note-bookmark at the current video time, edit a bookmark's note, delete a
// bookmark. Each invokes the sidecar then reloadBookmarks() (re-fetches the VOD
// snapshot and re-renders markers/list without touching <video>). No-ops in
// preview (no Electron backend).

// Fill the Quick Bookmark + Clip pickers from the active objectives loaded in
// fetchVod(). When the viewer is FRAMED on an objective, default the picker to THAT
// objective so a clip/bookmark made under the frame is tagged to what the user is
// reviewing (the moment then shows in the focused panel instead of silently vanishing
// — P-034). The user can still override to "No objective", another objective, or a
// specific PROMPT under one (P-027). Safe to call repeatedly; re-synced on objective
// switch, but each picker only while the user hasn't overridden it — so re-syncing on
// a frame switch never clobbers a deliberate pick.
function populateObjectivePicker() {
  const frameSel = _framed ? _focusedObjId : null;
  const bm = $('vp-bm-obj');
  if (bm && !_bmObjUserSet) fillObjectivePromptPicker(bm, frameSel, null);
  const clip = $('vp-clip-obj');
  if (clip && !_clipObjUserSet) fillObjectivePromptPicker(clip, frameSel, null);
}

// The {objectiveId, promptId} a NEW clip / quick bookmark should be tagged with. The
// picker's own dropdown wins when it holds an explicit value; otherwise, when framed,
// fall back to the focused objective so framed work is never saved untagged (and then
// hidden by the focused-panel filter — P-034). `pickerId` selects which dropdown to
// read (the clip card and the quick-bookmark card each have their own). Both ids are
// null when nothing applies (unframed + no explicit pick).
function resolveSaveTag(pickerId) {
  const objEl = $(pickerId);
  const picked = parsePickerValue(objEl ? objEl.value : '');
  if (picked.objectiveId != null || picked.promptId != null) return picked;
  if (pickerId === 'vp-clip-obj' ? _clipObjUserSet : _bmObjUserSet) return picked;
  if (_framed && _focusedObjId != null) return { objectiveId: Number(_focusedObjId), promptId: null };
  return { objectiveId: null, promptId: null };
}

// ── Objective + prompt picker (P-027) ────────────────────────────────────────
// One <select> presents BOTH objectives and their custom prompts. An objective
// with prompts becomes an <optgroup> holding an objective-level row ('Whole
// objective') plus one row per prompt; a promptless objective stays a plain
// row. The option VALUE encodes the choice so save paths can recover both ids:
//    ''                     → no objective / no prompt
//    'obj:<OBJID>'          → the whole objective (no prompt)
//    'prompt:<OBJID>:<PID>' → a specific prompt under that objective
// Parse with parsePickerValue(); it always yields {objectiveId, promptId} (nulls
// when unset). Selecting a prompt implies its parent objective.
function parsePickerValue(value) {
  const v = String(value || '');
  if (v.startsWith('prompt:')) {
    const parts = v.split(':');
    const objectiveId = Number(parts[1]) || null;
    const promptId = Number(parts[2]) || null;
    return { objectiveId, promptId };
  }
  if (v.startsWith('obj:')) {
    const objectiveId = Number(v.slice(4)) || null;
    return { objectiveId, promptId: null };
  }
  return { objectiveId: null, promptId: null };
}

// Fill an objective/prompt <select> from the active objectives (+ their prompts)
// loaded in fetchVod(), pre-selecting selObjId/selPromptId. Shared by the Quick
// Bookmark + Clip pickers and the per-moment evidence/bookmark pickers so they
// stay consistent. Safe to call repeatedly.
function fillObjectivePromptPicker(sel, selObjId, selPromptId) {
  if (!sel) return;
  clear(sel);
  const curObj = selObjId != null ? Number(selObjId) : null;
  const curPrompt = selPromptId != null ? Number(selPromptId) : null;
  const none = document.createElement('option');
  none.value = '';
  // When nothing is pre-selected, "No objective" IS the default and reads plainly.
  // When an objective is pre-selected (framed), this option is the explicit opt-out
  // so it's clear the clip auto-tags unless you pick this — you never have to hunt
  // for the right objective in the list; it's already chosen.
  none.textContent = (curObj != null || curPrompt != null) ? 'No objective (untag)' : 'No objective';
  if (curObj == null && curPrompt == null) none.selected = true;
  sel.appendChild(none);

  for (const o of _objectives) {
    const objId = Number(o.objectiveId);
    const prompts = Array.isArray(o.prompts) ? o.prompts : [];

    // No prompts → a plain objective row (no optgroup noise for the common case).
    if (prompts.length === 0) {
      const opt = document.createElement('option');
      opt.value = `obj:${objId}`;
      opt.textContent = o.title || `Objective ${objId}`;
      if (curPrompt == null && curObj != null && curObj === objId) opt.selected = true;
      sel.appendChild(opt);
      continue;
    }

    const group = document.createElement('optgroup');
    group.label = o.title || `Objective ${objId}`;

    // Objective-level row — attach to the whole objective, no prompt.
    const whole = document.createElement('option');
    whole.value = `obj:${objId}`;
    whole.textContent = 'Whole objective';
    if (curPrompt == null && curObj != null && curObj === objId) whole.selected = true;
    group.appendChild(whole);

    // One row per prompt under this objective.
    for (const p of prompts) {
      const pid = Number(p.promptId);
      const opt = document.createElement('option');
      opt.value = `prompt:${objId}:${pid}`;
      opt.textContent = p.label || `Prompt ${pid}`;
      if (curPrompt != null && curPrompt === pid) opt.selected = true;
      group.appendChild(opt);
    }

    sel.appendChild(group);
  }
}

// Resolve a promptId → its label (for the row badge). Scans the loaded objectives'
// prompt lists. Returns '' when unknown (older snapshot / prompt since deleted).
function promptLabelFor(promptId) {
  if (promptId == null) return '';
  const pid = Number(promptId);
  for (const o of _objectives) {
    for (const p of (o.prompts || [])) {
      if (Number(p.promptId) === pid) return p.label || '';
    }
  }
  return '';
}

function bmHint(msg, isErr) {
  const h = $('vp-bm-hint');
  if (!h) return;
  h.textContent = msg || '';
  h.classList.toggle('err', !!isErr);
  show(h, !!msg);
  if (msg && _composerKind === 'bookmark') $('vp-composer-body').scrollTop = 0;
}

// (The combat-moment editor that lived here became the timeline corrections panel in
// v3.11 — see ./vodcorrections.js; encounter fixes now ride the corrections ledger.)

function addBookmark() {
  return _viewWrites.run('bookmark', addBookmarkNow);
}

async function addBookmarkNow() {
  if (_composerKind === 'bookmark' && _bookmarkTime === null && !$('vp-bm-note')?.value.trim()) return;
  if (!_core || _gameId <= 0) { bmHint('Preview only; no backend to save to.', false); return; }
  const timeS = _bookmarkTime ?? Math.max(0, Math.floor(_T?.currentTime || 0));
  const submittedDraft = captureVodViewState().bookmark;
  const noteEl = $('vp-bm-note');
  const submittedNote = noteEl?.value || '';
  const note = submittedNote.trim();
  // Tag the bookmark to the Quick Bookmark picker's pick (objective or prompt), or
  // (when framed, no explicit pick) the focused objective — so it shows in the
  // focused panel, not vanishing (P-034).
  const { objectiveId, promptId } = resolveSaveTag('vp-bm-obj');

  const addBtn = $('vp-bm-add');
  if (addBtn) addBtn.disabled = true;
  bmHint('Saving bookmark…', false);
  try {
    const payload = { gameId: _gameId, timeS, note };
    if (objectiveId) payload.objectiveId = objectiveId;
    if (promptId) payload.promptId = promptId;
    const res = await _core.invoke('add_bookmark', { payload });
    if (res?.ok === false) throw new Error(res.error || 'Bookmark save failed.');
    if (sameVodDraft(captureVodViewState().bookmark, submittedDraft)) {
      if (noteEl) noteEl.value = '';
      _bookmarkTime = null;
      renderComposerContext();
      if (_composerKind === 'bookmark') $('vp-composer-close')?.focus({ preventScroll: true });
    }
    bmHint(`Bookmark saved at ${clock(timeS)}.`, false);
    await reloadBookmarks();
    showSavedMoments('bm');
  } catch (err) {
    bmHint('Couldn’t save the bookmark.', true);
    console.error('[vodplayer] add_bookmark failed:', err);
  } finally {
    if (addBtn) addBtn.disabled = false;
  }
}

async function deleteBookmark(bookmarkId, key) {
  if (!_core || !bookmarkId) return;
  // Deleting a bookmark is permanent, so it always asks first (the adjacent clip
  // delete confirms too).
  if (!window.confirm('Delete this bookmark? Its note and objective tag are removed. This can’t be undone.')) {
    return;
  }
  const write = () => _core.invoke('delete_bookmark', { payload: { bookmarkId: Number(bookmarkId) } });
  const retry = () => momentWrite(key, 'Couldn’t delete this bookmark.', write, retry);
  await retry();
}

// TRUE clip delete: the video file, the DB entry, and (if shared) the public copy.
// Destructive + irreversible, so gate behind an explicit confirm. The button carries
// the bookmark id (shareBmId = the clip's vod_bookmarks id). On success, reload the
// snapshot so the row disappears; a refusal or failure stays on the row with Retry.
async function deleteClip(btn) {
  const bmId = btn && btn.dataset ? Number(btn.dataset.shareBmId) : 0;
  if (!_core || !bmId) return;
  if (!window.confirm('Delete this clip? Its narration and transcript are deleted too.')) return;
  const key = btn.closest ? btn.closest('.moment')?.dataset.momentKey : '';
  if ('disabled' in btn) btn.disabled = true;
  const write = async () => {
    const res = await _core.invoke('delete_clip', { payload: { gameId: _gameId, bookmarkId: bmId } });
    if (!(res && res.ok === false)) cancelShareJob(bmId); // the sidecar cancelled its share job too
    return res;
  };
  const retry = () => momentWrite(key, 'Couldn’t delete this clip.', write, retry);
  const deleted = await retry();
  if (!deleted && 'disabled' in btn) btn.disabled = false; // re-enable so the user can retry
}

function saveBookmarkNote(bookmarkId, note) {
  return _core.invoke('update_bookmark_note', { payload: { bookmarkId: Number(bookmarkId), note: note || '' } });
}

// ── Evidence (auto-moment / saved-clip) tag + note writes ─────────────────────
// The objective picker attaches/detaches an objective on the evidence row; when
// attaching with a gameId it also marks that objective practiced this game
// (set_evidence_objective). The note autosaves via the pattern/moment/note route
// (UpdateNoteAsync) which, for an auto-moment with a VOD + first note, also clips
// the window; alreadyClipped suppresses re-extraction once it's a clip.

async function setEvidenceObjective(evidenceId, objectiveId, promptId) {
  const evId = Number(evidenceId);
  const payload = { evidenceId: evId, gameId: _gameId };
  payload.objectiveId = objectiveId ? Number(objectiveId) : null; // null detaches
  const tagged = await _core.invoke('set_evidence_objective', { payload });
  if (tagged && tagged.ok === false) return tagged;
  // P-027: when a prompt row was chosen, also tag the prompt (independent of the
  // objective; both coexist). Detaches (promptId:null) when 'Whole objective'
  // or 'No objective' was picked.
  return _core.invoke('set_evidence_prompt', {
    payload: { evidenceId: evId, promptId: promptId ? Number(promptId) : null },
  });
}

// Clip-bookmark objective/prompt tag: attach/detach on the bookmark row itself (no
// evidence row exists for these). Mirrors POST /api/bookmark/tag (objective AND
// prompt in one write; null detaches either).
function setBookmarkObjective(bookmarkId, objectiveId, promptId) {
  const payload = { bookmarkId: Number(bookmarkId) };
  payload.objectiveId = objectiveId ? Number(objectiveId) : null; // null detaches
  payload.promptId = promptId ? Number(promptId) : null;          // null detaches
  return _core.invoke('set_bookmark_tag', { payload });
}

// The moment tag picker writes its current choice. A failed tag keeps the choice
// on screen with Retry, which re-sends whatever the picker shows at that moment.
function saveMomentTag(sel) {
  const key = sel && sel.closest ? sel.closest('.moment')?.dataset.momentKey : '';
  const id = sel && (sel.dataset.route === 'bookmark' ? sel.dataset.bmId : sel.dataset.evId);
  if (!_core || !key || !id) return Promise.resolve(false);
  const { objectiveId, promptId } = parsePickerValue(sel.value || '');
  const write = sel.dataset.route === 'bookmark'
    ? () => setBookmarkObjective(id, objectiveId, promptId)
    : () => setEvidenceObjective(id, objectiveId, promptId);
  const retry = () => {
    const current = momentRow(key)?.querySelector('.vp-ev-obj');
    return current ? saveMomentTag(current) : undefined;
  };
  return momentWrite(key, 'Couldn’t save this objective tag.', write, retry);
}

function saveEvidenceNote(noteEl, text, clipped = false) {
  const evidenceId = Number(noteEl.dataset.evId || 0);
  const startS = noteEl.dataset.startS !== '' ? Number(noteEl.dataset.startS) : null;
  const endS = noteEl.dataset.endS !== '' ? Number(noteEl.dataset.endS) : null;
  const alreadyClipped = clipped || noteEl.dataset.hasClip === '1';
  const payload = {
    evidenceId,
    text,
    gameId: _gameId,
    championName: (_vod && _vod.championName) ? _vod.championName : '',
    vodPath: (_vod && _vod.filePath) ? _vod.filePath : '',
    alreadyClipped,
  };
  if (startS != null) payload.startTimeS = startS;
  if (endS != null) payload.endTimeS = endS;
  return _core.invoke('save_pattern_moment_note', { payload });
}

// ── Clip share (revu.lol) + inline login-to-share ────────────────────────────
// Share uploads the clip via the sidecar (which needs the logged-in session token)
// and copies the public revu.lol link. If logged out / expired the sidecar returns
// 401+needsLogin; we reveal the inline email→OTP panel and stash the pending clip,
// then upload it after Verify. Mirrors VodPlayerViewModel.ShareClipAsync + the
// ShareLoginPanel email/OTP steps. textContent only; no innerHTML.

let _pendingShareBmId = 0;   // clip awaiting upload after a login completes
let _shareEmail = '';        // email entered in the login panel (carried to verify)
// Backoff for transient share failures (R2/Worker CPU spikes during big concurrent
// uploads). 5 attempts ~= 31s total so a passing storm self-heals before the user
// ever sees the "temporarily unavailable" error chip. See bug_clip_share_concurrent_exceededcpu.
const SHARE_RETRY_DELAYS_MS = [1500, 3000, 6000, 9000, 12000];
const _shareJobs = new Map(); // bookmark id -> queued/uploading/error state
let _shareQueue = [];
let _shareQueueActive = false;
let _shareQueuePaused = false;
let _shareReloadNeeded = false;
const _copyLinkResets = new WeakMap();

async function copyToClipboard(text) {
  if (!_core || typeof text !== 'string' || !text.trim()) return false;
  try {
    // Embedded pages use the native bridge. Browser clipboard promises can be
    // rejected by WebView permissions, so calling writeText is not confirmation.
    const result = await _core.invoke('copy_text_to_clipboard', { text });
    return result?.ok === true;
  } catch (_) {
    // Copy failure must not turn a completed upload into another upload attempt.
    return false;
  }
}

function shareLoginErr(msg) {
  const e = $('vp-sl-err');
  if (!e) return;
  e.textContent = msg || '';
  show(e, !!msg);
}

function shareLoginMsg(msg) {
  const m = $('vp-sl-msg');
  if (!m) return;
  m.textContent = msg || '';
  show(m, !!msg);
}

// Reveal the inline login panel at the email step. Prefills the last-known email.
function openShareLogin(bmId, prefillEmail, message) {
  _pendingShareBmId = Number(bmId) || 0;
  const panel = $('vp-sharelogin');
  if (!panel) return;
  openClipTools();
  show(panel, true);
  show($('vp-sl-email'), true);
  show($('vp-sl-otp'), false);
  shareLoginErr('');
  shareLoginMsg(message || `Log in to publish this clip to ${SITE_HOST}.`);
  const box = $('vp-sl-emailbox');
  if (box) { box.value = prefillEmail || _shareEmail || ''; box.focus(); }
  // The panel renders as a centered popover (CSS .vp-sharelogin[ ... ]:not([hidden]))
  // so it's column-agnostic — no scrollIntoView needed (it would chase the left card).
}

function cancelShareLogin(preserveQueue = false) {
  const bmId = _pendingShareBmId;
  _pendingShareBmId = 0;
  show($('vp-sharelogin'), false);
  shareLoginErr('');
  const code = $('vp-sl-codebox');
  if (code) code.value = '';
  if (!preserveQueue && _shareQueuePaused) {
    _shareQueuePaused = false;
    const current = _shareJobs.get(Number(bmId));
    if (current && current.status === 'needs_login') failShareJob(current, 'Log in to share clips.');
    const queued = _shareQueue.splice(0);
    for (const id of queued) {
      const job = _shareJobs.get(Number(id));
      if (job && job.status !== 'done') failShareJob(job, 'Log in to share queued clips.');
    }
  }
}

async function shareSendCode() {
  if (!_core) return;
  const box = $('vp-sl-emailbox');
  const email = box ? box.value.trim() : '';
  if (!email) { shareLoginErr('Enter an email to continue.'); return; }
  shareLoginErr('');
  shareLoginMsg('Sending a code…');
  try {
    const res = await _core.invoke('auth_login', { payload: { email } });
    _shareEmail = email;
    show($('vp-sl-email'), false);
    show($('vp-sl-otp'), true);
    shareLoginMsg((res && res.info) ? String(res.info) : `Check ${email} for a code.`);
    const code = $('vp-sl-codebox');
    if (code) code.focus();
  } catch (err) {
    shareLoginErr(errText(err));
  }
}

async function shareVerify() {
  if (!_core) return;
  const codeBox = $('vp-sl-codebox');
  const code = codeBox ? codeBox.value.trim() : '';
  if (!code) { shareLoginErr('Paste the code from your email.'); return; }
  shareLoginErr('');
  shareLoginMsg('Verifying…');
  try {
    await _core.invoke('auth_verify', { payload: { code, email: _shareEmail } });
    try { window.top?.dispatchEvent(new CustomEvent('revu:account-changed')); } catch (_) { /* no shell */ }
    // Session persisted server-side — now upload the clip we stashed at Share time.
    const bmId = _pendingShareBmId;
    cancelShareLogin(true);
    refreshSignInHint(); // now signed in — drop the banner
    if (bmId) {
      _shareQueuePaused = false;
      enqueueShare(bmId, { front: true, resetAttempts: true });
    }
  } catch (err) {
    shareLoginErr(errText(err));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shareJob(bmId) {
  const id = Number(bmId) || 0;
  if (!id) return null;
  let job = _shareJobs.get(id);
  if (!job) {
    job = { bmId: id, status: 'idle', attempts: 0, url: '', message: '', copied: false };
    _shareJobs.set(id, job);
  }
  return job;
}

function queueIndex(bmId) {
  return _shareQueue.indexOf(Number(bmId));
}

function queueContains(bmId) {
  return queueIndex(bmId) >= 0;
}

function enqueueShare(bmId, opts = {}) {
  const job = shareJob(bmId);
  if (!job || !_core) return;
  if (job.status === 'done' && job.url) return;
  if (opts.resetAttempts) job.attempts = 0;
  job.status = 'queued';
  job.message = '';
  if (!queueContains(job.bmId)) {
    if (opts.front) _shareQueue.unshift(job.bmId);
    else _shareQueue.push(job.bmId);
  }
  renderShareJob(job);
  processShareQueue();
}

async function processShareQueue() {
  if (_shareQueueActive || _shareQueuePaused) return;
  _shareQueueActive = true;
  try {
    while (_shareQueue.length > 0 && !_shareQueuePaused) {
      const bmId = _shareQueue.shift();
      const job = _shareJobs.get(Number(bmId));
      if (!job || job.status === 'done') continue;
      const result = await uploadShareJob(job);
      if (result === 'needs_login') break;
    }
  } finally {
    _shareQueueActive = false;
  }

  if (!_shareQueuePaused && _shareReloadNeeded) {
    _shareReloadNeeded = false;
    await reloadBookmarks();
  }

  if (!_shareQueuePaused && _shareQueue.length > 0) {
    processShareQueue();
  }
}

// The actual upload. Resolves clip path + champion server-side from the bookmark.
// Called only by the queue runner, so rapid clicks never overlap uploads.
async function uploadShareJob(job) {
  if (!_core || !job || !job.bmId) return 'failed';
  const champ = (_vod && _vod.championName) ? _vod.championName : '';
  for (;;) {
    job.status = 'uploading';
    job.message = '';
    job.progress = '';
    renderShareJob(job);
    try {
      const res = await _core.invoke('share_clip', {
        payload: { gameId: _gameId, bookmarkId: Number(job.bmId), championName: champ },
      });
      if (res && res.ok === false) {
        const message = res.error ? String(res.error) : 'Share failed.';
        if (res.needsLogin) return pauseShareQueueForLogin(job, message);
        const retryable = typeof res.retryable === 'boolean' ? res.retryable : isRetryableShareError(message);
        if (await retryShareJob(job, message, '', retryable)) continue;
        failShareJob(job, message);
        return 'failed';
      }
      let url = res && (res.url || res.shareUrl) ? String(res.url || res.shareUrl) : '';
      if (!url && res && res.accepted) {
        // 3.14: the upload runs as a sidecar job; its result arrives over SSE.
        const outcome = await waitForShareOutcome(job);
        if (outcome === 'cancelled') return 'failed';
        if (outcome.error) {
          const err = outcome.error, message = err.message || 'Share failed.';
          if (err.needsLogin) return pauseShareQueueForLogin(job, message);
          if (await retryShareJob(job, message, '', err.retryable === true)) continue;
          failShareJob(job, message);
          return 'failed';
        }
        url = outcome.url;
      }
      if (!url) {
        failShareJob(job, 'Share finished, but no link came back.');
        return 'failed';
      }
      const copied = await copyToClipboard(url);
      job.status = 'done';
      job.url = url;
      job.copied = copied;
      job.message = copied ? 'Link copied.' : 'Shared. Use Copy to copy the link.';
      renderShareJob(job);
      _shareReloadNeeded = true;
      return 'done';
    } catch (err) {
      const raw = (err && err.message) ? err.message : String(err);
      const message = errText(err) || 'Share failed.';
      if (/401|needsLogin|logged in|log in/i.test(raw)) {
        return pauseShareQueueForLogin(job, message);
      }
      // A share that timed out on the client may still be running; never start it twice.
      const timedOut = /timeout|timed out|aborted/i.test(raw);
      if (!timedOut && await retryShareJob(job, message, raw)) continue;
      failShareJob(job, message);
      console.error('[vodplayer] share_clip failed:', err);
      return 'failed';
    }
  }
}

// Waits for the accepted sidecar job: { url } | { error } | 'cancelled'.
async function waitForShareOutcome(job) {
  const wait = waitForShareJob({ bookmarkId: Number(job.bmId), invoke: _core.invoke, onProgress: (detail) => {
    const label = shareProgressLabel(detail);
    if (label && job.status === 'uploading' && !job.cancelled) { job.progress = label; renderShareJob(job); }
  } });
  job.cancelWait = wait.cancel;
  try { return { url: (await wait.promise).url }; }
  catch (error) { return job.cancelled ? 'cancelled' : { error }; }
  finally { job.cancelWait = null; }
}

// The clip was deleted: forget its share job without reporting a failure.
function cancelShareJob(bmId) {
  const id = Number(bmId), job = _shareJobs.get(id);
  if (!job) return;
  job.cancelled = true;
  if (job.cancelWait) job.cancelWait();
  _shareQueue = _shareQueue.filter(queued => queued !== id);
  _shareJobs.delete(id);
  renderShareBanner();
}

function pauseShareQueueForLogin(job, message) {
  _shareQueuePaused = true;
  _pendingShareBmId = Number(job.bmId) || 0;
  job.status = 'needs_login';
  job.message = message || 'Log in to share clips.';
  renderShareJob(job);
  openShareLogin(job.bmId, _shareEmail);
  return 'needs_login';
}

function isRetryableShareError(message, raw) {
  const s = `${message || ''} ${raw || ''}`;
  if (/clip file not found|too large|90s|90 seconds|only mp4|only webm|not found|log in|logged in|unauthorized/i.test(s)
    || /up to 10 minutes|2 GB max|still uploading|limit reached|quota|Narration changed|MP4 and WebM|missing/i.test(s)) {
    return false;
  }
  return /temporarily unavailable|try again|too many uploads|wait a moment|timeout|timed out|request failed|couldn'?t reach|502|503|504|429/i.test(s);
}

async function retryShareJob(job, message, raw, retryable = isRetryableShareError(message, raw)) {
  if (!retryable || job.cancelled || job.attempts >= SHARE_RETRY_DELAYS_MS.length) {
    return false;
  }
  const delay = SHARE_RETRY_DELAYS_MS[job.attempts];
  job.attempts += 1;
  job.status = 'retry_wait';
  job.message = `Temporary share issue. Retrying ${job.attempts}/${SHARE_RETRY_DELAYS_MS.length} in ${Math.ceil(delay / 1000)}s.`;
  renderShareJob(job);
  await sleep(delay);
  return true;
}

function failShareJob(job, message) {
  job.status = 'error';
  job.message = message || 'Share failed.';
  renderShareJob(job);
}

// Entry from a row's Share button (unshared rows only — once shared the button is a
// "Shared" indicator and the dedicated Copy button handles copying).
function shareClip(btn) {
  const bmId = Number(btn && btn.dataset && btn.dataset.shareBmId) || 0;
  if (!bmId) return;
  if (btn.dataset.shareUrl) return; // already shared — Copy button owns copying
  if (!_core) return;
  const existing = _shareJobs.get(bmId);
  if (existing && existing.status === 'needs_login') {
    openShareLogin(bmId, _shareEmail);
    return;
  }
  enqueueShare(bmId, { resetAttempts: existing && existing.status === 'error' });
}

// Copy an already-shared clip's link from the dedicated Copy button.
async function copyClipLink(btn) {
  if (!btn || btn.disabled) return false;
  const url = (btn && btn.dataset && btn.dataset.shareUrl) || '';
  if (!url.trim()) return false;
  clearTimeout(_copyLinkResets.get(btn));
  _copyLinkResets.delete(btn);
  const span = btn.querySelector('span');
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  if (span) span.textContent = 'Copying…';
  try {
    const copied = await copyToClipboard(url);
    btn.title = copied ? 'Copy link' : 'Copy failed. Please try again.';
    if (span) span.textContent = copied ? 'Copied' : 'Copy failed';
    if (copied) {
      _copyLinkResets.set(btn, setTimeout(() => {
        if (span) span.textContent = 'Copy';
        _copyLinkResets.delete(btn);
      }, 1600));
    }
    return copied;
  } finally {
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
  }
}

// Set the share button's LABEL span (so the icon survives). Rows re-render, so query.
function shareBtnFor(bmId) {
  return document.querySelector(`.vp-share-btn[data-share-bm-id="${bmId}"]`);
}
function shareWrapFor(bmId) {
  const btn = shareBtnFor(bmId);
  return btn ? btn.closest('.vp-bm-share') : null;
}
function setShareLabel(btn, text) {
  const span = btn && btn.querySelector('.vp-share-lbl');
  if (span) span.textContent = text; else if (btn) btn.textContent = text;
}
function setShareBtnState(bmId, label, opts = {}) {
  const btn = shareBtnFor(bmId);
  if (!btn) return;
  btn.disabled = !!opts.disabled;
  btn.title = opts.title || '';
  btn.classList.toggle('is-queued', opts.state === 'queued');
  btn.classList.toggle('is-uploading', opts.state === 'uploading');
  btn.classList.toggle('is-error', opts.state === 'error');
  btn.classList.toggle('is-shared', opts.state === 'shared');
  if (label) setShareLabel(btn, label);
}
function setShareStatusChip(bmId, text, isErr) {
  const wrap = shareWrapFor(bmId);
  const urlEl = wrap ? wrap.querySelector('.vp-share-url') : null;
  if (!urlEl) return;
  urlEl.textContent = text || '';
  urlEl.classList.toggle('is-status', !!text && !/^https?:\/\//i.test(text));
  urlEl.classList.toggle('err', !!isErr);
  show(urlEl, !!text);
}
function setShareCopyVisible(bmId, url, visible) {
  const wrap = shareWrapFor(bmId);
  const copyBtn = wrap ? wrap.querySelector('.vp-copy-btn') : null;
  if (!copyBtn) return;
  copyBtn.dataset.shareUrl = url || '';
  show(copyBtn, !!visible);
}
function renderShareJobForRow(bmId, alreadyShared) {
  const job = _shareJobs.get(Number(bmId));
  if (!job) return;
  if (alreadyShared && job.status !== 'queued' && job.status !== 'uploading' && job.status !== 'retry_wait') {
    _shareJobs.delete(Number(bmId));
    return;
  }
  renderShareJob(job);
}
// The global, tab-agnostic share-queue summary. The per-row chips (renderShareJob)
// only exist for the focused objective's moments, so they vanish when you switch
// tabs; this banner is the one place the whole queue stays visible. Summarizes
// every NON-done job in _shareJobs (done jobs are pruned by renderShareJobForRow).
function renderShareBanner() {
  const bar = $('vp-sharebar');
  if (!bar) return;
  const txtEl = $('vp-sharebar-txt');
  const retryBtn = $('vp-sharebar-retry');

  let uploading = 0, queued = 0, retrying = 0, failed = 0, needsLogin = 0;
  for (const job of _shareJobs.values()) {
    switch (job.status) {
      case 'uploading': uploading++; break;
      case 'queued': queued++; break;
      case 'retry_wait': retrying++; break;
      case 'error': failed++; break;
      case 'needs_login': needsLogin++; break;
      default: break; // 'done'/'idle' don't keep the banner up
    }
  }
  const active = uploading + queued + retrying;

  // Nothing pending and nothing to report — hide.
  if (active === 0 && failed === 0 && needsLogin === 0) { show(bar, false); return; }

  bar.classList.toggle('is-error', active === 0 && (failed > 0 || needsLogin > 0));
  bar.classList.remove('is-done');
  if (retryBtn) show(retryBtn, failed > 0);

  const parts = [];
  if (uploading) parts.push(`${uploading} uploading`);
  if (retrying) parts.push(`${retrying} retrying`);
  if (queued) parts.push(`${queued} queued`);
  let msg;
  if (active > 0) {
    msg = 'Sharing clips. Long clips can take several minutes to upload.';
  } else {
    const bits = [];
    if (failed) bits.push(`${failed} share${failed === 1 ? '' : 's'} failed`);
    if (needsLogin) bits.push(`${needsLogin} need${needsLogin === 1 ? 's' : ''} sign-in`);
    msg = bits.join(' · ') + '.';
  }
  if (txtEl) txtEl.textContent = msg;
  show(bar, true);
}

// Re-enqueue every job sitting in the error state (the banner's "Retry failed").
function retryAllFailedShares() {
  for (const job of _shareJobs.values()) {
    if (job.status === 'error') enqueueShare(job.bmId, { resetAttempts: true });
  }
}

function renderShareJob(job) {
  renderShareBanner();
  if (!job) return;
  const bmId = Number(job.bmId);
  const pos = queueIndex(bmId) + 1;
  if (job.status === 'queued') {
    setShareBtnState(bmId, pos > 0 ? `Queued #${pos}` : 'Queued', { disabled: true, state: 'queued' });
    setShareStatusChip(bmId, 'Uploads run one at a time.', false);
    setShareCopyVisible(bmId, '', false);
  } else if (job.status === 'uploading') {
    setShareBtnState(bmId, 'Uploading…', { disabled: true, state: 'uploading' });
    setShareStatusChip(bmId, job.progress || 'Uploading now. Other shares will wait.', false);
    setShareCopyVisible(bmId, '', false);
  } else if (job.status === 'retry_wait') {
    setShareBtnState(bmId, 'Retrying…', { disabled: true, state: 'uploading', title: job.message });
    setShareStatusChip(bmId, job.message, false);
    setShareCopyVisible(bmId, '', false);
  } else if (job.status === 'needs_login') {
    setShareBtnState(bmId, 'Log in to share', { disabled: false, state: 'error', title: job.message });
    setShareStatusChip(bmId, job.message || 'Log in to share clips.', true);
    setShareCopyVisible(bmId, '', false);
  } else if (job.status === 'error') {
    setShareBtnState(bmId, 'Retry share', { disabled: false, state: 'error', title: job.message });
    setShareStatusChip(bmId, job.message || 'Share failed.', true);
    setShareCopyVisible(bmId, '', false);
  } else if (job.status === 'done' && job.url) {
    setShareBtnDone(bmId, job.url, job.copied);
    setShareStatusChip(bmId, job.url, false);
  }
}
function setShareBtnDone(bmId, url, copied) {
  const btn = shareBtnFor(bmId);
  if (btn) {
    btn.disabled = false;
    btn.dataset.shareUrl = url;
    btn.classList.add('is-shared');
    btn.classList.remove('is-queued', 'is-uploading', 'is-error');
    setShareLabel(btn, 'Shared');
  }
  // Reveal + arm the dedicated Copy-link button now that a URL exists.
  setShareCopyVisible(bmId, url, true);
}

// A displayable error string. The platform layer owns host-prefix cleanup.
function errText(err) {
  return (err && err.message) ? err.message : String(err);
}

// Delegated WRITE handler — kept separate from the transport handler so it can be
// async. Add button + per-row delete.
document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('[data-action]');
  if (!t) return;
  const action = t.dataset.action;
  if (action === 'add_bookmark') {
    ev.preventDefault();
    await addBookmark();
  } else if (action === 'open_bookmark') {
    ev.preventDefault();
    openBookmarkTools();
  } else if (action === 'open_clip') {
    ev.preventDefault();
    openClipTools({ focusNote: _clipIn >= 0 && _clipOut >= 0 });
  } else if (action === 'close_composer') {
    ev.preventDefault();
    closeComposer();
  } else if (action === 'make_clip_from_bookmark') {
    ev.preventDefault();
    ev.stopPropagation();
    makeClipFromBookmark(t.dataset.bmId);
  } else if (action === 'delete_bookmark') {
    ev.preventDefault();
    await deleteBookmark(t.dataset.bmId, t.closest('.moment')?.dataset.momentKey);
  } else if (action === 'retry_moment_write') {
    ev.preventDefault();
    await retryMomentWrite(t.dataset.momentKey);
  } else if (action === 'clip_in') {
    ev.preventDefault();
    setClipIn();
  } else if (action === 'clip_out') {
    ev.preventDefault();
    setClipOut();
  } else if (action === 'clip_clear') {
    ev.preventDefault();
    clearClip();
  } else if (action === 'clip_qual') {
    ev.preventDefault();
    setClipQuality(t.dataset.q || '');
  } else if (action === 'clip_save') {
    ev.preventDefault();
    await saveClip();
  } else if (action === 'autoclip_current') {
    ev.preventDefault();
    await runAutoClipForObjective(t.dataset.objId || null);
  } else if (action === 'autoclip_objective') {
    ev.preventDefault();
    ev.stopPropagation(); // don't let the objective tab's switch-frame click fire
    await runAutoClipForObjective(t.dataset.objId);
  } else if (action === 'share_clip') {
    ev.preventDefault();
    ev.stopPropagation(); // don't let the row's jump fire
    await shareClip(t);
  } else if (action === 'copy_clip_link') {
    ev.preventDefault();
    ev.stopPropagation(); // don't let the row's jump fire
    await copyClipLink(t);
  } else if (action === 'delete_clip') {
    ev.preventDefault();
    ev.stopPropagation(); // don't let the row's jump fire
    await deleteClip(t);
  } else if (action === 'narrate_clip') {
    ev.preventDefault();
    ev.stopPropagation(); // don't let the row's jump fire
    openNarrationFor(t);
  } else if (action === 'transcript_seek') {
    ev.preventDefault();
    ev.stopPropagation();
    seekTranscriptLine(t);
  } else if (action === 'transcript_retry') {
    ev.preventDefault();
    ev.stopPropagation();
    await retryTranscript(t);
  } else if (action === 'transcript_signin') {
    ev.preventDefault();
    ev.stopPropagation();
    // Signing in is enough: the sidecar sweep transcribes pending narrations and SSE refreshes rows.
    openTranscriptLogin();
  } else if (action === 'share_send_code') {
    ev.preventDefault();
    await shareSendCode();
  } else if (action === 'share_verify') {
    ev.preventDefault();
    await shareVerify();
  } else if (action === 'share_login_cancel') {
    ev.preventDefault();
    cancelShareLogin();
  }
});

// Per-row note edit: save on blur or Enter. Listens at document level (the rows
// are re-rendered on every reload, so per-element listeners would leak). Blur does
// not bubble, so this listens in the capture phase. Unchanged text never writes.
document.addEventListener('blur', (ev) => {
  if (isMomentNote(ev.target)) queueNoteSave(ev.target);
}, true);

// Objective/prompt tag picker: attach/detach on change. The encoded value carries
// objective + optional prompt. Two write routes — evidence rows (auto-moments +
// evidence-backed clips) go through set_evidence_objective (+ set_evidence_prompt);
// plain clip-bookmarks (no evidence id) go through set_bookmark_tag.
document.addEventListener('change', (ev) => {
  // Quick Bookmark / Clip pickers: no write here — they just set the objective the NEXT
  // bookmark/clip inherits. Mark the picker user-controlled so frame switches stop
  // auto-syncing it (the user has made an explicit choice — P-034). The two pickers track
  // their override state independently.
  const bmSel = ev.target.closest && ev.target.closest('#vp-bm-obj');
  if (bmSel) { _bmObjUserSet = true; return; }
  const clipSel = ev.target.closest && ev.target.closest('#vp-clip-obj');
  if (clipSel) { _clipObjUserSet = true; return; }
  const sel = ev.target.closest && ev.target.closest('.vp-ev-obj');
  if (!sel) return;
  ev.stopPropagation();
  saveMomentTag(sel);
});

// ── Clip tool (I/O in-out points, quality, ffmpeg extract via Save Clip) ──────
// Mirrors the WinUI VodPlayerViewModel clip flow: I/O set the in/out points to the
// current video time, quality chips pick good/neutral/bad, Save Clip POSTs to the
// sidecar (ffmpeg → clip-backed bookmark + evidence). No-ops in preview.

function clipHint(msg, isErr) {
  const h = $('vp-clip-hint');
  if (!h) return;
  h.textContent = msg || '';
  h.classList.toggle('err', !!isErr);
  show(h, !!msg);
  if (msg && _composerKind === 'clip') $('vp-composer-body').scrollTop = 0;
}

const MAX_CLIP_SECONDS = 600;
const CLIP_TOO_LONG = 'Clips can be up to 10 minutes.';

// Reflect the in/out range + Save enablement into the Clip card.
function renderClipState() {
  const inBtn = $('vp-clip-in');
  const outBtn = $('vp-clip-out');
  const clearBtn = $('vp-clip-clear');
  const saveBtn = $('vp-clip-save');
  const rangeEl = $('vp-clip-range');

  if (inBtn) inBtn.classList.toggle('is-set', _clipIn >= 0);
  if (outBtn) outBtn.classList.toggle('is-set', _clipOut >= 0);

  const hasRange = _clipIn >= 0 && _clipOut >= 0 && Math.abs(_clipOut - _clipIn) >= 1;
  if (rangeEl) {
    if (_clipIn >= 0 || _clipOut >= 0) {
      const a = _clipIn >= 0 ? clock(Math.min(_clipIn, _clipOut < 0 ? _clipIn : _clipOut)) : '--:--';
      const b = _clipOut >= 0 ? clock(Math.max(_clipOut, _clipIn < 0 ? _clipOut : _clipIn)) : '--:--';
      rangeEl.textContent = `${a} → ${b}`;
    } else {
      rangeEl.textContent = '';
    }
  }
  if (clearBtn) show(clearBtn, _clipIn >= 0 || _clipOut >= 0);
  const tooLong = hasRange && Math.abs(_clipOut - _clipIn) > MAX_CLIP_SECONDS;
  if (saveBtn) saveBtn.disabled = !hasRange || tooLong || _clipBusy;
  if (tooLong && $('vp-clip-hint')?.textContent !== CLIP_TOO_LONG) clipHint(CLIP_TOO_LONG, true);
  else if (!tooLong && $('vp-clip-hint')?.textContent === CLIP_TOO_LONG) clipHint('');

  // Quality chip selection visuals.
  document.querySelectorAll('#vp-clip-qual .q').forEach((q) => {
    q.classList.toggle('on', q.dataset.q === _clipQuality);
  });

  renderClipOverlay();
  if (_composerKind === 'clip') renderComposerContext();
}

// Draw the In/Out clip markers (and the band between them) onto the event
// timeline so setting Start/End is visible there, not just in the Clip card.
// Positions are % of duration; flags clamp to [0,100] so they never overflow.
function renderClipOverlay() {
  const band = $('vp-clip-band');
  const flagIn = $('vp-clip-flag-in');
  const flagOut = $('vp-clip-flag-out');
  if (!band && !flagIn && !flagOut) return;

  const v = video();
  const dur = _T?.duration || (_vod && _vod.gameDurationSeconds) || 0;
  const pct = (s) => (dur > 0 ? Math.max(0, Math.min(100, (s / dur) * 100)) : 0);

  if (flagIn) {
    const on = _clipIn >= 0;
    show(flagIn, on);
    if (on) flagIn.style.left = `${pct(_clipIn)}%`;
  }
  if (flagOut) {
    const on = _clipOut >= 0;
    show(flagOut, on);
    if (on) flagOut.style.left = `${pct(_clipOut)}%`;
  }
  if (band) {
    const both = _clipIn >= 0 && _clipOut >= 0;
    show(band, both);
    if (both) {
      const a = pct(Math.min(_clipIn, _clipOut));
      const b = pct(Math.max(_clipIn, _clipOut));
      band.style.left = `${a}%`;
      band.style.width = `${Math.max(0, b - a)}%`;
    }
  }
}

function leaveCinema() {
  if (_T?.isExpanded()) _T.toggleEnlarge();
}

// Move the existing editors into one visible dock, preserving their input nodes,
// draft values and listeners. Staying inside vp-wrap also keeps cinema's focus
// containment intact. Closing returns each editor to its normal page location.
let _composerKind = null;
let _composerHome = null;
let _bookmarkTime = null;

function returnComposerEditor() {
  if (!_composerHome) return;
  // Closing or switching away from an empty bookmark abandons its captured
  // time. Unfinished notes keep their original moment when reopened.
  if (_composerKind === 'bookmark' && !$('vp-bm-note')?.value.trim()) _bookmarkTime = null;
  const { element, parent, next } = _composerHome;
  if (parent) parent.insertBefore(element, next?.parentNode === parent ? next : null);
  _composerHome = null;
  renderNoteWhen();
}

function openComposer(kind, { focusNote = false } = {}) {
  const dock = $('vp-composer');
  const element = $(kind === 'clip' ? 'vp-clip-tools' : 'vp-bookmark-tools');
  if (!dock || !element) return;
  if (_composerKind !== kind) {
    returnComposerEditor();
    _composerHome = { element, parent: element.parentNode, next: element.nextSibling };
    $('vp-composer-body')?.appendChild(element);
  }
  _composerKind = kind;
  if (kind === 'clip') element.open = true;
  show(dock, true);
  $('vp-composer-body').scrollTop = 0;
  $('vp-wrap')?.classList.add('vp-composing');
  $('vp-compose-clip')?.setAttribute('aria-pressed', String(kind === 'clip'));
  $('vp-compose-bookmark')?.setAttribute('aria-pressed', String(kind === 'bookmark'));
  renderComposerContext();
  if (focusNote) {
    _T?.pause();
    $(kind === 'clip' ? 'vp-clip-note' : 'vp-bm-note')?.focus({ preventScroll: true });
  }
}

function renderComposerContext() {
  renderNoteWhen();
  const context = $('vp-composer-context');
  if (!context) return;
  context.textContent = _composerKind === 'bookmark'
    ? (_bookmarkTime !== null ? `Bookmark at ${clock(_bookmarkTime)}` : 'Bookmark')
    : _clipIn >= 0 && _clipOut < 0 ? `Clip starts at ${clock(_clipIn)} · Press O to finish`
    : _clipIn >= 0 && _clipOut >= 0 ? `Clip · ${clock(Math.min(_clipIn, _clipOut))} to ${clock(Math.max(_clipIn, _clipOut))}`
    : 'Press I to start, then O to finish your clip';
}

function closeComposer() {
  returnComposerEditor();
  _composerKind = null;
  show($('vp-composer'), false);
  $('vp-wrap')?.classList.remove('vp-composing');
  $('vp-play')?.focus({ preventScroll: true });
}

function openClipTools({ focusNote = false } = {}) {
  openComposer('clip', { focusNote });
}

function openBookmarkTools() {
  // An empty editor can also be restored from an earlier visit to this match.
  if (_bookmarkTime === null || !$('vp-bm-note')?.value.trim()) {
    _bookmarkTime = Math.max(0, Math.floor(_T?.currentTime || 0));
  }
  bmHint('');
  openComposer('bookmark', { focusNote: true });
}

function showSavedMoments(filter) {
  if (filter) _bmFilter = filter;
  const saved = $('vp-saved-moments');
  if (saved) { saved.dataset.initialized = '1'; saved.open = true; }
  renderMoments();
}

function setClipIn() {
  _clipIn = Math.max(0, Math.floor(_T?.currentTime || 0));
  _clipOut = -1;
  clipHint('');
  renderClipState();
  openClipTools();
}
function setClipOut() {
  _clipOut = Math.max(0, Math.floor(_T?.currentTime || 0));
  clipHint('');
  renderClipState();
  openClipTools({ focusNote: true });
}
function clearClip() {
  _clipIn = -1; _clipOut = -1; _clipQuality = '';
  const note = $('vp-clip-note');
  if (note) note.value = '';
  const obj = $('vp-clip-obj'); // reset the clip's objective/prompt picker to "none"
  if (obj) obj.value = '';
  clipHint('');
  // A fresh clip starts over: drop any per-clip objective override so the picker
  // re-follows the focused objective (the next clip auto-ties to what's in focus).
  _clipObjUserSet = false;
  populateObjectivePicker();
  renderClipState();
}
function setClipQuality(q) {
  _clipQuality = _clipQuality === q ? '' : q; // re-tap clears
  renderClipState();
}

function saveClip() {
  return _viewWrites.run('clip', saveClipNow);
}

async function saveClipNow() {
  if (_clipBusy) return;
  openClipTools();
  const hasRange = _clipIn >= 0 && _clipOut >= 0 && Math.abs(_clipOut - _clipIn) >= 1;
  if (!hasRange) { clipHint('Set an In and Out point first (I / O).', true); return; }
  if (Math.abs(_clipOut - _clipIn) > MAX_CLIP_SECONDS) { clipHint(CLIP_TOO_LONG, true); return; }
  if (!_core || _gameId <= 0) { clipHint('Preview only; no backend to export to.', false); return; }
  if (!_vod || !_vod.filePath) { clipHint('No recording on disk to clip from.', true); return; }
  const submittedDraft = captureVodViewState().clip;

  const startTimeS = Math.min(_clipIn, _clipOut);
  const endTimeS = Math.max(_clipIn, _clipOut);
  const noteEl = $('vp-clip-note');
  const note = noteEl ? noteEl.value.trim() : '';
  // Tag the clip to the Clip card's own picker (objective or prompt), or (when
  // framed, no explicit pick) the focused objective — otherwise a framed clip saves
  // untagged and the focused-panel filter hides it, so it "doesn't show" (P-034).
  const { objectiveId, promptId } = resolveSaveTag('vp-clip-obj');

  _clipBusy = true;
  renderClipState();
  clipHint(endTimeS - startTimeS > 90 ? 'Saving clip... Long clips can take a minute to save.' : 'Saving clip...', false);
  try {
    const payload = {
      gameId: _gameId,
      vodPath: _vod.filePath,
      championName: _vod.championName || '',
      startTimeS,
      endTimeS,
      note,
      quality: _clipQuality,
    };
    if (objectiveId) payload.objectiveId = objectiveId;
    if (promptId) payload.promptId = promptId;
    const res = await _core.invoke('extract_clip', { payload });
    if (res && res.ok) {
      const qualMsg = payload.quality ? ` as ${payload.quality}` : '';
      if (sameVodDraft(captureVodViewState().clip, submittedDraft)) {
        clearClip();
        if (_composerKind === 'clip') $('vp-composer-close')?.focus({ preventScroll: true });
      }
      clipHint(`Clip saved${qualMsg} (${clock(startTimeS)} to ${clock(endTimeS)}).`, false);
      await reloadBookmarks();
      showSavedMoments('clips');
    } else {
      clipHint((res && res.error) || 'Clip save failed.', true);
    }
  } catch (err) {
    // The sidecar returns "...ffmpeg..." in the message when it isn't installed.
    const msg = String(err && err.message ? err.message : err);
    const known = msg.match(KNOWN_CLIP_ERROR);
    clipHint(known ? known[0] : /ffmpeg/i.test(msg) ? 'Clip save failed; is ffmpeg installed?' : 'Clip save failed.', true);
    console.error('[vodplayer] extract_clip failed:', err);
  } finally {
    _clipBusy = false;
    renderClipState();
  }
}

// ── Auto-clip objectives (focused/all objective events, on-demand) ───────────
// The Clip panel always carries the discoverable control when a recording is loaded.
// Framed clicks target the focused objective; unframed clicks omit objectiveId so the
// sidecar clips all objective-tied events. The active objective tab keeps its compact
// shortcut for the same per-objective path. Idempotent server-side.

// Set the auto-clip status line (persisted in state so it survives objbar re-renders).
function setAutoClipHint(msg, isErr) {
  _autoClipHintMsg = msg || '';
  _autoClipHintErr = !!isErr;
  const h = $('vp-objclip-hint');
  if (h) {
    h.textContent = _autoClipHintMsg;
    h.classList.toggle('err', _autoClipHintErr);
    h.hidden = !_autoClipHintMsg;
  }
  renderAutoClipPanel();
}

async function runAutoClipForObjective(objId) {
  if (_autoClipBusy) return;
  openClipTools();
  const hasObjId = objId != null && objId !== '';
  const oid = hasObjId ? Number(objId) : null;
  if (hasObjId && !oid) return;
  if (!_core || _gameId <= 0) { setAutoClipHint('Preview only; no backend to clip to.', false); return; }
  if (!_vod || !_vod.filePath) { setAutoClipHint('No recording on disk to clip from.', true); return; }
  if (!_autoClipEnabled) { setAutoClipHint('Turn on "Auto-clip objective events" in Settings first.', true); return; }

  // Same clippable count the button/panel showed (away fights excluded), so this
  // pre-check agrees with what the sidecar will actually clip.
  const count = oid ? clippableMarkerCountForObjective(oid) : objectiveTiedEventCount();
  if (count <= 0) {
    setAutoClipHint(oid ? 'No tied events for the focused objective in this game.' : 'No objective-tied events in this game.', false);
    return;
  }

  _autoClipBusy = true;
  setAutoClipHint('Auto-clipping… this can take a moment.', false);
  renderObjBar();   // reflect the disabled/busy button label
  renderAutoClipPanel();
  try {
    const payload = { gameId: _gameId };
    if (oid) payload.objectiveId = oid;
    const res = await _core.invoke('auto_clip_objectives', { payload });
    // Its finished event may still be on the way; it must not report the same batch again.
    if (res && res.batch) _autoClipReportedBatch = String(res.batch);
    if (res && res.ok) {
      const created = Number(res.created || 0);
      const skipped = Number(res.skipped || 0);
      if (created > 0) {
        const extra = skipped > 0 ? ` (${skipped} skipped)` : '';
        setAutoClipHint(`Saved ${created} clip${created === 1 ? '' : 's'}${extra}.`, false);
        await reloadBookmarks();
        showSavedMoments('clips');
        window.dispatchEvent(new CustomEvent('revu:first-review-autoclip-done', {
          detail: { gameId: _gameId, objectiveId: oid || null, created, skipped },
        }));
      } else if (res.reason === 'disabled') {
        setAutoClipHint('Turn on "Auto-clip objective events" in Settings first.', true);
      } else if (res.reason === 'no_vod') {
        setAutoClipHint('No recording on disk to clip from.', true);
      } else {
        setAutoClipHint('Nothing new to clip. These events are already clipped.', false);
      }
    } else {
      setAutoClipHint((res && res.error) || 'Auto-clip failed.', true);
    }
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    // The batch is accepted work in the sidecar: a request deadline only means this page
    // stopped waiting. Its autoClipProgress event re-reads the clips when it finishes.
    if (/timeout|timed out|aborted/i.test(msg)) setAutoClipHint('Still clipping in the background. New clips appear here when they are ready.', false);
    // Another objective's batch for this game is still running (it outlived its request).
    else if (/already running/i.test(msg)) setAutoClipHint('Auto-clip is already running for this game. Try again when it finishes.', false);
    else setAutoClipHint(/ffmpeg/i.test(msg) ? 'Auto-clip failed; is ffmpeg installed?' : 'Auto-clip failed.', true);
    console.error('[vodplayer] auto_clip_objectives failed:', err);
    // Clips saved before the error or deadline are already on disk; show them.
    await reloadBookmarks();
  } finally {
    _autoClipBusy = false;
    renderObjBar();   // restore the button + show the persisted hint
    renderAutoClipPanel();
  }
}

// autoClipProgress (forwarded by the shell): live progress while this page waits, and the
// result of a batch that outlived its request (re-read the clips, finish the first-review
// step). A waiting request reports its own result, and a batch it already reported is
// ignored when its finished event arrives after the reply.
function onAutoClipProgress(ev) {
  const d = (ev && ev.detail) || {};
  if (Number(d.gameId) !== _gameId || _gameId <= 0) return;
  if (!d.finished) {
    const total = Number(d.total || 0);
    if (_autoClipBusy && total > 0) setAutoClipHint(`Auto-clipping… ${Number(d.done || 0)} of ${total} done.`, false);
    return;
  }
  if (_autoClipBusy) return;
  if (d.batch && String(d.batch) === _autoClipReportedBatch) return;
  const created = Number(d.created || 0);
  if (d.ok && created > 0) {
    setAutoClipHint(`Saved ${created} clip${created === 1 ? '' : 's'}.`, false);
    window.dispatchEvent(new CustomEvent('revu:first-review-autoclip-done', {
      detail: { gameId: _gameId, objectiveId: d.objectiveId || null, created, skipped: Number(d.skipped || 0) },
    }));
  } else if (!d.ok) {
    setAutoClipHint('Auto-clip failed.', true);
  }
  reloadBookmarks();
}
window.addEventListener('revu:auto-clip-progress', onAutoClipProgress);

// Click the seek bar to scrub.
// ── Timeline zoom + pan ───────────────────────────────────────────────────────
// Ctrl+wheel zooms the event timeline centered on the cursor; the content track grows
// wider than its viewport (--tl-zoom) and is panned with a pixel offset (--tl-pan).
// Drag-to-pan moves it (with a threshold so a plain click still seeks). Zoom + pan
// PERSIST across objective switches; reset only on reload. All event/playhead/clip
// positions are left:% inside .vp-tl-content, so they scale automatically.
const TL_ZOOM_MIN = 1;
const TL_ZOOM_MAX = 12;
let _tlZoom = 1;     // 1 = whole game fills the viewport
let _tlPan = 0;      // px the content is shifted left (<= 0). 0 = start at left edge.

// Clamp pan so the content can't be dragged past either edge of the viewport.
function clampPan() {
  const seek = $('vp-seek');
  if (!seek) return;
  const vw = seek.clientWidth;
  const contentW = vw * _tlZoom;
  const minPan = Math.min(0, vw - contentW); // most-negative (right edge flush)
  if (_tlPan > 0) _tlPan = 0;
  if (_tlPan < minPan) _tlPan = minPan;
}

// Write the zoom/pan to the DOM + badge. Called after any zoom/pan change.
function applyTimelineZoom() {
  const seek = $('vp-seek');
  const content = $('vp-tl-content');
  if (!seek || !content) return;
  if (_tlZoom < TL_ZOOM_MIN) _tlZoom = TL_ZOOM_MIN;
  if (_tlZoom > TL_ZOOM_MAX) _tlZoom = TL_ZOOM_MAX;
  clampPan();
  content.style.setProperty('--tl-zoom', String(_tlZoom));
  content.style.setProperty('--tl-pan', `${_tlPan}px`);
  const zoomed = _tlZoom > 1.001;
  seek.classList.toggle('is-zoomed', zoomed);
  // The game-clock ticks live in the content, so they zoom and pan with it.
  const badge = $('vp-tl-zoom');
  if (badge) { badge.textContent = `${_tlZoom.toFixed(1)}×`; show(badge, zoomed); }
}

// Zoom by a factor, keeping the timeline-content point under `anchorClientX` fixed.
// Returns whether the zoom changed.
function zoomTimelineAt(anchorClientX, factor) {
  const seek = $('vp-seek');
  if (!seek) return false;
  const rect = seek.getBoundingClientRect();
  const x = anchorClientX - rect.left;                 // cursor x within the viewport
  const contentXBefore = (x - _tlPan) / _tlZoom;       // game-fraction px under cursor
  const prev = _tlZoom;
  _tlZoom = Math.max(TL_ZOOM_MIN, Math.min(TL_ZOOM_MAX, _tlZoom * factor));
  if (_tlZoom === prev) return false;
  // Solve new pan so the same content point stays under the cursor.
  _tlPan = x - contentXBefore * _tlZoom;
  if (_tlZoom <= 1.001) { _tlZoom = 1; _tlPan = 0; } // snapped back to whole game
  applyTimelineZoom();
  return true;
}

function resetTimelineZoom() { _tlZoom = 1; _tlPan = 0; applyTimelineZoom(); }

// Map a click's clientX to a game fraction [0,1], accounting for zoom + pan.
function timelineFractionFromClientX(clientX) {
  const seek = $('vp-seek');
  const rect = seek.getBoundingClientRect();
  const x = clientX - rect.left;
  const contentX = x - _tlPan;                 // x within the (wider) content
  return Math.max(0, Math.min(1, contentX / (rect.width * _tlZoom)));
}

function wireSeekBar() {
  const seek = $('vp-seek');
  const markers = $('vp-markers');
  // One resolver (timeline-hover.mjs over timeline-event-hit.mjs) decides both what
  // the hover ring and clock-row chip show and what a click or right-click does: an
  // event only on its drawn mark or label, the exact pointer time everywhere else.
  const hover = createTimelineHover({ seek, markers, chip: $('vp-tl-hover'), text: $('vp-tl-hover-text'),
    hint: $('vp-tl-hover-hint'), clock, zoom: () => _tlZoom, secondsAt: clientX => {
      const dur = _T?.duration || _vod?.gameDurationSeconds || 0;
      return dur ? timelineFractionFromClientX(clientX) * dur : null;
    } });

  // Resolve pointer targets before the correction controller's marker capture
  // listener. A click on a marker (or within 3px of it) forwards to the real bar so
  // selection, ghosts, and exact-time playback all use the existing action path.
  // Programmatic clicks stay exact.
  seek.addEventListener('click', ev => {
    if (seek._suppressClick) { ev.preventDefault(); ev.stopImmediatePropagation(); return; }
    if (ev.detail === 0) return;
    const bar = hover.resolve(ev).bar;
    if (!bar || ev.target.closest?.('.evbar') === bar) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    bar.click();
  }, true);
  seek.addEventListener('contextmenu', ev => {
    if (seek._suppressClick) { ev.preventDefault(); ev.stopImmediatePropagation(); return; }
    const bar = hover.resolve(ev).bar;
    if (!bar || ev.target.closest?.('.evbar') === bar) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    bar.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, clientX: ev.clientX, clientY: ev.clientY,
    }));
  }, true);
  seek.addEventListener('pointerleave', () => hover.hide());

  // Ctrl+wheel → zoom at cursor. Plain wheel is left alone (page scroll). The first
  // zoom retires the chip's zoom hint for good.
  seek.addEventListener('wheel', (ev) => {
    if (!ev.ctrlKey) return;
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.18 : 1 / 1.18;   // up = zoom in
    if (zoomTimelineAt(ev.clientX, factor)) hover.noteZoomed();
    hover.queue(ev);
  }, { passive: false });

  // Drag-to-pan (only meaningful when zoomed). A movement threshold distinguishes a
  // pan-drag from a click — under the threshold it falls through to click→seek.
  const DRAG_PX = 4;
  let down = null; // {x, pan, dragging}
  seek.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    down = { x: ev.clientX, pan: _tlPan, dragging: false };
  });
  seek.addEventListener('pointermove', (ev) => {
    // A press released outside the timeline never reached pointerup here: drop it, so
    // the preview keeps working and a plain move never pans.
    if (down && ev.buttons === 0) { down = null; seek.classList.remove('is-panning'); }
    if (!down) { hover.queue(ev); return; }
    const dx = ev.clientX - down.x;
    // Still a click (under the threshold, or nothing to pan at 1×): the preview follows
    // the pointer to where the release will act.
    if (!down.dragging && (Math.abs(dx) < DRAG_PX || _tlZoom <= 1.001)) { hover.queue(ev); return; }
    if (_tlZoom <= 1.001) return;                 // nothing to pan at 1×
    down.dragging = true;
    hover.hide();
    seek.classList.add('is-panning');
    try { seek.setPointerCapture(ev.pointerId); } catch (_) {}
    _tlPan = down.pan + dx;
    applyTimelineZoom();
  });
  const endDrag = (ev) => {
    if (!down) return;
    const wasDragging = down.dragging;
    seek.classList.remove('is-panning');
    try { seek.releasePointerCapture(ev.pointerId); } catch (_) {}
    down = null;
    // If we actually panned, swallow the trailing click so it doesn't seek.
    if (wasDragging) { seek._suppressClick = true; setTimeout(() => { seek._suppressClick = false; }, 0); }
  };
  seek.addEventListener('pointerup', endDrag);
  seek.addEventListener('pointercancel', endDrag);

  // Click → seek (zoom/pan-aware). Suppressed right after a pan-drag.
  seek.addEventListener('click', (ev) => {
    if (seek._suppressClick) return;
    if (ev.target && ev.target.closest('#vp-tl-zoom')) return; // badge handles its own
    // Exact marker/bookmark actions seek once through the delegated jump handler.
    if (ev.target?.closest('.evbar, .ev-bm')) return;
    const v = video();
    const dur = _T?.duration || _vod?.gameDurationSeconds || 0;
    if (!dur) return;
    // The exact time the hover chip showed for this pointer position.
    seekTo(timelineFractionFromClientX(hover.clientX(ev)) * dur);
  });

  // Zoom badge → reset to whole game.
  const badge = $('vp-tl-zoom');
  if (badge) badge.addEventListener('click', (ev) => { ev.stopPropagation(); resetTimelineZoom(); });

  // Re-clamp pan if the window resizes (viewport width changed).
  window.addEventListener('resize', () => { if (_tlZoom > 1.001) applyTimelineZoom(); });
}

// Keyboard: space = play/pause, arrows = seek, B = quick bookmark. A moment row's
// own Watch button jumps to its time through native button activation.
document.addEventListener('keydown', (ev) => {
  if (ev.defaultPrevented || ev.isComposing) return;
  // The narration studio is modal. Keys aimed inside it stop at the dialog; keys that
  // land on the body (focus fixup after a control hides) must not reach the VOD
  // shortcuts either, or Space would play the paused VOD into the take. Escape asks
  // the studio to close itself, so its confirm guards a recording take.
  if (_studio && _studio.state !== 'closed') {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (!ev.repeat) _studio.requestClose?.();
    }
    return;
  }
  // Escape inside the open focus picker closes it; focus returns to its summary. It
  // runs before the composer's Escape, because the docked composer is not modal and
  // the picker beside it stays reachable.
  if (ev.key === 'Escape') {
    const picker = ev.target?.closest?.('.vp-focus-picker');
    if (picker && picker.open) {
      ev.preventDefault();
      if (!ev.repeat) closeFocusPicker(picker);
      return;
    }
  }
  // Escape typed in a moment note stays with that note; it never closes the composer.
  if (ev.key === 'Escape' && _composerKind && !isMomentNote(ev.target)) {
    ev.preventDefault();
    if (!ev.repeat) closeComposer();
    return;
  }
  // Modal navigation wins over timeline selection and native editing guards.
  // In particular, Escape must close cinema even with the speed menu focused.
  if (_T?.isExpanded() && (ev.key === 'Escape' || ev.key === 'Tab') && _T.handleShortcut(ev)) return;
  const clipNote = ev.target?.id === 'vp-clip-note';
  const bookmarkNote = ev.target?.id === 'vp-bm-note';
  if (clipNote || bookmarkNote) {
    const modified = ev.ctrlKey || ev.metaKey;
    const save = !ev.altKey && !ev.shiftKey && ((modified && ev.key.toLowerCase() === 's')
      || (ev.key === 'Enter' && (clipNote || modified)));
    if (save) {
      ev.preventDefault();
      if (!ev.repeat) clipNote ? saveClip() : addBookmark();
      return;
    }
  }
  if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing) return;
  // Enter in a moment note saves it and keeps the caret in the field.
  if (ev.key === 'Enter' && isMomentNote(ev.target)) {
    ev.preventDefault();
    if (!ev.repeat) queueNoteSave(ev.target);
    return;
  }
  // Never hijack typing in a text field, or the arrow/Space keys of a focused
  // <select> or its focused option, for the global shortcuts.
  if (ev.target.isContentEditable || ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA' || ev.target.tagName === 'SELECT' || ev.target.closest?.('select')) return;
  // Timeline corrections (E / N / Delete / [ ] / Z, and Escape while its form or a
  // selection is live). Consumed keys stop here; everything else falls through.
  if (_fx && _fx.handleKey(ev)) { ev.preventDefault(); return; }

  // B captures the moment, then lets the user write before saving.
  if (ev.key === 'b' || ev.key === 'B') {
    ev.preventDefault();
    if (!ev.repeat) openBookmarkTools();
    return;
  }
  // I / O — set clip in / out points; S — save clip (WinUI clip-tool shortcuts).
  if (ev.key === 'i' || ev.key === 'I') { ev.preventDefault(); if (!ev.repeat) setClipIn(); return; }
  if (ev.key === 'o' || ev.key === 'O') { ev.preventDefault(); if (!ev.repeat) setClipOut(); return; }
  if (ev.key === 's' || ev.key === 'S') {
    ev.preventDefault();
    if (!ev.repeat) _composerKind === 'bookmark' ? addBookmark() : saveClip();
    return;
  }
  // Shared seek, step, speed, mute and expansion keys follow page-specific keys.
  _T?.handleShortcut(ev);
});

// ── &clip= deep-link (P-027) ──────────────────────────────────────────────
// The review page's clip cards navigate here as vodplayer.html?gameId=N&t=S
// &clip=<evidenceId>. Seeking is handled by the ?t= param; this finds the
// clip's Moments row (rows stamp data-ev-id), switching lanes if needed, then
// scrolls it into view with a brief highlight so the user knows which moment
// they came for. One-shot per page load.
let _clipDeepLinkDone = false;
function applyClipDeepLink() {
  if (_clipDeepLinkDone) return;
  _clipDeepLinkDone = true;
  const clipId = Number(new URLSearchParams(window.location.search).get('clip') || 0);
  if (!(clipId > 0)) return;
  // If the clip is tagged to an objective other than the one in focus, the
  // objective frame would filter its row out of every lane — refocus onto the
  // clip's own objective first (review-page clip cards are usually tagged).
  const raw = (_vod && [].concat(_vod.autoMoments || [], _vod.savedClips || [])) || [];
  const target = raw.find((m) => Number(m && m.id) === clipId);
  if (target && target.objectiveId != null && _framed
      && Number(target.objectiveId) !== _focusedObjId) {
    setFocusedObjective(Number(target.objectiveId));
  }
  const locate = () => document.querySelector(`#vp-bookmarks [data-ev-id="${clipId}"]`);
  let row = locate();
  if (!row) {
    // The row may live in another lane — try Clips first (the likeliest), then
    // the others, re-rendering the panel each time.
    for (const lane of ['clips', 'auto', 'bm']) {
      _bmFilter = lane;
      renderMoments();
      row = locate();
      if (row) {
        document.querySelectorAll('#vp-tabs .tab').forEach((t) => t.classList.toggle('on', t.dataset.filter === lane));
        break;
      }
    }
    if (!row) {
      // Not in any lane (dismissed/deleted since) — restore the default view.
      _bmFilter = 'auto';
      renderMoments();
    }
  }
  if (row) {
    _revealLinkedMoment = true;
    const saved = $('vp-saved-moments'); if (saved) saved.open = true;
    row.classList.add('vp-bm-flash');
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => row.classList.remove('vp-bm-flash'), 3200);
  }
}

// ── error ─────────────────────────────────────────────────────────────────
function renderError(err) {
  $('err-detail').textContent = (err && err.message) ? err.message : String(err);
  show($('errpanel'), true);
}

// ── boot ──────────────────────────────────────────────────────────────────
async function boot() {
  // Build the shared transport core over the (full-chrome) player. It owns the
  // play/pause + mute glyphs, the time readout, the seek-fill + playhead, the speed
  // select, mute, and cinema (with focus and scroll restoration). The page keeps its own click + keydown handlers and
  // forwards transport actions to _T.
  _T = createTransport({
    video: video(),
    timeEl: $('vp-time'),
    seekFillEl: $('vp-seek-fill'),
    playheadEl: $('vp-playhead'),
    playBtn: $('vp-play'),
    muteBtn: $('vp-mute'),
    fsBtn: $('vp-fs'),
    rateSel: $('vp-rate-sel'),
    expandTarget: $('vp-wrap'),
    expandClass: 'vp-expanded',
    modalExpand: true,
    fullGlyphs: true,
    durationFallback: () => (_vod && _vod.gameDurationSeconds) || 0,
  });
  _T.attachVideo({ clickToToggle: true, stopProp: false });
  _vodShare = createVodShare({ openButton: $('vp-vodshare-open'), row: $('vp-vodshare'), sheet: $('vp-vodshare-sheet'),
    invoke: (command, args) => _core.invoke(command, args), platform, target: window });
  _aiClips = createAiClips({ host: $('vp-ai-clips'), invoke: (command, args) => _core.invoke(command, args),
    objective: () => (_focusedObjId != null ? { id: Number(_focusedObjId), title: objectiveTitle(_focusedObjId) } : null),
    play: playPassage, onKept: () => reloadBookmarks(), canRecord: () => _narrationOk,
    record: (bookmarkId, button) => { button.dataset.shareBmId = String(bookmarkId); openNarrationFor(button); } });

  wireSeekBar();
  wireTabs();
  wireFraming();
  wireLiveTime();
  // Timeline corrections: selection, fast-path keys, the form, ghosts, the list.
  // Reads live page state through getters; writes through reloadBookmarks().
  _fx = createCorrections({
    $, show, clear, tpl, clock, errText,
    video, seekTo, reloadBookmarks,
    onRevealEditor: leaveCinema,
    currentGameTime: () => _T?.currentTime || 0,
    gameDuration: () => _T?.duration || _vod?.gameDurationSeconds || 0,
    // The focused objective's marker the playhead is on (drives the stepper's Fix).
    currentMarker: () => {
      const selected = reviewEvents().find(mark => reviewEventKey(mark) === _selectedReviewEvent);
      if (selected) return selected;
      const marks = markersForObjective(_focusedObjId);
      const ord = currentMarkerOrdinal(marks);
      return ord > 0 ? marks[ord - 1] : null;
    },
    get vod() { return _vod; },
    get core() { return _core; },
    get gameId() { return _gameId; },
  });
  try {
    const { data, core } = await fetchVod();
    render(data, core);
  } catch (err) {
    renderError(err);
    console.error('[vodplayer] load failed:', err);
    _matchNav.setGame(_gameId);
    await restoreMatchView();
  } finally {
    _vodInitialLoading = false;
    await refreshLinkedRecording();
  }
  // Best-effort: surface the "sign in to share" hint when signed out. Never
  // blocks the player — a failed/absent auth check just leaves the banner hidden.
  refreshSignInHint();
}

// Show the sign-in hint banner only when signed out. Sharing a clip to revu.lol
// needs an account; everything else on this page works offline.
async function refreshSignInHint() {
  const hint = $('vp-signin-hint');
  if (!hint || !_core) return;
  try {
    const s = await _core.invoke('get_auth_status');
    _signInHint = !(s && s.signedIn);
  } catch (_) {
    // Auth status unavailable: do not nag; leave the hint hidden.
    _signInHint = false;
  }
  show(hint, _signInHint);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
