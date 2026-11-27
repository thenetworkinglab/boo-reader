// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// Promise RPC to module workers.
export function createClient(url) {
  const worker = new Worker(url, { type: 'module' });
  const pending = new Map();
  let next = 1;
  worker.onmessage = ({ data: { id, result, error } }) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    error ? p.reject(new Error(error)) : p.resolve(result);
  };
  worker.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(e.message || 'worker failed'));
    pending.clear();
  };
  return {
    call(op, args) {
      return new Promise((resolve, reject) => {
        const id = next++;
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, op, args });
      });
    },
    terminate() { worker.terminate(); },
  };
}

// The single-file build supplies blob: URLs for its inlined workers.
export const workerUrl = (name) =>
  globalThis.__BOO_WORKER_URLS?.[name] ?? new URL(`./${name}-worker.js`, import.meta.url);

export const geistWorkerUrl = workerUrl('geist');

// The reader's own libgeist worker.
const reader = createClient(geistWorkerUrl);
export const call = (op, args) => reader.call(op, args);
