import { readSnapshot as defaultRead } from './data.mjs';
import { getListen as defaultGetListen } from './platform/index.mjs';
import { nudgeLiveChange } from './shell-patterns.mjs';

// Home's "Go over 4 repeated mistakes" step: a mistake trend ready for a back-to-back
// review. It reads get_pattern_nudge, like the Patterns count in the sidebar. The
// sidecar keeps it quiet until four watchable moments repeat across three games, for 48
// hours after any review and during champ select or a game. Home can stay open through
// champ select (the shell leaves it in place while the composer has text), so a lobby or
// game starting drops the step at once and its end asks again. A failed check shows
// nothing. No toasts and no notifications.

/** The trend in a get_pattern_nudge reply as {moments, games, title, href}; null unless it is clearly ready. */
export function readyTrend(reply) {
  const moments = Math.trunc(Number(reply?.momentCount) || 0);
  if (reply?.notify !== true || String(reply?.errorText || '').trim() || moments <= 0 || !reply?.patternKey) return null;
  return {
    moments,
    games: Math.max(0, Math.trunc(Number(reply.gameCount) || 0)),
    title: String(reply.title || '').trim(),
    href: `patterns.html?pattern=${encodeURIComponent(reply.patternKey)}`,
  };
}

/** Reads the nudge now, follows champ select and games, and hands onChange each trend (or null). */
export function watchPatternTrend(onChange, { read = defaultRead, getListen = defaultGetListen } = {}) {
  let asked = 0;
  async function refresh() {
    const mine = ++asked;
    let reply = null;
    try { reply = await read('get_pattern_nudge', 'sample-pattern-nudge.json'); } catch (_) { reply = null; }
    // A lobby that began while this read was in flight keeps the step away.
    if (mine === asked) onChange(readyTrend(reply));
  }
  function onLive(message) {
    const change = nudgeLiveChange(message);
    if (change === 'hide') { asked += 1; onChange(null); }
    else if (change === 'ask') void refresh();
  }
  async function follow() {
    let listen = null;
    try { listen = await getListen(); } catch (_) { listen = null; }
    if (!listen) return;
    try { await listen('lcu-event', event => onLive(event?.payload)); } catch (_) { /* the next visit to Home asks again */ }
  }
  const first = refresh();
  return { refresh, onLive, first, ready: Promise.all([first, follow()]) };
}
