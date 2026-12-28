// Shared Electron-to-sidecar command contract. Routes are explicit; helpers only
// supply the repeated envelope, argument-query mapping and deadline defaults.
// C# routes validate domain payload fields; validateCommand checks the IPC envelope.
const get = (route, args = {}, options = {}) => ({
  method: 'GET', route, args,
  ...(Object.keys(args).length ? { query: Object.fromEntries(Object.keys(args).map(key => [key, key])) } : {}),
  timeoutMs: 10_000, ...options,
});
const post = (route, { payload = true, timeoutMs = 30_000, ...options } = {}) => ({
  method: 'POST', route, args: payload ? { payload: 'object' } : {}, timeoutMs, ...options,
});
const native = (args = {}, options = {}) => ({ method: 'NATIVE', route: null, args, ...options });

const definitions = {
  set_window_resolution: native({"resolution":"string"}),
  get_dashboard: get("/api/dashboard"),
  get_pregame: get("/api/pregame", {"myChampion":"string?","enemy":"string?","role":"string?","participantMap":"string?"}),
  start_lcu_events: {"method":"SSE","route":"/api/events","args":{}},
  set_pregame_mood: post("/api/pregame/mood"),
  set_pregame_intent: post("/api/pregame/intent"),
  save_pregame_ifthen: post("/api/pregame/ifthen"),
  set_pregame_practiced: post("/api/pregame/practiced"),
  save_pregame_draft: post("/api/pregame/prompt/draft"),
  get_games: get("/api/games", {"view":"string?","page":"integer?"}, {"positiveQuery":["page"]}),
  get_objectives: get("/api/objectives"),
  get_objective_games: get("/api/objective/games", {"id":"integer"}),
  get_objective_notes: get("/api/objective/notes", {"id":"integer"}),
  get_objective: get("/api/objective", {"id":"integer"}),
  get_review: get("/api/review", {"gameId":"integer?"}, {"positiveQuery":["gameId"]}),
  get_rules: get("/api/rules"),
  get_tiltcheck: get("/api/tiltcheck"),
  get_patterns: get("/api/patterns"),
  get_pattern_nudge: get("/api/patterns/nudge"),
  get_vod: get("/api/vod", {"gameId":"integer"}),
  get_config: get("/api/config"),
  start_block: post("/api/block/start"),
  end_block: post("/api/block/end"),
  start_stint: post("/api/stint/start"),
  end_stint: post("/api/stint/end"),
  get_stint: get("/api/stint"),
  save_review: post("/api/review/save"),
  skip_review: post("/api/review/skip"),
  set_review_skipped: post("/api/review/skipped"),
  set_game_remake: post("/api/review/remake"),
  delete_review: post("/api/review/delete"),
  create_objective: post("/api/objective/create"),
  update_objective: post("/api/objective/update"),
  set_objective_priority: post("/api/objective/priority"),
  complete_objective: post("/api/objective/complete"),
  delete_objective: post("/api/objective/delete"),
  run_reset: post("/api/reset"),
  delete_tiltcheck: post("/api/tiltcheck/delete"),
  save_config: post("/api/config/save"),
  delete_game: post("/api/game/delete"),
  set_game_hidden: post("/api/game/hide"),
  reset_all_data: post("/api/settings/reset", {"payload":false,"sideEffect":"restart-after-write"}),
  restore_backup: post("/api/settings/restore", {"sideEffect":"restart-after-write"}),
  save_review_draft: post("/api/review/draft/save"),
  set_evidence_polarity: post("/api/evidence/polarity"),
  set_evidence_objective: post("/api/evidence/objective"),
  set_evidence_prompt: post("/api/evidence/prompt"),
  set_evidence_status: post("/api/evidence/status"),
  save_prompt_answer: post("/api/prompt/answer/save"),
  set_focus_adherence: post("/api/focus-adherence"),
  create_rule: post("/api/rule/create"),
  update_rule: post("/api/rule/update"),
  toggle_rule: post("/api/rule/toggle"),
  set_rule_enforce: post("/api/rule/enforce"),
  override_hard_stop: post("/api/hardstop/override"),
  delete_rule: post("/api/rule/delete"),
  get_matchups: get("/api/matchups"),
  get_matchups_export_markdown: get("/api/matchups/export", {"lane":"string?","last":"integer?"}, {"positiveQuery":["last"]}),
  create_matchup: post("/api/matchup/create"),
  create_matchup_from_last_game: post("/api/matchup/from-last-game"),
  create_matchup_from_game: post("/api/matchup/from-game"),
  update_matchup: post("/api/matchup/update"),
  save_matchup_notes: post("/api/matchup/notes"),
  delete_matchup: post("/api/matchup/delete"),
  save_event_correction: post("/api/event/correct"),
  revert_event_correction: post("/api/correction/revert"),
  export_event_corrections: get("/api/corrections/export", {"gameId":"integer?"}, {"positiveQuery":["gameId"]}),
  add_bookmark: post("/api/bookmark/add"),
  update_bookmark_note: post("/api/bookmark/note"),
  delete_bookmark: post("/api/bookmark/delete"),
  set_bookmark_tag: post("/api/bookmark/tag"),
  set_bookmark_quality: post("/api/bookmark/quality"),
  extract_clip: post("/api/clip/extract", { timeoutMs: 280_000 }),
  // Accepted background work in the sidecar: the deadline only bounds how long the page
  // waits for the result; the batch and the download continue past it (SSE carries progress).
  auto_clip_objectives: post("/api/clip/auto-objectives", { timeoutMs: 280_000 }),
  mark_pattern_reviewed: post("/api/pattern/mark-reviewed"),
  save_pattern_moment_note: post("/api/pattern/moment/note"),
  get_active_objectives: get("/api/objectives/active"),
  save_manual_game: post("/api/game/manual"),
  get_missed_games: get("/api/missed-games"),
  resolve_missed_game: post("/api/missed-games/resolve"),
  auth_login: post("/api/auth/login"),
  auth_verify: post("/api/auth/verify"),
  auth_resolve: post("/api/auth/resolve"),
  auth_logout: post("/api/auth/logout", {"payload":false}),
  auth_clear_partial: post("/api/auth/clear-partial", {"payload":false}),
  get_auth_status: get("/api/auth/status"),
  share_clip: post("/api/clip/upload", { timeoutMs: 60_000 }),
  get_clip_share_status: get("/api/clip/share-status", { bookmarkId: 'integer' }),
  mix_clip_narration: post("/api/clip/narration/mix", { timeoutMs: 280_000 }),
  delete_clip_narration: post("/api/clip/narration/delete"),
  transcribe_clip_narration: post("/api/clip/narration/transcribe"),
  delete_clip: post("/api/clip/delete"),
  // Full-game sharing runs as one sidecar background job: start answers at once and
  // vodShareProgress SSE events carry the encode and upload; status is the fallback poll.
  get_vod_share_status: get("/api/vod-share/status", {"gameId":"integer"}, { timeoutMs: 20_000 }),
  start_vod_share: post("/api/vod-share/start", { timeoutMs: 60_000 }),
  cancel_vod_share: post("/api/vod-share/cancel"),
  stop_vod_share: post("/api/vod-share/stop", { timeoutMs: 30_000 }),
  // AI clip finding: find answers at once and aiClipsProgress SSE events say when to re-read the status.
  get_ai_clips_status: get("/api/ai-clips/status", { gameId: 'integer' }),
  // Every clip of the last session's games. The host grants those recordings to the page that asked.
  get_session_clips: get("/api/ai-clips/session"),
  // The same answer for Home, which only counts. The host grants no recordings here: when two answers
  // cross, it turns one down, and Home asks twice as it opens.
  check_session_clips: get("/api/ai-clips/session"),
  find_ai_clips: post("/api/ai-clips/find"),
  cancel_ai_clips: post("/api/ai-clips/cancel"),
  keep_ai_clip: post("/api/ai-clips/keep", { timeoutMs: 280_000 }),
  drop_ai_clip: post("/api/ai-clips/drop"),
  // C0.7: no main-to-sidecar call may wait longer than 290 s (undici gives up on
  // response headers at 300 s), so the synchronous backfill is bounded just below it.
  run_backfill: post("/api/backfill/start", { payload: false, timeoutMs: 290_000 }),
  get_settings_status: get("/api/settings/status"),
  recover_missing_games: post("/api/settings/recover-games", { payload: false, timeoutMs: 120_000 }),
  check_update: get("/api/update/check"),
  download_update: post("/api/update/download", { payload: false, timeoutMs: 280_000 }),
  apply_update: native({}, {"sideEffect":"apply-update-stop-sidecar-exit"}),
  // The sidecar writes the full export into Documents\Revu and answers with its path; the
  // Markdown never crosses the renderer.
  export_review_data: post("/api/settings/export", { payload: false, timeoutMs: 120_000 }),
  get_review_export_markdown: get("/api/review/export", {"gameId":"integer"}),
  app_version: native(),
  get_recording_status: native(),
  save_recording_settings: native({ payload: 'object' }),
  open_recordings_folder: native(),
  // "Speed up" for a linked built-in recording: the host resolves the file from the
  // game's own VOD snapshot and never accepts a path from the page. Settings lists the
  // recordings that still open slowly; the answer names games only, never a path.
  list_recording_optimizations: native({}),
  get_recording_optimization: native({ gameId: 'integer' }),
  optimize_recording: native({ gameId: 'integer' }),
  get_background_settings: native(),
  save_background_settings: native({ payload: 'object' }),
  // The shell reports the colors it shows; the host paints the window and remembers them
  // for the next launch's splash. The host validates {mode, background, text, pref?}.
  set_window_appearance: native({ payload: 'object' }),
  pick_folder: native({ defaultPath: 'string?' }),
  save_export_file: native({"fileName":"string","markdown":"string"}),
  copy_text_to_clipboard: native({ text: 'string' }),
  get_microphone_access: native(),
  open_microphone_settings: native(),
  open_log_folder: native(),
  open_export_folder: native(),
};

for (const definition of Object.values(definitions)) {
  Object.freeze(definition.args);
  if (definition.query) Object.freeze(definition.query);
  if (definition.positiveQuery) Object.freeze(definition.positiveQuery);
  Object.freeze(definition);
}
export const COMMANDS = Object.freeze(definitions);

export function validateCommand(command, args = {}) {
  if (typeof command !== 'string' || !Object.hasOwn(COMMANDS, command)) {
    throw new Error('Unsupported desktop command');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Command arguments must be an object');
  const definition = COMMANDS[command];
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(definition.args, key)) throw new TypeError(`Unexpected argument: ${key}`);
  }
  for (const [key, type] of Object.entries(definition.args)) {
    const value = args[key];
    if (value == null && type.endsWith('?')) continue;
    const base = type.replace('?', '');
    const valid = base === 'integer' ? Number.isSafeInteger(value)
      : base === 'object' ? !!value && typeof value === 'object' && !Array.isArray(value)
      : typeof value === 'string';
    if (!valid) throw new TypeError(`Invalid argument: ${key}`);
  }
  return definition;
}
