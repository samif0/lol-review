/**
 * Per-isolate, per-user minute buckets for the clip upload and transcription
 * routes. Modeled on index.ts authIpBuckets/pruneBuckets.
 *
 * These routes must NEVER call chargeRiot: that spends the Riot Durable
 * Object budget, which is reserved for the Riot passthrough. Multipart part
 * uploads are not bucketed here; they are bounded by auth, row ownership, the
 * per-row cap and the per-user daily budget in D1 (upload_part_usage).
 */

import { jsonResponse } from "./http";

type Bucket = { count: number; windowStartMs: number };

const WINDOW_MS = 60_000;
const MAX_TRACKED_BUCKETS = 10_000;

export const UPLOAD_INIT_PER_MINUTE_PER_USER = 6;
export const CLIP_UPLOAD_PER_MINUTE_PER_USER = 30;
export const TRANSCRIBE_PER_MINUTE_PER_USER = 30;
export const VOD_STATUS_PER_MINUTE_PER_USER = 30;
export const VOD_INIT_PER_MINUTE_PER_USER = 6;
export const AI_CLIPS_PER_MINUTE_PER_USER = 20;

const uploadInitBuckets = new Map<string, Bucket>();
const clipUploadBuckets = new Map<string, Bucket>();
const transcribeBuckets = new Map<string, Bucket>();
const vodStatusBuckets = new Map<string, Bucket>();
const vodInitBuckets = new Map<string, Bucket>();
const aiClipsBuckets = new Map<string, Bucket>();

function pruneBuckets(map: Map<string, Bucket>, nowMs: number): void {
  if (map.size < MAX_TRACKED_BUCKETS) return;
  for (const [key, bucket] of map) {
    if (nowMs - bucket.windowStartMs >= WINDOW_MS) map.delete(key);
  }
  if (map.size >= MAX_TRACKED_BUCKETS) map.clear();
}

function takeOrDeny(map: Map<string, Bucket>, userId: number, limit: number): Response | null {
  const now = Date.now();
  pruneBuckets(map, now);
  const key = String(userId);
  let b = map.get(key);
  if (!b) {
    b = { count: 0, windowStartMs: now };
    map.set(key, b);
  }
  if (now - b.windowStartMs >= WINDOW_MS) {
    b.windowStartMs = now;
    b.count = 0;
  }
  if (b.count >= limit) {
    return jsonResponse(
      { error: "rate_limited", message: "Too many requests. Try again in a minute." },
      429,
      { "Retry-After": "60" },
    );
  }
  b.count++;
  return null;
}

/** POST /clips/uploads: 6 per minute per user. */
export function uploadInitLimitOrDeny(userId: number): Response | null {
  return takeOrDeny(uploadInitBuckets, userId, UPLOAD_INIT_PER_MINUTE_PER_USER);
}

/** POST /clips (single-request upload): 30 per minute per user. */
export function clipUploadLimitOrDeny(userId: number): Response | null {
  return takeOrDeny(clipUploadBuckets, userId, CLIP_UPLOAD_PER_MINUTE_PER_USER);
}

/** POST /transcribe: 30 per minute per user. */
export function transcribeLimitOrDeny(userId: number): Response | null {
  return takeOrDeny(transcribeBuckets, userId, TRANSCRIBE_PER_MINUTE_PER_USER);
}

/** GET /vod-shares/status: 30 per minute per user. */
export function vodStatusLimitOrDeny(userId: number): Response | null {
  return takeOrDeny(vodStatusBuckets, userId, VOD_STATUS_PER_MINUTE_PER_USER);
}

/** POST /vod-shares/uploads: 6 per minute per user, separate from clip init. */
export function vodInitLimitOrDeny(userId: number): Response | null {
  return takeOrDeny(vodInitBuckets, userId, VOD_INIT_PER_MINUTE_PER_USER);
}

/** POST /ai-clips/*: 20 per minute per user. */
export function aiClipsLimitOrDeny(userId: number): Response | null {
  return takeOrDeny(aiClipsBuckets, userId, AI_CLIPS_PER_MINUTE_PER_USER);
}

/** Test hook: forget every bucket in this isolate. */
export function resetUserLimits(): void {
  uploadInitBuckets.clear();
  clipUploadBuckets.clear();
  transcribeBuckets.clear();
  vodStatusBuckets.clear();
  vodInitBuckets.clear();
  aiClipsBuckets.clear();
}
