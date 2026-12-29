import { getInvoke, getListen, getWindow } from './platform/index.mjs';
import { createMatchViewStore } from './match-navigation.mjs';
import { createShellSidebar, crumbFor, pageOf } from './shell-recent.mjs';
import { createPatternNudge } from './shell-patterns.mjs';
import { APP_NAME } from './brand.mjs';

// Own the snapshot store in the persistent shell's realm, so its methods never
// retain a discarded content window. Entries contain cloned plain data only.
window.__revuMatchViewsV1 = createMatchViewStore();

// Persistent app-shell controller (index.html). Owns the ONE sidebar (static
// markup that never reloads) and the content <iframe>. Sidebar clicks reload ONLY
// the iframe, so the sidebar can never move on navigation. This module also runs the
// two app-wide live-state concerns ONCE here, retargeting auto-show at the iframe.
//
// This is the only navigation definition: content pages ship no rail of their
// own, and framed.js reopens a content page loaded on its own inside this shell.

const frame = document.getElementById('app-frame');
const side = document.querySelector('.side');
const pageLabels = { dashboard: 'Home', games: 'Match library', objectives: 'Learning objectives',
  patterns: 'Patterns', matchups: 'Matchup notes', tiltcheck: 'Tilt check', rules: 'Rules',
  settings: 'Settings', onboarding: 'Account', review: 'Match review', vodplayer: 'VOD review',
  pregame: 'Before the match', ingame: 'Current match', manualentry: 'Add a game manually', clips: 'AI clips' };

// Map an iframe URL → the nav item id to light up. A page's file name matches the
// rail's data-nav; the three objective sub-pages map to 'objectives'; manual entry,
// review and the VOD player are reached from the Match library so they keep it lit;
// the live surfaces (pregame/ingame) and the AI clips, a step on Home, keep Home lit.
function fileToNav(pathname) {
  const file = (pathname || '').split('/').pop().toLowerCase() || 'dashboard.html';
  if (file === '' || file === 'index.html' || file === 'dashboard.html') return 'dashboard';
  if (file.startsWith('objective')) return 'objectives'; // objectives / objectivegames / objectivenotes
  if (['manualentry.html', 'review.html', 'vodplayer.html'].includes(file)) return 'games';
  if (['pregame.html', 'ingame.html', 'clips.html'].includes(file)) return 'dashboard';
  return file.replace(/\.html$/, ''); // games.html → games, etc.
}

// Title-bar crumb: "Match library / Match review" under the library, the page name
// elsewhere, nothing on Home (see crumbFor in shell-recent.mjs).
function setCrumb(page, navId) {
  const { parent, current } = crumbFor(page, navId, pageLabels);
  const parentEl = document.getElementById('appbar-parent');
  const sep = document.getElementById('appbar-sep');
  const context = document.getElementById('appbar-context');
  if (parentEl) { parentEl.textContent = parent; parentEl.hidden = !parent; }
  if (sep) sep.hidden = !parent;
  if (context) context.textContent = current;
}

// The rail items live in the nav and in the sidebar footer (the account row, Settings).
function markActive(navId) {
  (side || document).querySelectorAll('.nav-i').forEach((a) => {
    const active = a.dataset.nav === navId;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  setCrumb(navId, navId);
}

// Navigate the iframe (NOT the top document). Accepts a bare file or file?query.
let _frameNavigation = 0;
async function frameGoto(target) {
  if (!frame) return false;
  const navigation = ++_frameNavigation;
  // Resolve relative to the UI root so 'games.html' and 'games.html?x=1' both work.
  const url = new URL(target, frame.src || location.href);
  const source = frame.contentWindow;
  const sourceUrl = source?.location.href;
  const sourceDocument = source?.document;
  if (sourceUrl === url.href) return false; // also cancels an earlier pending navigation
  try {
    if (typeof source?.revuBeforeNavigate === 'function' && await source.revuBeforeNavigate() === false) return false;
  } catch (err) {
    console.warn('[shell] could not save the current page before navigation:', err);
    return false;
  }
  // A later click or an in-page navigation wins while a save is in flight. A fragment
  // change is not one: Settings opens the category of a card that failed to save.
  const page = href => String(href ?? '').replace(/#.*$/, '');
  if (navigation !== _frameNavigation || frame.contentWindow !== source ||
      source?.document !== sourceDocument || page(source?.location.href) !== page(sourceUrl)) return false;
  frame.src = url.pathname.split('/').pop() + url.search + url.hash;
  markActive(fileToNav(url.pathname));
  return true;
}

// Current iframe file (best-effort; same-origin in-app so this is readable).
function frameFile() {
  try { return frame.contentWindow.location.pathname.split('/').pop() || 'dashboard.html'; }
  catch (_) { try { return new URL(frame.src, location.href).pathname.split('/').pop(); } catch (e) { return ''; } }
}
function frameHas(file) { return frameFile().toLowerCase() === file.toLowerCase(); }

// The frame's page key ('review'); a clean preview URL (/review) reads the same.
function framePage() {
  try {
    const shown = frame.contentDocument?.documentElement?.getAttribute('data-page');
    return shown || pageOf(frame.contentWindow.location.pathname);
  } catch (_) { return ''; }
}

// "Start a session": Home opens its composer in place (window.__revuStartSession),
// never reloading over an open editor; any other page opens Home's Start Block.
function startSession(href) {
  if (framePage() === 'dashboard') {
    let start = null, busy = false;
    try {
      start = frame.contentWindow.__revuStartSession;
      busy = !!frame.contentWindow.__revuActiveWork;
    } catch (_) { /* cross-origin (shouldn't happen in-app) */ }
    if (typeof start === 'function') {
      try { start(); } catch (err) { console.warn('[shell] could not open the session composer:', err); }
      return;
    }
    if (busy) return; // an open editor keeps its text; Home's own Start a session is in view
  }
  frameGoto(href);
}

// ── Sidebar clicks → reload only the iframe ──────────────────────────────────
// One delegated handler for the persistent shell: rail items (.nav-i), recent
// matches, the crumb and "Start a session" ([data-shell-goto]). preventDefault the
// anchor's own top-level navigation (it would replace this shell) and point the
// iframe at it after pending page writes. The rail changes selection once
// navigation succeeds; iframe load also syncs the selection for in-page navigations.
document.addEventListener('click', (ev) => {
  const a = ev.target instanceof Element ? ev.target.closest('.nav-i,[data-shell-goto]') : null;
  if (!a) return;
  ev.preventDefault();
  const href = a.getAttribute('href');
  if (!href) return;
  if (a.hasAttribute('data-start-session')) { startSession(href); return; }
  frameGoto(href);
});

// The shell's sidebar data: recent matches, the review count and the account row.
const sidebar = createShellSidebar();
// The Patterns count: trends ready for a back-to-back review (shell-patterns.mjs).
const patternNudge = createPatternNudge();

// ── Sync active item whenever the iframe finishes loading a page ─────────────
// Covers in-page navigations (a page doing location.href=... inside the iframe,
// e.g. open_review → review.html) so the rail reflects wherever the iframe landed.
// The shell root mirrors the frame's page as data-frame-page (Aura turns the lights
// off around the VOD player; the native window background follows the shell).
frame?.addEventListener('load', () => {
  try {
    const { pathname, search } = frame.contentWindow.location;
    const page = framePage() || pageOf(pathname);
    const navId = fileToNav(`${page}.html`);
    document.documentElement.setAttribute('data-frame-page', page);
    markActive(navId);
    setCrumb(page, navId);
    frame.title = pageLabels[page] || pageLabels[navId] || APP_NAME;
    sidebar.frameLoaded(pathname, search);
    patternNudge.frameLoaded();
  }
  catch (_) { /* cross-origin (shouldn't happen in-app); leave as-is */ }
});
sidebar.start();
patternNudge.start();

// ── Deep-link support on the shell URL ───────────────────────────────────────
// index.html#vodplayer.html?gameId=5 opens that page in the iframe at startup, and
// reacts to later hash changes. (Normal use doesn't need this, but it keeps the
// shell linkable and lets external callers target a page.)
function openFromHash() {
  const h = (location.hash || '').replace(/^#/, '');
  if (h) frameGoto(h);
}
window.addEventListener('hashchange', openFromHash);
if ((location.hash || '').length > 1) openFromHash();

// ── Title-bar version ─────────────────────────────────────────────────────────
// Populate the branded strip's version (REVU <version>) from the app package info.
// Best-effort: in browser preview (no Electron) the version chip just stays blank.
async function fillAppVersion() {
  const invoke = await getInvoke();
  const el = document.getElementById('appbar-ver');
  if (!invoke || !el) return;
  try { const v = await invoke('app_version'); if (v) el.textContent = String(v); } catch (_) { /* leave blank */ }
}
fillAppVersion();

// ── Auto-update (Velopack) ───────────────────────────────────────────────────
// On launch, ask the sidecar if a newer release exists; if so, show the banner.
// The button downloads + applies (the app relaunches into the new version). The
// check is best-effort: a dev run / offline / failed check just leaves it hidden.
// Settings drives its own manual check via the same commands (settings.js).


let _updateAvailable = false;
function showUpdateBanner(version) {
  const bar = document.getElementById('updbar');
  const txt = document.getElementById('updbar-txt');
  if (!bar) return;
  if (txt) txt.textContent = version
    ? `${APP_NAME} ${version} is available.`
    : `A new version of ${APP_NAME} is available.`;
  bar.hidden = false;
  document.body.classList.add('has-updbar');
}
function hideUpdateBanner() {
  const bar = document.getElementById('updbar');
  if (bar) bar.hidden = true;
  document.body.classList.remove('has-updbar');
}

async function runUpdateAndRestart() {
  // A page doing unsaved work (a narration take) can veto the restart, as with navigation.
  try {
    const src = frame?.contentWindow;
    if (typeof src?.revuBeforeNavigate === 'function' && await src.revuBeforeNavigate() === false) return;
  } catch (err) {
    console.warn('[shell] could not finish the current page before updating:', err);
    return;
  }
  const invoke = await getInvoke();
  if (!invoke) return;
  const btn = document.getElementById('updbar-btn');
  const txt = document.getElementById('updbar-txt');
  if (btn) btn.disabled = true;
  try {
    if (txt) txt.textContent = 'Downloading update…';
    _bannerDownloading = true;
    // The download runs in the sidecar past any request deadline and asking again joins
    // it, so a timeout means "still downloading", never "failed".
    let d;
    for (let attempt = 1; ; attempt++) {
      try { d = await invoke('download_update'); break; }
      catch (err) {
        if (attempt >= 6 || !/timeout|timed out|aborted/i.test(String(err?.message || err))) throw err;
        if (txt) txt.textContent = 'Still downloading the update…';
      }
    }
    _bannerDownloading = false;
    if (!d || d.ok === false) {
      if (txt) txt.textContent = (d && d.message) ? d.message : 'Download failed.';
      if (btn) btn.disabled = false;
      return;
    }
    if (txt) txt.textContent = 'Installing… the app will restart.';
    // apply_update relaunches the app — this call won't return on success.
    await invoke('apply_update');
  } catch (err) {
    _bannerDownloading = false;
    if (txt) txt.textContent = 'Update failed. Try again later.';
    if (btn) btn.disabled = false;
    console.error('[shell] update failed:', err);
  }
}

// The sidecar reports the download as updateDownloadProgress events, one per whole
// percent. The banner shows them only while its own download is running.
let _bannerDownloading = false;
function showUpdateDownloadProgress(p) {
  const txt = document.getElementById('updbar-txt');
  const percent = Number(p?.percent);
  if (!_bannerDownloading || !txt || p?.finished || !Number.isFinite(percent)) return;
  txt.textContent = `Downloading update… ${Math.min(100, Math.max(0, Math.round(percent)))}%`;
}

async function checkForUpdateOnLaunch() {
  const invoke = await getInvoke();
  if (!invoke) return; // preview / no backend
  try {
    const r = await invoke('check_update');
    if (r && r.ok && r.available) {
      _updateAvailable = true;
      showUpdateBanner(r.newVersion);
    }
  } catch (_) { /* sidecar not ready / offline — silent, retried on next launch */ }
}

// Wire the banner buttons (delegated; the banner is static markup in the shell).
document.getElementById('updbar-btn')?.addEventListener('click', runUpdateAndRestart);
document.getElementById('updbar-x')?.addEventListener('click', hideUpdateBanner);

// Defer the check a touch so the sidecar handshake is up first.
setTimeout(checkForUpdateOnLaunch, 2500);

// ── LCU (League Client) connection indicator ─────────────────────────────────
// Toggles the League Client line of the sidebar's account row between connected
// (green dot) and not. Called from the SSE listener below: seeded by the replayed
// liveState, updated live by the lcuConnection event. Pure DOM toggle, safe to call
// before the stream is wired. No title: the account link reads it as its description.
function setLcuIndicator(connected) {
  const el = document.getElementById('appbar-lcu');
  if (!el) return;
  el.classList.toggle('on', !!connected);
  const text = el.querySelector('.appbar-lcu-txt');
  if (text) text.textContent = connected ? 'League connected' : 'League offline';
}

// ── Custom window controls (frameless title bar) ─────────────────────────────
// The window is decorations:false, so the appbar's min/max/close buttons drive the
// native window through the shared platform API.
// In browser preview these are absent → the buttons no-op silently.
async function wireWindowControls() {
  const win = await getWindow();
  if (!win) return; // browser preview
  const on = (id, fn) => { const b = document.getElementById(id); if (b) b.addEventListener('click', () => { fn().catch(() => {}); }); };
  on('win-min', () => win.minimize());
  on('win-max', () => win.toggleMaximize());
  on('win-close', () => win.close());
}
wireWindowControls();

// ── LCU live auto-show (retargeted at the iframe) ────────────────────────────
// Navigates the CONTENT IFRAME and lives ONCE on the persistent shell (so there's
// exactly one SSE listener for the app's lifetime — no per-navigation re-subscribe).
// ── HARD STOP (v3.7) ─────────────────────────────────────────────────────────
// The lock screen + slim lock bar for an ENFORCED rule the sidecar just acted on
// (it cancelled the League client's queue). Driven by the 'hardStop' SSE event
// (fresh enforcement → modal, window brought to the front) and by the liveState
// replay (reload mid-lockout → bar only, so the lock survives navigation).
//
// A match that was already found is different (action 'match_found'): Revu did
// nothing to the League client, because answering it is the player's call. The
// same card shows the rule and the plan inside Revu, and the window is NOT
// brought forward, so it never covers the client's Accept and Decline buttons.
//
// Deliberately NOT a form. The player set the rule while calm; this surface only
// shows them the plan they wrote for this moment and a countdown. OK collapses it
// to the bar. "Queue anyway" is the one escape hatch and it only unlocks after a
// five-minute hold. An override is logged (override_hard_stop) and
// silences that rule for the rest of the day; the Rules page counts it.
// Every server string goes through textContent.
const HARDSTOP_HOLD_S = 5 * 60;
const HARDSTOP_COPY = {
  cancelled: {
    head: `${APP_NAME} cancelled your queue.`,
    foot: `Take five minutes before choosing to override. ${APP_NAME} keeps cancelling the queue until your rule unlocks or you override it.`,
  },
  matchFound: {
    head: `A match was found. ${APP_NAME} left it for you to answer.`,
    foot: `${APP_NAME} never accepts or declines a match for you. If you end up back in queue, ${APP_NAME} cancels the search until your rule unlocks or you override it.`,
  },
};
const isMatchFound = (s) => !!s && s.action === 'match_found';
const hardStop = { snap: null, holdStartedAt: 0, timer: null };
const hsEl = (id) => document.getElementById(id);

function hardStopHolds(s) {
  if (!s) return false;
  const unlock = Number(s.unlockAt);
  return !(unlock > 0) || unlock * 1000 > Date.now();
}

function hardStopCountText(s) {
  const unlock = Number(s && s.unlockAt);
  if (!(unlock > 0)) return 'Holds for the rest of today.';
  const ms = unlock * 1000 - Date.now();
  if (ms <= 0) return '';
  const totalMin = Math.ceil(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const at = new Date(unlock * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const span = h > 0 ? `${h}h ${m}m` : `${m}m`;
  return `Unlocks in ${span} · at ${at}`;
}



// A fresh enforcement is the one moment the app is allowed to take the screen:
// the player is looking at the League client, which just dropped them out of
// queue with no explanation. Bring Revu forward so the reason is in view.
async function bringShellForward() {
  try {
    const win = await getWindow();
    if (!win) return;
    try { await win.unminimize(); } catch (_) { /* not minimized */ }
    try { await win.show(); } catch (_) { /* already shown */ }
    try { await win.setFocus(); } catch (_) { /* focus denied by the OS — the bar still shows */ }
  } catch (_) { /* preview — no window API */ }
}

function fillHardStop(s) {
  const name = hsEl('hardstop-rule');
  const reason = hsEl('hardstop-reason');
  const plan = hsEl('hardstop-plan');
  const planT = hsEl('hardstop-plan-t');
  if (name) name.textContent = s.ruleName || 'Rule';
  if (reason) reason.textContent = s.reason || s.conditionCue || '';
  if (plan && planT) {
    if (s.hasPlan && s.replacementPlan) { planT.textContent = s.replacementPlan; plan.hidden = false; }
    else plan.hidden = true;
  }
  const copy = isMatchFound(s) ? HARDSTOP_COPY.matchFound : HARDSTOP_COPY.cancelled;
  const h = hsEl('hardstop-h');
  const foot = hsEl('hardstop-foot');
  if (h) h.textContent = copy.head;
  if (foot) foot.textContent = copy.foot;
  tickHardStop();
}

function tickHardStop() {
  const s = hardStop.snap;
  if (!s) return;
  if (!hardStopHolds(s)) { clearHardStop(); return; }

  const count = hsEl('hardstop-count');
  const text = hardStopCountText(s);
  if (count) { count.textContent = text; count.hidden = !text; }
  const barTxt = hsEl('hardbar-txt');
  if (barTxt) barTxt.textContent = text ? `${s.ruleName || 'Hard stop'} · ${text}` : (s.ruleName || 'Hard stop');

  // The override hold: counts down from the moment THIS enforcement first showed.
  const btn = hsEl('hardstop-override');
  if (btn) {
    const held = Math.floor((Date.now() - hardStop.holdStartedAt) / 1000);
    const left = HARDSTOP_HOLD_S - held;
    if (left > 0) {
      btn.disabled = true;
      btn.textContent = `Queue anyway (${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')})`;
    }
    else { btn.disabled = false; btn.textContent = 'Queue anyway'; }
  }
}

function startHardStopTimer() {
  if (hardStop.timer) return;
  hardStop.timer = setInterval(tickHardStop, 1000);
}
function stopHardStopTimer() {
  if (hardStop.timer) { clearInterval(hardStop.timer); hardStop.timer = null; }
}

// fresh=true: a new enforcement just happened (modal + bring forward, new hold).
// A found match also opens the modal, but leaves the window where it is.
// fresh=false: replayed from liveState — bar only, no window grab, no hold reset.
function showHardStop(snap, fresh) {
  if (!snap || !hardStopHolds(snap)) return;
  const isNew = !hardStop.snap || hardStop.snap.at !== snap.at || hardStop.snap.ruleId !== snap.ruleId;
  hardStop.snap = snap;
  if (fresh || isNew) hardStop.holdStartedAt = Date.now();
  fillHardStop(snap);
  const modal = hsEl('hardstop');
  const bar = hsEl('hardbar');
  if (fresh) {
    if (modal) modal.hidden = false;
    if (bar) bar.hidden = true;
    if (!isMatchFound(snap)) bringShellForward();
    const ok = hsEl('hardstop-ok');
    if (ok) { try { ok.focus(); } catch (_) { /* ignore */ } }
  } else {
    if (modal && modal.hidden) { if (bar) bar.hidden = false; }
  }
  startHardStopTimer();
}

function collapseHardStop() {
  const modal = hsEl('hardstop');
  const bar = hsEl('hardbar');
  if (modal) modal.hidden = true;
  if (bar) bar.hidden = !hardStop.snap;
}

function expandHardStop() {
  if (!hardStop.snap) return;
  fillHardStop(hardStop.snap);
  const modal = hsEl('hardstop');
  const bar = hsEl('hardbar');
  if (modal) modal.hidden = false;
  if (bar) bar.hidden = true;
}

function clearHardStop() {
  hardStop.snap = null;
  stopHardStopTimer();
  const modal = hsEl('hardstop');
  const bar = hsEl('hardbar');
  if (modal) modal.hidden = true;
  if (bar) bar.hidden = true;
}

async function overrideHardStop() {
  const s = hardStop.snap;
  if (!s) { clearHardStop(); return; }
  const btn = hsEl('hardstop-override');
  if (btn && btn.disabled) return; // hold not over
  const invoke = await getInvoke();
  if (!invoke) { clearHardStop(); return; } // preview
  if (btn) btn.disabled = true;
  try {
    await invoke('override_hard_stop', { payload: { ruleId: Number(s.ruleId) } });
    clearHardStop();
  } catch (err) {
    console.error('[shell] override_hard_stop failed:', err);
    if (btn) btn.disabled = false;
  }
}

function wireHardStop() {
  const ok = hsEl('hardstop-ok');
  const more = hsEl('hardbar-btn');
  const over = hsEl('hardstop-override');
  if (ok) ok.addEventListener('click', collapseHardStop);
  if (more) more.addEventListener('click', expandHardStop);
  if (over) over.addEventListener('click', () => { overrideHardStop(); });
  document.addEventListener('keydown', (ev) => {
    const modal = hsEl('hardstop');
    if (ev.key === 'Escape' && modal && !modal.hidden) { ev.preventDefault(); collapseHardStop(); }
  });
}
wireHardStop();

async function wireLiveAutoShow() {
  const invoke = await getInvoke();

  const listen = await getListen();

  if (!invoke || !listen) return;

  const goto = (file) => { if (!frameHas(file)) frameGoto(file); };
  const leaveLiveSurface = () => { if (frameHas('pregame.html') || frameHas('ingame.html')) frameGoto('dashboard.html'); };
  const handleTutorialGameEnded = async (payload) => {
    const gameId = Number(payload?.gameId);
    // A remake is saved but never counted; it is not the first review's game.
    if (payload?.isRemake) return false;
    if (!payload?.saved || !Number.isSafeInteger(gameId) || gameId <= 0) return false;
    try {
      const cfg = await invoke('get_config');
      const activeTutorial = cfg
        && cfg.firstReviewTutorialStep
        && !cfg.firstReviewTutorialCompleted
        && !cfg.firstReviewTutorialDismissed;
      if (!activeTutorial) return false;
      await invoke('save_config', {
        payload: {
          firstReviewTutorialStep: 'wait_vod',
          firstReviewTutorialGameId: gameId,
        },
      });
      // Optional help updates in place. It never takes over navigation or
      // reloads an editor; the ordinary live-surface exit remains in charge.
      try {
        const guide = frame?.contentWindow?.RevuFirstReviewTutorial;
        if (typeof guide?.render === 'function') void Promise.resolve(guide.render()).catch(() => {});
      } catch (_) { /* A navigation in progress will load the saved step itself. */ }
      return false;
    } catch (err) {
      console.warn('[shell] first review tutorial game-ended handoff failed:', err);
      return false;
    }
  };

  // Pages where the user is actively ENTERING DATA — auto-show must NOT yank them
  // off these mid-task (an LCU champ-select/game tick reloading the iframe wipes the
  // unsaved form, the P-035 regression).
  // onboarding (email/OTP entry), rules (create/edit form) and patterns
  // (moment-note autosave) are form-bearing too — a champ-select tick reloading
  // the iframe from any of them wiped half-typed OTP codes / rule text. matchups
  // (card form + inline prior/observed autosave) is the page whose whole point
  // is writing a prior WHILE queuing — champ select must never reload it.
  const ACTIVE_WORK_PAGES = ['review.html', 'objectives.html', 'manualentry.html', 'settings.html', 'vodplayer.html', 'onboarding.html', 'rules.html', 'patterns.html', 'matchups.html'];
  const onActiveWorkPage = () => ACTIVE_WORK_PAGES.some((f) => frameHas(f));
  // Some pages aren't whole-page forms but still have a transient mid-edit state —
  // the dashboard's inline Start/End-Block editors. Those set window.__revuActiveWork
  // on the framed document while open; reloading the iframe then would wipe the
  // half-typed focus (the "Start Block refreshed the page and didn't save" report).
  const inActiveEdit = () => {
    try { return !!frame?.contentWindow?.__revuActiveWork; }
    catch (_) { return false; } // cross-origin (shouldn't happen in-app) — treat as idle
  };
  // Auto-show to a live surface, but never interrupt an active-work page or an
  // open inline editor — UNLESS we're already on a live surface (pregame↔ingame
  // switches are always honored).
  const liveGoto = (file) => {
    if (frameHas('pregame.html') || frameHas('ingame.html')) { goto(file); return; }
    if (onActiveWorkPage() || inActiveEdit()) return; // don't yank the user off a form / open editor
    goto(file);
  };

  // Settings "Minimize when a game starts" (on by default). The sidecar sends
  // gameInProgress once per game, after the loading screen, so this never fights
  // a player who restores the window mid-game. Read at that moment, so a saved
  // change applies to the next game. A hard stop brings the window back itself.
  // A window closed to the tray or started hidden stays hidden: minimizing a
  // hidden window would put Revu back on the taskbar.
  const minimizeForGame = async () => {
    if (document.visibilityState === 'hidden') return;
    try {
      const cfg = await invoke('get_config');
      if (cfg?.minimizeDuringGame !== true) return;
      const win = await getWindow();
      if (win) await win.minimize();
    } catch (err) {
      console.warn('[shell] could not minimize for the game:', err);
    }
  };

  let sawFirstLiveState = false;
  await listen('lcu-event', (event) => {
    const msg = event.payload || {};
    const t = msg.type;
    const p = msg.payload || {};
    switch (t) {
      case 'champSelectStarted': liveGoto('pregame.html'); break;
      case 'gameInProgress': liveGoto('ingame.html'); void minimizeForGame(); break;
      case 'gameEnded':
        // The tutorial handoff only updates optional help; the live surface always exits.
        handleTutorialGameEnded(p).then(() => leaveLiveSurface());
        break;
      case 'champSelectCancelled': leaveLiveSurface(); break;
      case 'gamesRecovered':
        // Recovery can finish after the user leaves Settings. The Match library
        // refreshes its rows in place, so a typed search survives. Home reloads,
        // while preserving all editors and in-progress session forms.
        if (frameHas('games.html')) {
          try {
            frame?.contentWindow?.dispatchEvent(new CustomEvent('revu:games-recovered', { detail: p }));
          } catch (_) { /* a fresh navigation reads the recovered games itself */ }
        } else if (!inActiveEdit() && frameHas('dashboard.html')) {
          frame?.contentWindow?.location.reload();
        }
        break;
      case 'vodLinked':
        // Recording discovery never navigates or reloads a working page.
        try {
          if ((frameHas('vodplayer.html') || frameHas('review.html') || frameHas('games.html')) && frame?.contentWindow) {
            frame.contentWindow.dispatchEvent(new CustomEvent('revu:vod-linked', { detail: p }));
          }
        } catch (_) { /* a fresh navigation reads the current link itself */ }
        break;
      case 'mapStateUpdated':
        // Post-game map-state pass finished (jungle proximity + fog deaths written).
        // If the framed page is the VOD player it may be SHOWING that game already —
        // hand the event in so it can soft-refresh its timeline markers (same-origin
        // iframe; the player checks the gameId itself and never touches playback).
        try {
          if (frameHas('vodplayer.html') && frame?.contentWindow) {
            frame.contentWindow.dispatchEvent(new CustomEvent('revu:map-state-updated', { detail: p }));
          }
        } catch (_) { /* best-effort — a fresh navigation always fetches fresh */ }
        break;
      case 'matchupUpdated':
        // v3.10: the post-game matchup pass filled enemy_laner / participant_map
        // from Match-V5 (~90s after EOG). The Review page may be open on that very
        // game with its hero reading a bare champion name, and the Matchups journal
        // may be showing "Couldn't tell the lane…" — hand the event in so each can
        // refresh just its header / last-game line (never the user's unsaved text).
        try {
          if ((frameHas('review.html') || frameHas('matchups.html')) && frame?.contentWindow) {
            frame.contentWindow.dispatchEvent(new CustomEvent('revu:matchup-updated', { detail: p }));
          }
        } catch (_) { /* best-effort */ }
        break;
      case 'gameReviewed':
      case 'remakeUpdated':
        // A game became reviewed because the player went through its AI clips (or an Undo
        // took that back), or 3.14.1: its remake verdict changed (startup check, Match-V5, or
        // the Review toggle). Labels, counts and the review queue come from the server;
        // each page refetches only what it shows and never touches unsaved text.
        try {
          if ((frameHas('review.html') || frameHas('games.html') || frameHas('dashboard.html')) && frame?.contentWindow) {
            const name = t === 'gameReviewed' ? 'revu:game-reviewed' : 'revu:remake-updated';
            frame.contentWindow.dispatchEvent(new CustomEvent(name, { detail: p }));
          }
        } catch (_) { /* best-effort */ }
        break;
      case 'eventsCorrected':
        // v3.11: a timeline correction landed (VOD panel, review death links, or the
        // legacy encounter form). Every page that draws game events refetches; each
        // listener gates on gameId and never touches playback or unsaved text.
        try {
          if ((frameHas('vodplayer.html') || frameHas('review.html') || frameHas('patterns.html')) && frame?.contentWindow) {
            frame.contentWindow.dispatchEvent(new CustomEvent('revu:events-corrected', { detail: p }));
          }
        } catch (_) { /* best-effort */ }
        break;
      case 'clipNarrationUpdated':
      case 'clipShareProgress':
        // 3.14: a narration render/transcript changed, or a background clip share
        // progressed. Only the VOD player shows clips; it matches gameId/bookmarkId
        // itself and never interrupts playback.
        try {
          if (frameHas('vodplayer.html') && frame?.contentWindow) {
            const name = t === 'clipNarrationUpdated' ? 'revu:clip-narration-updated' : 'revu:clip-share-progress';
            frame.contentWindow.dispatchEvent(new CustomEvent(name, { detail: p }));
          }
        } catch (_) { /* best-effort; the share wait also polls its status */ }
        break;
      case 'vodShareProgress':
        // 4.2: a full-game share is preparing or uploading in the sidecar. Only the VOD
        // player shows it; the page matches gameId itself and never interrupts playback.
        try {
          if (frameHas('vodplayer.html') && frame?.contentWindow) {
            frame.contentWindow.dispatchEvent(new CustomEvent('revu:vod-share-progress', { detail: p }));
          }
        } catch (_) { /* best-effort; the share sheet also polls its status */ }
        break;
      case 'aiClipsProgress':
        // AI clip finding moved on; the VOD player re-reads its status when it shows that game.
        try {
          if (frameHas('vodplayer.html') && frame?.contentWindow) {
            frame.contentWindow.dispatchEvent(new CustomEvent('revu:ai-clips-progress', { detail: p }));
          }
        } catch (_) { /* best-effort; the page also polls while a search runs */ }
        break;
      case 'autoClipProgress':
        // An auto-clip batch runs in the sidecar past any request deadline; the VOD player
        // shows its progress and re-reads its clips when it finishes (it matches gameId).
        try {
          if (frameHas('vodplayer.html') && frame?.contentWindow) {
            frame.contentWindow.dispatchEvent(new CustomEvent('revu:auto-clip-progress', { detail: p }));
          }
        } catch (_) { /* best-effort; the next load reads the saved clips */ }
        break;
      case 'updateDownloadProgress':
        // An update download runs in the sidecar past any request deadline. The banner
        // and the Settings update card each show its percent while they wait for it.
        showUpdateDownloadProgress(p);
        try {
          if (frameHas('settings.html') && frame?.contentWindow) {
            frame.contentWindow.dispatchEvent(new CustomEvent('revu:update-download-progress', { detail: p }));
          }
        } catch (_) { /* best-effort; the download's reply still finishes the install */ }
        break;
      case 'liveState':
        // The replayed snapshot carries the current client state — seed the LCU
        // indicator from it (live changes arrive via 'lcuConnection' below).
        setLcuIndicator(!!p.lcuConnected);
        // v3.7: a lock that still holds comes back as the slim bar (no window
        // grab — the player may be mid-navigation); a null replay means the
        // sidecar cleared it (game started / override), so drop ours too.
        if (p.hardStop && hardStopHolds(p.hardStop)) showHardStop(p.hardStop, false);
        else if (hardStop.snap) clearHardStop();
        if (!sawFirstLiveState) {
          sawFirstLiveState = true;
          if (p.isGameInProgress) liveGoto('ingame.html');
          else if (p.sessionKey) liveGoto('pregame.html');
        } else if (!p.isGameInProgress && !p.sessionKey) {
          // Replays fire on every SSE (re)connect. If the connection dropped
          // across the end of a game, the 'gameEnded' event is gone forever and
          // the shell would sit on In Game indefinitely (P-041 field report:
          // "i finished the game and this still shows"). The replayed state is
          // authoritative: no game, no champ select → leave the live surface.
          leaveLiveSurface();
        }
        break;
      // v3.7 hard stop: a fresh enforcement takes the screen (a found match only
      // shows inside Revu); an override (from any surface) clears it.
      case 'hardStop': showHardStop(p, true); break;
      case 'hardStopOverridden': clearHardStop(); break;
      // 3.14.1: the lock no longer holds (a counted game turned out to be a remake).
      case 'hardStopCleared': clearHardStop(); break;
      case 'lcuConnection': setLcuIndicator(!!p.connected); break;
      default: break;
    }
  });
  try { await invoke('start_lcu_events'); } catch (_) { /* sidecar may still be starting */ }
}
wireLiveAutoShow();
