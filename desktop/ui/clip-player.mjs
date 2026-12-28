// Plays one stretch of a game recording at a time, over many recordings, on the page's shared
// transport (vodtransport.js). A clip is a stretch of the full recording until it is saved, so the
// player pauses at its end once; stepping back to see what led to it keeps that stop, and playing on
// or seeking past it lets the recording run.

const NEAR_S = 1;      // a seek can land just before the time it asked for
const PASSED_S = 2;    // further past the end than this was a seek, not playback

/**
 * @param resolve (path) => the address the page may play, or '' when it may not
 * @param onPlay the video started, by the page or by the player's own controls
 * @param onProblem the recording could not be played
 */
export function createClipPlayer({ video, transport, resolve, onPlay = () => {}, onProblem = () => {} }) {
  let loaded = '', stop = null;

  function watchEnd() {
    if (!stop) return;
    const at = transport.currentTime;
    if (at < stop.end) { if (at >= stop.start - NEAR_S) stop.reached = true; return; }
    if (!stop.reached) return;   // still on its way to the start
    const { end } = stop;
    stop = null;
    if (at < end + PASSED_S) transport.pause();
  }
  video.addEventListener('timeupdate', watchEnd);
  video.addEventListener('play', () => onPlay());
  // Every new recording starts at the default speed, so the player's own choice becomes the default.
  video.addEventListener('ratechange', () => { if (video.playbackRate > 0) video.defaultPlaybackRate = video.playbackRate; });

  function clear() {
    loaded = ''; stop = null;
    transport.unload();
  }

  return {
    /** Goes to a stretch, in game-clock seconds, and plays it unless told not to. False when it cannot be played. */
    open({ path, start, end, origin = 0 }, play = true) {
      const from = Math.max(start, origin);
      // The same recording only needs a seek, once it has loaded far enough to take one.
      if (path === loaded && video.readyState >= 1) {
        stop = { start: from, end, reached: false };
        transport.seekTo(from);
        if (play) transport.play(); else transport.pause();
        return true;
      }
      const url = path ? resolve(path) : '';
      if (!url) { clear(); return false; }
      loaded = path;
      stop = { start: from, end, reached: false };
      transport.load(url, { startSeconds: from, gameTimeAtVideoStart: origin, autoplay: play,
        onError: () => { clear(); onProblem(); } });
      return true;
    },
    pause: () => transport.pause(),
    clear,
  };
}
