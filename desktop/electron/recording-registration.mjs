import { stat } from 'node:fs/promises';

const validId = value => Number.isSafeInteger(value) && value > 0;
const REJECTION_LIMIT = 5;

/** The sidecar answers 409 for a conflicting identity, which repeating the same frozen
 * body cannot change. Its 400 also covers a file that is briefly locked or still settling,
 * so a 400 is final only once the file is gone or resized, or after five answers in a row.
 * Timeouts, an unavailable sidecar, 503 and other 5xx responses remain retryable.
 */
export async function registrationRejected(error, session, inspect = stat) {
  if (error?.status === 409) return true;
  if (error?.status !== 400) return false;
  session.rejections = (session.rejections ?? 0) + 1;
  if (session.rejections >= REJECTION_LIMIT) return true;
  try { return (await inspect(session.filePath)).size !== session.fileSize; }
  catch (failure) { return failure?.code === 'ENOENT'; }
}

/** League's live clock answers during the loading screen with a value that stands still
 * (about 0.04 s), so one reading cannot place the video on the game clock: a recording that
 * anchored on it put every timeline marker early by the rest of the loading screen. A clock
 * is running when two readings, 1 to 30 seconds apart, moved together to within a second.
 */
export function gameClockIsRunning(earlier, later) {
  if (!earlier || !later) return false;
  const wall = (Date.parse(later.observedAt) - Date.parse(earlier.observedAt)) / 1000;
  const game = later.gameTimeSeconds - earlier.gameTimeSeconds;
  return Number.isFinite(wall) && Number.isFinite(game) && wall >= 1 && wall <= 30 && Math.abs(game - wall) <= 1;
}

// The length League gives for a match and the live clock that places the video on it differ by a few
// seconds, so a whole video may stop this long before that length (RecordingTimeline.CoversMatch in the core).
const END_TOLERANCE_SECONDS = 10;
const UNCONFIRMED_END = new Set(['match-end-unverified', 'match-end-coverage-unverified']);

/** True while the only thing missing is proof that the video reaches the end of its match.
 * That is not a recording known to miss part of it.
 */
export const endUnconfirmed = decision => !decision.complete && UNCONFIRMED_END.has(decision.reason);

/** Proof that the match went on after the video ended. At an ordinary end the client can still call the
 * match in progress up to 24 s after League closed, so only an answer given later than that counts.
 */
function matchWentOn(session, context, ended, videoEnd) {
  if (ended) {
    const end = context.lastEndedGameLengthSeconds > 0 ? context.lastEndedGameLengthSeconds : context.lastEndedGameTimeSeconds;
    return end > 0 && videoEnd < end - END_TOLERANCE_SECONDS;
  }
  return context?.isGameInProgress === true && context.gameId === session.gameId
    && Date.parse(context.observedAt) - Date.parse(session.stoppedAt) >= 30_000;
}

/** Freeze one registration body from durable session facts and the latest match context.
 * Completion requires a verified start plus proof of the exact match's end: a fresh reading of
 * its clock, or the length League gives for it.
 */
export function registrationFor(session, context) {
  const ended = validId(session.gameId) && context?.lastEndedGameId === session.gameId;
  const anchor = session.gameClockAnchor;
  const offset = anchor && session.startedAtVerified === true
    ? anchor.gameTimeSeconds + (Date.parse(session.startedAt) - Date.parse(anchor.observedAt)) / 1000 : null;
  const gameTimeAtVideoStart = Number.isFinite(offset) && offset >= -600 && offset <= 7200 ? offset : null;
  const startsInTime = gameTimeAtVideoStart !== null && gameTimeAtVideoStart <= 2;
  const videoEnd = gameTimeAtVideoStart === null ? NaN : gameTimeAtVideoStart + session.durationSeconds;
  const endClock = context?.lastEndedGameTimeSeconds;
  const endObserved = Date.parse(context?.lastEndedObservedAt);
  const endConfirmed = Date.parse(context?.lastEndedConfirmedAt);
  const freshEndClock = Number.isFinite(endClock) && endClock > 0
    && Number.isFinite(endObserved) && Number.isFinite(endConfirmed)
    && endConfirmed >= endObserved && endConfirmed - endObserved <= 10_000;
  const matchLength = context?.lastEndedGameLengthSeconds;
  const coversEnd = ended && ((freshEndClock && videoEnd >= endClock - 2)
    || (matchLength > 0 && videoEnd >= matchLength - END_TOLERANCE_SECONDS));
  const matchEndEvidence = ended ? { gameTimeSeconds: endClock ?? null,
    observedAt: context.lastEndedObservedAt ?? null,
    confirmedAt: context.lastEndedConfirmedAt ?? null, lengthSeconds: matchLength ?? null, coversEnd } : null;
  const complete = coversEnd && !session.reason && startsInTime;
  const reason = complete ? session.reason : session.reason || (!startsInTime ? 'late-or-unverified-start'
    : matchWentOn(session, context, ended, videoEnd) ? 'ended-before-match'
      : ended ? 'match-end-coverage-unverified' : 'match-end-unverified');
  return { gameTimeAtVideoStart, matchEndEvidence, complete, reason,
    registration: { sessionId: session.sessionId, gameId: session.gameId, filePath: session.filePath,
      fileSize: session.fileSize, durationSeconds: session.durationSeconds, startedAt: session.startedAt,
      complete, gameTimeAtVideoStart } };
}
