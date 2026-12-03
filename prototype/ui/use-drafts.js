import { useState, useSyncExternalStore } from 'react';
import { sessionKey } from './agent.js';

export function draftKey(config, session) {
  if (session) return sessionKey(session);
  return `new:${JSON.stringify([config?.backend, config?.ssh ?? '', config?.cwd])}`;
}

function createDrafts() {
  const drafts = new Map();
  const listeners = new Set();
  function notify() {
    for (const listener of [...listeners]) listener();
  }

  function read(key, dispatched) {
    const entry = drafts.get(key);
    return entry === dispatched ? undefined : entry;
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function edit(key, text, files) {
    const entry = text || files?.length ? { text, files } : undefined;
    if (entry) drafts.set(key, entry);
    else if (!drafts.delete(key)) return;
    notify();
    return entry;
  }

  function move(from, to) {
    const entry = drafts.get(from);
    if (!entry || drafts.has(to)) return;
    drafts.delete(from);
    drafts.set(to, entry);
    notify();
  }

  function clearSent(entry) {
    // A new session may already have adopted this draft. Edits replace its identity.
    for (const [key, current] of drafts) {
      if (current !== entry) continue;
      drafts.delete(key);
      notify();
      return;
    }
  }

  return { read, subscribe, edit, move, clearSent };
}

export function useDrafts() {
  const [store] = useState(createDrafts);
  return store;
}

export function useDraftValue(store, key, dispatched, select) {
  return useSyncExternalStore(store.subscribe, () => select(store.read(key, dispatched)));
}
