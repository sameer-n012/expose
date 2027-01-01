/** Typed wrappers for the import job commands. */
import { Channel, invoke } from '@tauri-apps/api/core';
import type { ImportEvent, ImportRequest } from './types';

/**
 * Starts a copy or move import. The backend sends progress events through a
 * channel. Events can arrive before the promise resolves.
 *
 * @returns the job id. Rejects with a `CommandError` for a bad request, or
 * when a job already runs.
 */
export function startImport(request: ImportRequest, onEvent: (event: ImportEvent) => void): Promise<number> {
  const channel = new Channel<ImportEvent>();
  channel.onmessage = onEvent;
  return invoke<number>('import_start', { request, onEvent: channel });
}

/** Asks the backend to stop a job. The job sends a `finished` event with `cancelled: true`. */
export function cancelImport(jobId: number): Promise<void> {
  return invoke<void>('import_cancel', { jobId });
}
