// Cloud synchronisation: local entries -> Supabase, plus cached reference data.
import { supabase } from './supabase';
import * as db from './db';
import type { LocalCustomEntry, LocalEntry, Photographer, Student, SyncStatus } from './types';

function isLegacyResponseCheckError(error: string | null): boolean {
  return error === 'submit_entry did not confirm the original submission ID; this entry remains local.'
    || Boolean(error?.startsWith('submit_entry succeeded but returned an unexpected '));
}

function errorDetails(error: unknown): { message: string; status?: number } {
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { message?: unknown; status?: unknown; code?: unknown };
    const status = typeof candidate.status === 'number' ? candidate.status : undefined;
    const code = typeof candidate.code === 'string' ? ` (${candidate.code})` : '';
    return {
      message: `${typeof candidate.message === 'string'
        ? candidate.message
        : error instanceof Error
          ? error.message
          : 'Synchronization request failed'}${code}`,
      status,
    };
  }
  return { message: typeof error === 'string' ? error : 'Unexpected synchronization error' };
}

function isNetworkError(error: unknown): boolean {
  const { message, status } = errorDetails(error);
  return !navigator.onLine
    || (status !== undefined && (status === 408 || status === 429 || status >= 500))
    || /failed to fetch|network|load failed|fetch|timeout|temporar/i.test(message);
}

export async function refreshReferenceData(): Promise<void> {
  if (!navigator.onLine) return;
  const { data, error } = await supabase.rpc('get_photographers');
  if (error) throw error;
  await db.replacePhotographers((data ?? []) as Photographer[]);
}

export async function lookupStudent(last4: string): Promise<Student[]> {
  if (!navigator.onLine) return db.findStudentsByLast4(last4);

  const { data, error } = await supabase.rpc('lookup_student', { p_last4: last4 });
  if (error) {
    if (isNetworkError(error)) return db.findStudentsByLast4(last4);
    throw error;
  }

  const students = ((data ?? []) as Student[]).map((student) => ({
    ...student,
    email: student.email ?? null,
  }));
  await Promise.all(students.map((student) => db.putStudent(student)));
  return students;
}

type SyncItem =
  | { store: 'entries'; entry: LocalEntry }
  | { store: 'custom_entries'; entry: LocalCustomEntry };

function isRetryable(entry: LocalEntry | LocalCustomEntry): boolean {
  return entry.sync_status === 'pending'
    || (entry.sync_status === 'failed' && isLegacyResponseCheckError(entry.error));
}

async function syncEntries(deviceId: string): Promise<string[]> {
  const [normalEntries, customEntries] = await Promise.all([
    db.listEntriesForDevice(deviceId),
    db.listCustomEntriesForDevice(deviceId),
  ]);
  // Entries saved by the earlier local-only UI version are safe to queue now.
  for (const entry of customEntries.filter((candidate) => (candidate.sync_status as string) === 'local_only')) {
    await db.updateCustomEntry(entry.entry_id, { sync_status: 'pending', error: null });
    entry.sync_status = 'pending';
    entry.error = null;
  }
  const queue: SyncItem[] = [
    ...normalEntries
      .filter((entry) => isRetryable(entry))
      .map((entry) => ({ store: 'entries' as const, entry })),
    ...customEntries
      .filter((entry) => isRetryable(entry))
      .map((entry) => ({ store: 'custom_entries' as const, entry })),
  ].sort((a, b) => a.entry.created_at.localeCompare(b.entry.created_at));
  const errors: string[] = [];

  for (const item of queue) {
    const { entry } = item;
    if (!navigator.onLine) break;
    try {
      if (item.store === 'custom_entries') {
        const { data, error } = await supabase.rpc('submit_custom_entry', {
          p_submission_id: entry.entry_id,
          p_student_name: entry.student_name,
          p_roll_number: entry.roll_number,
          p_branch: entry.branch,
          p_photographer_id: entry.photographer_id,
          p_photo_ids: entry.photo_ids,
        });
        if (error) throw error;
        if (typeof data !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data)) {
          throw new Error('submit_custom_entry did not return a valid entry UUID; this entry remains local.');
        }
        if (data.toLowerCase() !== entry.entry_id.toLowerCase()) {
          throw new Error(
            'submit_custom_entry returned a different submission UUID; this entry remains local.',
          );
        }
      } else {
        const request = {
          p_entry_id: entry.entry_id,
          p_student_id: item.entry.student_id,
          p_photographer_id: entry.photographer_id,
          p_device_id: entry.device_id,
          p_branch: entry.branch,
          p_photo_ids: entry.photo_ids,
          p_photo_ids_raw: entry.photo_ids_raw,
          p_kind: 'entry',
          p_created_at_client: entry.created_at,
        };
        const result = await supabase.rpc('submit_entry', request);
        if (result.error) {
          if (result.error.code !== 'PGRST202') throw result.error;
          const matches = await lookupStudent(entry.last4);
          if (matches.length !== 1 || matches[0].student_id !== item.entry.student_id) {
            throw new Error(
              'The configured submit_entry function only accepts the last four digits, which do not uniquely identify this student. Update the Supabase RPC to the 9-argument contract before syncing this entry.',
            );
          }
          const compatibilityResult = await supabase.rpc('submit_entry', {
            p_submission_id: entry.entry_id,
            p_last4: entry.last4,
            p_photographer_id: entry.photographer_id,
            p_branch: entry.branch,
            p_photo_ids: entry.photo_ids,
          });
          if (compatibilityResult.error) {
            throw new Error(
              `submit_entry failed for both supported RPC signatures. ${result.error.message}; ${compatibilityResult.error.message}`,
            );
          }
        }
      }

      const patch = {
        sync_status: 'synced' as const,
        synced_at: new Date().toISOString(),
        error: null,
      };
      if (item.store === 'custom_entries') {
        await db.updateCustomEntry(entry.entry_id, patch);
      } else {
        await db.updateEntry(entry.entry_id, patch);
      }
    } catch (error) {
      const details = errorDetails(error);
      const temporary = isNetworkError(error);
      const patch = {
        sync_status: (temporary ? 'pending' : 'failed') as SyncStatus,
        error: details.message,
        attempts: entry.attempts + 1,
      };
      if (item.store === 'custom_entries') {
        await db.updateCustomEntry(entry.entry_id, patch);
      } else {
        await db.updateEntry(entry.entry_id, patch);
      }
      errors.push(`${entry.student_name} (${entry.last4}): ${details.message}`);
    }
  }

  return errors;
}

let running: Promise<void> | null = null;
let rerunRequested = false;

export function syncPending(deviceId: string): Promise<void> {
  if (running) {
    rerunRequested = true;
    return running;
  }
  running = (async () => {
    const errors: string[] = [];
    try {
      do {
        rerunRequested = false;
        const run = typeof navigator.locks?.request === 'function'
          ? await navigator.locks.request('btp-sync', () => syncEntries(deviceId))
          : await syncEntries(deviceId);
        errors.push(...run);
      } while (rerunRequested);
      if (errors.length > 0) throw new Error(errors.join('\n'));
    } finally {
      running = null;
      rerunRequested = false;
    }
  })();
  return running;
}

export async function retryFailed(deviceId: string): Promise<void> {
  const [entries, customEntries] = await Promise.all([
    db.listEntriesForDevice(deviceId),
    db.listCustomEntriesForDevice(deviceId),
  ]);
  for (const entry of entries.filter((candidate) =>
    candidate.sync_status === 'failed' || candidate.sync_status === 'roster_required')) {
    await db.updateEntry(entry.entry_id, { sync_status: 'pending', error: null });
  }
  for (const entry of customEntries.filter((candidate) => candidate.sync_status === 'failed')) {
    await db.updateCustomEntry(entry.entry_id, { sync_status: 'pending', error: null });
  }
  await syncPending(deviceId);
}

export function startSyncLoop(deviceId: string, onError: (message: string) => void): () => void {
  const tick = () => {
    if (navigator.onLine) {
      void syncPending(deviceId).catch((error: unknown) => onError(errorDetails(error).message));
    }
  };
  tick();
  const intervalId = window.setInterval(tick, 20_000);
  window.addEventListener('online', tick);
  return () => {
    window.clearInterval(intervalId);
    window.removeEventListener('online', tick);
  };
}
