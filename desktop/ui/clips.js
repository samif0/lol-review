import { $ } from './dom.mjs';
import { readSnapshot } from './data.mjs';
import { getInvoke, getListen } from './platform/index.mjs';
import { createTransport, getMedia, renderTransportBar, resolveAssetUrl } from './vodtransport.js';
import { createClipPlayer } from './clip-player.mjs';
import { createClipWalk } from './clip-walk.mjs';
import { speedUpHoldsRecording } from './recording-optimize.mjs';

// The AI clips page (clips.html): one player for every recording of the session, and the walk through its
// clips beside it. Home opens it after a session; clip-walk.mjs holds what happens there.

async function boot() {
  const video = $('clips-video');
  renderTransportBar($('clips-transport'), { idPrefix: 'clips', compact: true });
  const transport = createTransport({
    video,
    timeEl: $('clips-time'),
    playBtn: $('clips-play-btn'),
    muteBtn: $('clips-mute'),
    fsBtn: $('clips-fs'),
    rateSel: $('clips-rate-sel'),
    expandTarget: document.querySelector('.clips-stage'),
    expandClass: 'pat-expanded',
    modalExpand: true,
  });
  transport.attachVideo();
  transport.attachKeyboard();

  let media = null, walk = null;
  const player = createClipPlayer({ video, transport, resolve: path => resolveAssetUrl(media, path),
    onPlay: () => walk.started(), onProblem: () => walk.unplayable() });
  walk = createClipWalk({
    host: $('clips'), player,
    read: () => readSnapshot('get_session_clips', 'sample-session-clips.json'),
    invoke: async (command, args) => {
      const invoke = await getInvoke();
      return invoke ? invoke(command, args) : { ok: true }; // the browser preview only pretends
    },
    held: async gameId => speedUpHoldsRecording({ invoke: await getInvoke() }, gameId),
    // Champ select takes this page's place (shell-outer.js), but not in the middle of a sentence.
    writing: on => { window.__revuActiveWork = on; },
  });

  // One click handler for the page: the transport's own actions first, then the walk's.
  document.addEventListener('click', (ev) => {
    // A click can move the card under the pointer. The second one of a double click then hits a link nobody aimed at.
    if (ev.detail > 1 && ev.target.closest('.clips-side a')) { ev.preventDefault(); return; }
    const target = ev.target.closest('[data-action]');
    if (!target) return;
    const { action } = target.dataset;
    if (transport.handleAction(action, target) || walk.handle(action, target, ev.detail > 1)) ev.preventDefault();
  });

  try { media = await getMedia(); } catch (err) { console.warn('[clips] recordings cannot be played:', err); }
  await walk.refresh();
  try { await (await getListen())?.('lcu-event', event => walk.onLive(event?.payload)); }
  catch (err) { console.warn('[clips] live updates are unavailable:', err); }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else void boot();
