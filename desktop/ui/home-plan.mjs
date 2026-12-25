import { relativeDay } from './journal-takeaway.mjs';

// What Home says to do next. planHome turns the get_dashboard snapshot (and a mistake
// trend ready to review, from home-patterns.mjs) into an ordered list of steps: the first
// one leads the page, the rest follow under "After that". Everything here is pure, so the
// order and the words are tested without a page. app.js paints the result.
//
//   A session is open   finish it (left over from yesterday) or play it, then reviews
//   Otherwise           newest match to review, the rest of the queue, repeated mistakes,
//                       a learning objective when there is none, then a new session

const text = value => (typeof value === 'string' ? value.trim() : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const matchupOf = g => {
  const champ = g?.championName || 'Game';
  return g?.enemyChampion ? `${champ} vs ${g.enemyChampion}` : champ;
};
export const reviewHref = g => `review.html?gameId=${encodeURIComponent(g.gameId)}`;
export const QUEUE_HREF = 'games.html?view=queue';

/** 'idle', 'running' (today's open session) or 'carried' (yesterday's, never finished). */
export function sessionState(d) {
  const intent = d?.intent || {};
  if (!intent.sessionIntention || intent.debriefRating != null) return 'idle';
  return intent.carriedOver ? 'carried' : 'running';
}

/**
 * The matches waiting for review. The count covers the whole recent queue; the snapshot's
 * item list is capped, so its length is not the count.
 */
export function pendingReviews(d) {
  const u = d?.unreviewed || {};
  const items = Array.isArray(u.items) ? u.items : [];
  const total = Number(u.count);
  const count = u.allReviewed ? 0 : u.count != null && Number.isFinite(total)
    ? Math.max(0, Math.trunc(total)) : items.length;
  const games = count > 0 ? items.filter(item => item && item.gameId != null && !item.hasReview) : [];
  return { count, games };
}

/** The focus Home offers for a new session: the priority objective, else the first one. */
export function suggestedFocus(d) {
  const objectives = (Array.isArray(d?.activeObjectives) ? d.activeObjectives : []).filter(o => text(o?.title));
  return text((objectives.find(o => o.isPriority) || objectives[0])?.title).slice(0, 120);
}

/** Every step in order. Steps: session {state}, review {game}, queue {games, count}, patterns {trend}, objective. */
export function planHome(d, { trend = null } = {}) {
  const state = sessionState(d);
  const session = { kind: 'session', state };
  const { count, games } = pendingReviews(d);
  const steps = [];
  if (state === 'idle') {
    // The newest match stands alone, so it can lead; the rest of the queue is one step.
    if (games.length) steps.push({ kind: 'review', game: games[0] });
    const rest = games.slice(1), left = count - (games.length ? 1 : 0);
    if (left === 1 && rest.length) steps.push({ kind: 'review', game: rest[0] });
    else if (left > 0) steps.push({ kind: 'queue', games: rest, count: left, more: games.length > 0 });
  } else {
    steps.push(session);
    if (count === 1 && games.length) steps.push({ kind: 'review', game: games[0] });
    else if (count > 0) steps.push({ kind: 'queue', games, count, more: false });
  }
  if (trend) steps.push({ kind: 'patterns', trend });
  if (state === 'idle') {
    // An absent list means the snapshot said nothing about objectives, not that there are none.
    if (Array.isArray(d?.activeObjectives) && !d.activeObjectives.length) steps.push({ kind: 'objective' });
    steps.push(session);
  }
  return steps;
}

function kdaOf(g) {
  if ([g.kills, g.deaths, g.assists].every(Number.isFinite)) return `${g.kills} / ${g.deaths} / ${g.assists}`;
  return g.kdaText ? String(g.kdaText).split('/').map(part => part.trim()).join(' / ') : '';
}
/** {word, key}: "Victory" and its data-result, or empty when the snapshot does not say. */
export function resultOfMatch(g) {
  if (g?.isRemake) return { word: 'Remake', key: 'remake' };
  if (typeof g?.win === 'boolean') return g.win ? { word: 'Victory', key: 'win' } : { word: 'Defeat', key: 'loss' };
  return { word: text(g?.winLossText), key: '' };
}
export function matchDetails(g, today) {
  const day = relativeDay(g.datePlayed, today);
  const when = day ? day[0].toUpperCase() + day.slice(1) : g.datePlayed;
  return [kdaOf(g), g.duration, when].filter(Boolean).join(' · ');
}

/** The lead's words for every step except the session, which the composer speaks for. */
export function leadView(step, d) {
  if (step.kind === 'review') {
    const focus = suggestedFocus(d);
    return { title: `Review ${matchupOf(step.game)}`, result: resultOfMatch(step.game), meta: matchDetails(step.game, d?.today),
      focusLabel: focus ? 'Learning objective: ' : '', focus, why: '', action: 'Review match', href: reviewHref(step.game), skipId: String(step.game.gameId), skipName: matchupOf(step.game) };
  }
  const plain = { result: { word: '', key: '' }, meta: '', focusLabel: '', focus: '', skipId: '', skipName: '' };
  if (step.kind === 'queue') {
    return { ...plain, title: `Review ${plural(step.count, 'match', 'matches')}`, why: 'They are waiting in your Match library.',
      action: 'Open Match library', href: QUEUE_HREF };
  }
  if (step.kind === 'patterns') {
    return { ...plain, title: `Go over ${plural(step.trend.moments, 'repeated mistake')}`, focus: step.trend.title,
      why: `${step.trend.games > 0 ? `From ${plural(step.trend.games, 'game')}. ` : ''}Watch them back to back and look for what they share.`,
      action: 'Watch them', href: step.trend.href };
  }
  return { ...plain, title: 'Choose one thing to practice',
    why: 'A learning objective gives each session a focus and each review something to check.',
    action: 'Add a learning objective', href: 'objectives.html' };
}

/** One row under "After that". */
export function rowView(step, d) {
  if (step.kind === 'review') {
    const { word } = resultOfMatch(step.game);
    return { icon: 'review', title: `Review ${matchupOf(step.game)}`, sub: [word, matchDetails(step.game, d?.today)].filter(Boolean).join(' · '),
      href: reviewHref(step.game) };
  }
  if (step.kind === 'queue') {
    const named = step.games.slice(0, 2).map(matchupOf);
    const others = step.count - named.length;
    const list = others > 0 ? [...named, `${others} more`] : named;
    const sub = named.length ? (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0]) : 'In your Match library';
    return { icon: 'review', title: `Review ${step.count} ${step.more ? 'more ' : ''}${step.count === 1 ? 'match' : 'matches'}`, sub, href: QUEUE_HREF };
  }
  if (step.kind === 'patterns') {
    return { icon: 'patterns', title: `Go over ${plural(step.trend.moments, 'repeated mistake')}`,
      sub: [step.trend.title, step.trend.games > 0 ? `across ${plural(step.trend.games, 'game')}` : ''].filter(Boolean).join(', '), href: step.trend.href };
  }
  return { icon: 'objective', title: 'Choose a learning objective', sub: 'One skill to practice and check in reviews', href: 'objectives.html' };
}

/** The composer's words: {kicker, title, detail, own}. own marks a title in the player's own words. */
export function sessionView(d) {
  const intent = d?.intent || {};
  const state = sessionState(d);
  const tags = [intent.stintBlockNumber != null ? `Block #${intent.stintBlockNumber}` : '', intent.withCoach ? 'With coach' : ''].filter(Boolean);
  if (state === 'running') {
    return { kicker: ['Session in progress', ...tags].join(' · '), title: String(intent.sessionIntention), own: true,
      detail: "Queue when you're ready, and finish the session when you're done playing." };
  }
  if (state === 'carried') {
    return { kicker: ['Previous session', ...tags].join(' · '), title: 'Finish your last session', own: false,
      detail: `Your focus was "${text(intent.sessionIntention)}". Rate how it went, then start a new one.` };
  }
  // A rating on today's session means it was finished.
  if (intent.sessionIntention) {
    return { kicker: 'Session finished', title: "You're all caught up", own: false,
      detail: "No recent matches are waiting for review. Start another session when you're ready." };
  }
  return { kicker: 'Next', title: 'Start a session', own: false, detail: 'No recent matches are waiting for review. Pick one focus, then queue.' };
}

/** "2 games today: 1 win, 1 loss." */
export function todayLine(stats) {
  const total = Math.max(0, Math.trunc(Number(stats?.totalGames) || 0));
  if (!total) return 'No games yet today.';
  const wins = Math.trunc(Number(stats.wins) || 0), losses = Math.trunc(Number(stats.losses) || 0);
  const record = [wins > 0 ? plural(wins, 'win') : '', losses > 0 ? plural(losses, 'loss', 'losses') : ''].filter(Boolean).join(', ');
  return `${plural(total, 'game')} today${record ? `: ${record}` : ''}.`;
}
