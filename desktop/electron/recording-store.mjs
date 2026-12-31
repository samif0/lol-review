import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const presets = new Set(['720p30', '1080p30', '1080p60']);
const faultCode = value => typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value);
export const RECORDING_DEFAULTS = Object.freeze({ enabled: false, preset: '720p30' });

export function recordingSettings(value) {
  if (!value || Object.keys(value).some(key => !['enabled', 'preset'].includes(key))
      || typeof value.enabled !== 'boolean' || !presets.has(value.preset)) throw new Error('Invalid recording settings');
  return { enabled: value.enabled, preset: value.preset };
}

export async function atomicJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2), { flag: 'wx', flush: true });
    await rename(temporary, file);
  } catch (error) { await unlink(temporary).catch(() => {}); throw error; }
}
/** Waits for an answer, but no longer than `milliseconds`. After Revu itself was held up, for example by a slow disk,
 * Node runs overdue timers before it reads the answers that came meanwhile, and a healthy disk or recorder must not be
 * blamed for that. So the limit runs in steps of at most half a second, of which a hold-up of any length uses up one,
 * and after the last step the event loop takes one more turn, which reads an answer that already waits. */
export async function bounded(operation, milliseconds, code = 'recording-timeout') {
  let timer, steps = Math.ceil(milliseconds / 500);
  try { return await Promise.race([operation, new Promise((_, reject) => {
    timer = setInterval(() => {
      if (--steps <= 0) setImmediate(() => reject(Object.assign(new Error(code), { code })));
    }, milliseconds / steps);
  })]); } finally { clearInterval(timer); }
}

/** Why the host turned recording off after a native fault. It lives beside the
 * settings file, so older versions still read their settings unchanged. */
export const recordingFault = (code, at) => ({ schema: 1, code: faultCode(code) ? code : 'recorder-unavailable', at });
export async function readRecordingFault(profile) {
  try {
    const file = path.join(profile, 'recording-fault.json');
    if ((await lstat(file)).size > 4096) return null;
    const fault = JSON.parse(await readFile(file, 'utf8'));
    return fault?.schema === 1 && faultCode(fault.code) ? fault : null;
  } catch { return null; } // Informational: a missing or unreadable reason shows the plain off state.
}
/** Best effort: the reason is informational and never blocks the settings write. */
export async function writeRecordingFault(profile, fault) {
  const file = path.join(profile, 'recording-fault.json');
  await (fault ? atomicJson(file, fault) : unlink(file)).catch(() => {});
}
