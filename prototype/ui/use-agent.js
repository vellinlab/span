import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createAgent, mergeSessions, mergeStartupSessions, sessionKey } from './agent.js';
import { reconcileRoster, recordRosterUpdate, updateRoster } from './delegation.js';
import { attachmentArtifacts } from './file-references.js';
import { rememberWorkspace, savedSession } from './recent-workspaces.js';
import { applyTimeline, historyRows, isLongReplyDelta, mergeHistory, streamRefreshMs } from './timeline.js';
import { mergeAccountQuota } from './usage.js';
import { observeWindowHidden } from './window-visibility.js';

const PAGE_SIZE = 20;
const RESTORE_LOOKAHEAD = 3;
const TIMELINE_EVENT_LIMIT = 128;
const TIMELINE_TEXT_LIMIT = 64 * 1024;

export function useAgent(config, { report, clearError, adoptDraft, jumpToLatest, suspendTimeline }) {
  const [api, setApi] = useState(null);
  const [connection, setConnection] = useState('connecting');
  const [route, setRoute] = useState('');
  const [sessions, setSessions] = useState([]);
  const [sessionCursor, setSessionCursor] = useState(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [archived, setArchived] = useState(false);
  const [session, setSession] = useState(null);
  const [rows, publishRows] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [historyCursors, setHistoryCursors] = useState([]);
  const [loading, setLoading] = useState(false);
  const [run, setRun] = useState(null);
  const [stopping, setStopping] = useState(false);
  const [requests, setRequests] = useState([]);
  const [goal, setGoal] = useState(null);
  const [usage, setUsage] = useState({});
  const [usageRefreshing, setUsageRefreshing] = useState(false);
  const [teams, setTeams] = useState([]);
  const [members, setMembers] = useState([]);
  const [models, setModels] = useState([]);
  const [options, setOptions] = useState({});

  const layer = useRef(0);
  // Different renderer loads must never reuse transport generations.
  const generation = useRef(Math.trunc(performance.timeOrigin * 1000));
  const active = useRef(null);
  const agent = useRef(null);
  const busy = useRef(false);
  const currentRun = useRef(null);
  const stopRequest = useRef(null);
  const callbacks = useRef({ goal: 0, run: 0, catalog: 0, pinned: 0 });
  const requestedArchiveView = useRef(false);
  const pendingPage = useRef(null);
  const pendingSend = useRef(null);
  const usageRefresh = useRef(null);
  const rosterRefresh = useRef(null);
  const queue = useRef({ events: [], characters: 0 });
  const frame = useRef(0);
  const streamTimer = useRef(0);
  const streamPublication = useRef(null);
  const bufferedRows = useRef(rows);
  const publicationPaused = useRef(false);
  const cancelRows = useCallback(() => {
    if (frame.current) {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    }
    if (streamTimer.current) {
      clearTimeout(streamTimer.current);
      streamTimer.current = 0;
    }
  }, []);
  const updateRows = useCallback(update => {
    cancelRows();
    const pending = queue.current;
    if (pending.events.length) {
      const last = pending.events.at(-1);
      const delta = last.kind === 'delta' ? last.delta : undefined;
      const time = delta && !publicationPaused.current ? performance.now() : undefined;
      queue.current = { events: [], characters: 0 };
      bufferedRows.current = applyTimeline(bufferedRows.current, pending.events);
      if (time !== undefined && (delta.kind === 'reasoning' ||
        (delta.kind === 'message' && isLongReplyDelta(bufferedRows.current, delta)))) {
        const { kind, turnId, id, section } = delta;
        streamPublication.current = { kind, turnId, id, section, time };
      } else {
        streamPublication.current = null;
      }
    }
    if (update) bufferedRows.current = update(bufferedRows.current);
    if (!publicationPaused.current) publishRows(bufferedRows.current);
  }, [cancelRows]);
  const flushFrame = useCallback(() => {
    frame.current = 0;
    updateRows();
  }, [updateRows]);

  const covered = suspendTimeline && requests.length === 0;
  useLayoutEffect(() => {
    function syncPublication(windowHidden) {
      const paused = covered || windowHidden;
      if (paused === publicationPaused.current) return;
      publicationPaused.current = paused;
      streamPublication.current = null;
      // Commit the previous batch. Revealing the conversation also publishes it.
      updateRows();
    }
    return observeWindowHidden(syncPublication);
  }, [covered, updateRows]);

  function clearTimeline() {
    layer.current++;
    active.current = null;
    currentRun.current = null;
    clearStop();
    busy.current = false;
    pendingPage.current = null;
    pendingSend.current = null;
    if (!agent.current?.accountQuota?.read) {
      usageRefresh.current = null;
      setUsageRefreshing(false);
    }
    rosterRefresh.current = null;
    jumpToLatest.current = true;
    cancelRows();
    streamPublication.current = null;
    queue.current = { events: [], characters: 0 };
    // A covered view may defer streaming updates, but it must release the previous session.
    const empty = [];
    bufferedRows.current = empty;
    publishRows(empty);
    setCursor(null);
    setHistoryCursors([]);
    setSession(null);
    setRequests([]);
    setGoal(null);
    setUsage(previous => ({ account: previous.account }));
    setTeams([]);
    setMembers([]);
    setRun(null);
    if (agent.current?.sessionModels) setModels([]);
    setOptions({});
    setLoading(false);
    return layer.current;
  }

  function changeRun(next) {
    callbacks.current.run++;
    currentRun.current = next?.status === 'running' ? next : null;
    if (stopRequest.current?.turnId !== currentRun.current?.id) clearStop();
    setRun(currentRun.current);
  }

  function clearStop() {
    if (!stopRequest.current) return;
    stopRequest.current = null;
    setStopping(false);
  }

  function changeRoster(kind, id, entry) {
    const updates = rosterRefresh.current?.[kind];
    if (updates) recordRosterUpdate(updates, id, entry);
    const update = kind === 'members' ? setMembers : setTeams;
    update(previous => updateRoster(previous, id, entry));
  }

  function updateUsage(value) {
    const received = usageRefresh.current?.received;
    if (received) for (const field of Object.keys(value)) received.add(field);
    setUsage(previous => ({ ...previous, ...value }));
  }

  function receive(event) {
    if (event.kind === 'connection') {
      setRoute(event.route);
      return;
    }
    if (event.kind === 'disconnected') {
      if (queue.current.events.length) updateRows();
      changeRun(null);
      if (pendingPage.current) {
        pendingPage.current = null;
        setLoading(false);
      }
      setCursor(null);
      rosterRefresh.current = null;
      usageRefresh.current = null;
      setUsageRefreshing(false);
      busy.current = false;
      setRequests([]);
      setConnection('offline');
      if (event.error) report(new Error(event.error));
      return;
    }
    if (event.kind === 'quota') {
      const pending = usageRefresh.current;
      if (pending) pending.quota = mergeAccountQuota(pending.quota, event.quota);
      setUsage(previous => ({
        ...previous,
        account: mergeAccountQuota(previous.account, event.quota),
      }));
      return;
    }
    if (event.kind === 'connectionInteraction' || event.kind === 'connectionInteractionResolved') {
      const id = event.request?.id ?? event.id;
      setRequests(previous => {
        const remaining = previous.filter(request => request.id !== id);
        return event.kind === 'connectionInteraction' ? [...remaining, event.request] : remaining;
      });
      return;
    }
    if (sessionKey(event.session) !== active.current?.key) return;
    switch (event.kind) {
      case 'item':
      case 'delta': {
        const pending = queue.current;
        pending.events.push(event);
        if (event.kind === 'delta' && typeof event.delta.text === 'string') pending.characters += event.delta.text.length;
        if (!publicationPaused.current) {
          if (frame.current) break;
          const last = streamPublication.current;
          const delta = event.kind === 'delta' ? event.delta : null;
          const continuing = last && delta?.kind === last.kind && delta.turnId === last.turnId &&
            delta.id === last.id && delta.section === last.section;
          const remaining = continuing ? last.time + streamRefreshMs - performance.now() : 0;
          // A new step or another timeline event flushes the queued fragments on the next frame.
          if (remaining > 0 && pending.events.length < TIMELINE_EVENT_LIMIT && pending.characters < TIMELINE_TEXT_LIMIT) {
            if (!streamTimer.current) streamTimer.current = setTimeout(() => {
              streamTimer.current = 0;
              frame.current = requestAnimationFrame(flushFrame);
            }, remaining);
          } else {
            cancelRows();
            frame.current = requestAnimationFrame(flushFrame);
          }
          break;
        }
        // Full items can carry large diffs or output. Drain them in arrival order,
        // and cap the delta backlog without waking a covered or minimized window per frame.
        if (event.kind === 'item' || pending.events.length >= TIMELINE_EVENT_LIMIT ||
          pending.characters >= TIMELINE_TEXT_LIMIT) updateRows();
        break;
      }
      case 'run':
        if (event.run.status !== 'running') {
          if (event.run.status === 'completed') queue.current.events.push(event);
          if (queue.current.events.length) updateRows();
        }
        changeRun(event.run);
        if (event.run.error) report(new Error(event.run.error));
        break;
      case 'interaction':
        if (queue.current.events.length) updateRows();
        setRequests(previous => [...previous.filter(request => request.id !== event.request.id), event.request]);
        break;
      case 'interactionResolved':
        setRequests(previous => previous.filter(request => request.id !== event.id));
        break;
      case 'goal':
        callbacks.current.goal++;
        setGoal(event.goal);
        break;
      case 'usage':
        updateUsage(event.usage);
        break;
      case 'models':
        setModels(event.models);
        break;
      case 'session':
        setSession(previous => previous ? { ...previous, ...event.info } : previous);
        setSessions(previous => previous.map(entry => sessionKey(entry.ref) === sessionKey(event.session)
          ? { ...entry, ...event.info } : entry));
        break;
      case 'team':
        changeRoster('teams', event.team.id, event.team);
        break;
      case 'member':
        changeRoster('members', event.member.id, event.member);
        break;
      case 'queuedInput':
        updateRows(previous => previous.map(row => row.clientId === event.clientId ? { ...row, queued: event.state } : row));
        break;
    }
  }

  function readPage(history, runVersion, cursors) {
    updateRows(previous => mergeHistory(previous, historyRows(history.items)));
    setCursor(history.cursor);
    setHistoryCursors(cursors);
    const restored = history.items.findLast(item => item.run.status === 'running');
    if (restored && runVersion === callbacks.current.run) changeRun(restored.run);
  }

  function putSession(entry, front = false) {
    const key = sessionKey(entry.ref);
    setSessions(previous => {
      const exists = previous.some(item => sessionKey(item.ref) === key);
      if (exists) return previous.map(item => sessionKey(item.ref) === key ? { ...item, ...entry } : item);
      return front ? [entry, ...previous] : previous;
    });
  }

  async function loadSession(client, entry, { opened, view, restoring } = {}) {
    const previous = active.current?.ref;
    const scope = clearTimeline();
    clearError();
    setLoading(true);
    let selected = entry;
    active.current = { ref: entry.ref, key: sessionKey(entry.ref) };
    setSession(entry);
    const runVersion = callbacks.current.run;
    const includeRestored = Boolean(restoring && client.sessions.resumeWithoutCatalog);
    try {
      if (previous && sessionKey(previous) !== active.current.key) {
        client.sessions.release?.(previous).catch(() => {});
      }
      const state = opened ?? await client.sessions.resume(entry.ref, PAGE_SIZE);
      if (scope !== layer.current) return;
      selected = { ...entry, ...Object.fromEntries(Object.entries(state.session).filter(([, value]) => value != null)) };
      active.current = { ref: selected.ref, key: sessionKey(selected.ref) };
      setSession(current => ({ ...current, ...selected }));
      if (!includeRestored && (!restoring || Boolean(selected.archived) === requestedArchiveView.current)) {
        putSession(selected, Boolean(opened) && !archived);
      }
      setOptions(state.options ?? {});
      if (state.models) setModels(state.models);

      const goalVersion = callbacks.current.goal;
      client.goal?.read(selected.ref).then(value => {
        if (scope === layer.current && goalVersion === callbacks.current.goal) setGoal(value);
      }).catch(() => {});

      let page = state.history ?? await client.sessions.history(selected.ref, { limit: PAGE_SIZE });
      const pages = [page.items];
      const seen = new Set();
      const target = view?.anchor?.turnId;
      const saved = view?.historyCursors ?? [];
      let prefetched;
      let prefetchedThrough = 0;
      // Restore the part of history already read, with one extra page for new turns.
      while (scope === layer.current && target && seen.size <= saved.length && page.cursor
        && !seen.has(page.cursor) && !page.items.some(turn => turn.id === target)) {
        const cursor = page.cursor;
        // A fresh response must confirm each cursor before its prefetched page can be used.
        if (cursor !== saved[seen.size]) prefetched = undefined;
        else if (seen.size >= prefetchedThrough && seen.size + 1 < saved.length) {
          const cursors = saved.slice(seen.size, seen.size + RESTORE_LOOKAHEAD);
          prefetched = client.sessions.prefetchHistory?.(selected.ref, { limit: PAGE_SIZE, cursors });
          prefetchedThrough = seen.size + cursors.length;
        }
        try {
          const prefetch = prefetched && await prefetched(cursor);
          if (scope !== layer.current) return;
          page = prefetch ?? await client.sessions.history(selected.ref, { limit: PAGE_SIZE, cursor });
          pages.push(page.items);
          seen.add(cursor);
        } catch (error) {
          if (scope === layer.current) report(error);
          break;
        }
      }
      if (scope === layer.current) {
        // A restored session may be absent from the catalog. Add it only after its history opens.
        if (includeRestored && Boolean(selected.archived) === requestedArchiveView.current) putSession(selected, true);
        readPage({ items: pages.reverse().flat(), cursor: page.cursor }, runVersion, [...seen]);
        rememberWorkspace(config, selected.ref.id);
      }
    } catch (error) {
      if (scope !== layer.current) return;
      if (restoring) {
        client.sessions.release?.(selected.ref).catch(() => {});
        clearTimeline();
        if (restoring()) {
          rememberWorkspace(config, null);
          report(new Error(`无法恢复上次会话。 ${error.message}`));
        }
      } else report(error);
    } finally {
      if (scope === layer.current) setLoading(false);
    }
  }

  async function list(client, showArchived, next, startup) {
    requestedArchiveView.current = showArchived;
    const pinnedVersion = next ? undefined : ++callbacks.current.pinned;
    const version = ++callbacks.current.catalog;
    const current = () => version === callbacks.current.catalog && client === agent.current;
    if (!next) setCatalogLoading(true);
    let page;
    try {
      page = await client.sessions.list({ cursor: next ?? undefined, archived: showArchived });
    } catch (error) {
      if (current()) throw error;
      return [];
    } finally {
      if (current()) setCatalogLoading(false);
    }
    if (!current()) return [];
    if (startup?.savedKey) {
      const entry = page.items.find(item => sessionKey(item.ref) === startup.savedKey);
      if (entry) setSession(selected => sessionKey(selected?.ref) === startup.savedKey ? { ...entry, ...selected } : selected);
    }
    setSessions(previous => {
      if (next) return mergeSessions(previous, page.items);
      return startup && previous.length ? mergeStartupSessions(page.items, previous, startup.savedKey) : page.items;
    });
    setSessionCursor(page.cursor);
    setArchived(showArchived);
    if (!next && !showArchived && client.sessions.listPinned) {
      client.sessions.listPinned().then(pinned => {
        if (pinned.length && pinnedVersion === callbacks.current.pinned && client === agent.current) {
          setSessions(previous => mergeSessions(previous, pinned));
        }
      }).catch(() => {});
    }
    return page.items;
  }

  function prepareConnection() {
    agent.current = null;
    clearTimeline();
    clearError();
    setApi(null);
    setConnection('connecting');
    setRoute('');
    setSessions([]);
    setSessionCursor(null);
    setCatalogLoading(false);
    setArchived(false);
    setModels([]);
    setUsage({});
  }

  useEffect(() => {
    if (!config) return;
    const controller = new AbortController();
    let disconnected = false;
    let client;
    let quotaIdle;
    const location = config.ssh ? { kind: 'ssh', host: config.ssh } : { kind: 'local' };
    const isCurrent = () => !controller.signal.aborted && !disconnected && agent.current === client;
    async function start() {
      const loaded = await createAgent(config.backend, {
        generation: ++generation.current, cwd: config.cwd, location,
        onEvent: event => {
          if (!isCurrent()) return;
          if (event.kind === 'disconnected') disconnected = true;
          receive(event);
        },
      }, controller.signal);
      if (controller.signal.aborted) {
        loaded?.close();
        return;
      }
      client = loaded;
      agent.current = client;
      setApi(client);
      await client.open();
      if (!isCurrent()) return;
      const previousId = savedSession(config);
      rememberWorkspace(config);
      client.models?.().then(value => {
        if (isCurrent()) setModels(value);
      }).catch(() => {});
      const readCatalog = startup => list(client, false, undefined, startup).catch(error => {
        if (isCurrent()) report(error);
        return [];
      });
      const saved = previousId && { ref: { backend: config.backend, location, id: previousId } };
      if (!config.demo && client.sessions.resumeWithoutCatalog) {
        const opening = saved ? loadSession(client, saved, { restoring: isCurrent }) : undefined;
        setConnection('ready');
        await Promise.all([opening, readCatalog({ savedKey: sessionKey(saved?.ref) })]);
        return;
      }
      const items = await readCatalog();
      if (!isCurrent()) return;
      const selected = config.demo ? items[0] : saved && (items.find(item => item.ref.id === previousId) ?? saved);
      if (selected && !active.current && !busy.current) {
        const opening = loadSession(client, selected, { restoring: config.demo ? undefined : isCurrent });
        setConnection('ready');
        await opening;
      } else setConnection('ready');
    }
    start().then(() => {
      if (isCurrent() && client.accountQuota?.read) {
        quotaIdle = requestIdleCallback(() => {
          if (isCurrent()) refreshUsage('account').catch(() => {});
        }, { timeout: 1500 });
      }
    }).catch(error => {
      if (controller.signal.aborted || disconnected || (client && !isCurrent())) return;
      setConnection('offline');
      report(error);
      client?.close();
    });
    return () => {
      controller.abort();
      if (quotaIdle !== undefined) cancelIdleCallback(quotaIdle);
      if (agent.current === client) {
        agent.current = null;
        rosterRefresh.current = null;
      }
      client?.close();
      cancelRows();
    };
  }, [config, report, clearError, cancelRows]);

  const loadOlder = useCallback(async () => {
    const client = agent.current;
    const ref = active.current?.ref;
    if (!cursor || !client || !ref || pendingPage.current) return;
    const request = client.sessions.history(ref, { limit: PAGE_SIZE, cursor });
    pendingPage.current = request;
    setLoading(true);
    try {
      const history = await request;
      if (pendingPage.current !== request) return;
      updateRows(previous => mergeHistory(previous, historyRows(history.items)));
      setCursor(history.cursor);
      setHistoryCursors(previous => [...previous, cursor]);
    } catch (error) {
      if (pendingPage.current === request) report(error);
    } finally {
      if (pendingPage.current === request) {
        pendingPage.current = null;
        setLoading(false);
      }
    }
  }, [cursor, report, updateRows]);

  function guard() {
    return connection === 'ready' && agent.current && !loading && !busy.current && !currentRun.current;
  }

  function open(entry, view) {
    if (!guard() || sessionKey(entry.ref) === active.current?.key) return;
    if (entry.ref.backend !== config.backend || (entry.ref.location.host ?? '') !== config.ssh) {
      report(new Error('请先连接此会话所在的 Agent 和主机。'));
      return;
    }
    return loadSession(agent.current, entry, { view });
  }

  function reset() {
    if (busy.current || currentRun.current || loading) return false;
    clearSession();
    return true;
  }

  function clearSession() {
    const previous = active.current?.ref;
    clearTimeline();
    if (previous) agent.current?.sessions.release?.(previous).catch(() => {});
    if (connection === 'ready') {
      rememberWorkspace(config, null);
      clearError();
    }
  }

  async function forkSession() {
    const client = agent.current;
    const ref = active.current?.ref;
    if (!ref || !session) throw new Error('请先打开一个会话。');
    if (!client?.sessions.fork) throw new Error('当前 Agent 不支持复制会话。');
    if (!guard()) throw new Error('请等当前任务或连接完成。');
    const scope = layer.current;
    busy.current = true;
    try {
      const opened = await client.sessions.fork(ref);
      if (scope !== layer.current) return false;
      const loadingCopy = loadSession(client, { ...session, ref: opened.session.ref, archived: false }, { opened });
      const copyScope = layer.current;
      setCatalogRevision(value => value + 1);
      await loadingCopy;
      return copyScope === layer.current;
    } finally {
      if (scope === layer.current) busy.current = false;
    }
  }

  async function removeSession(permanently = false) {
    const client = agent.current;
    const ref = active.current?.ref;
    if (!ref) throw new Error('请先打开一个会话。');
    if (!guard()) throw new Error('请等当前任务或连接完成。');
    const scope = layer.current;
    const archived = !session?.archived;
    busy.current = true;
    try {
      if (permanently) await client.sessions.delete(ref);
      else await client.sessions.archive(ref, archived);
      if (scope !== layer.current || client !== agent.current) return false;
      clearSession();
      const key = sessionKey(ref);
      setSessions(previous => previous.filter(entry => sessionKey(entry.ref) !== key ||
        (!permanently && Boolean(entry.archived) === archived)));
      setCatalogRevision(value => value + 1);
      list(client, requestedArchiveView.current).catch(error => {
        if (client === agent.current) report(error);
      });
      return true;
    } finally {
      if (scope === layer.current) busy.current = false;
    }
  }

  async function pinSession() {
    const client = agent.current;
    const ref = active.current?.ref;
    if (!ref || session?.archived) throw new Error('请先打开一个未归档的会话。');
    if (!guard()) throw new Error('请等当前任务或连接完成。');
    const scope = layer.current;
    const pinned = !session.pinned;
    busy.current = true;
    try {
      await client.sessions.pin(ref, pinned);
      if (scope !== layer.current || client !== agent.current) return;
      callbacks.current.pinned++;
      setSession(previous => ({ ...previous, pinned }));
      putSession({ ...session, ref, pinned }, pinned && !requestedArchiveView.current);
      setCatalogRevision(value => value + 1);
      return pinned;
    } finally {
      if (scope === layer.current) busy.current = false;
    }
  }

  async function ensureSession(client, title, scope) {
    if (active.current) return active.current.ref;
    const started = await client.sessions.start({ cwd: config.ssh ? undefined : config.cwd });
    if (scope !== layer.current) return null;
    const entry = { ...started.session, preview: started.session.preview || title };
    active.current = { ref: entry.ref, key: sessionKey(entry.ref) };
    adoptDraft(config, entry.ref);
    setSession(entry);
    if (started.models) {
      setModels(started.models);
      if (started.options) setOptions(previous => ({ ...started.options, ...previous }));
    }
    if (!archived) putSession(entry, true);
    return entry.ref;
  }

  async function send(text, selectedOptions, delivery = 'steer', { onDispatch, files = [], followLatest = true } = {}) {
    const client = agent.current;
    const steering = currentRun.current;
    const steer = client?.turns.steer;
    if (!client || connection !== 'ready' || loading || busy.current || (files.length && !client.localFileReferences) ||
      (!client.localImageInputs && files.some(file => file.kind === 'image')) ||
      (steering && !(delivery === 'followUp' ? client.turns.followUp : steer))) return false;
    const scope = layer.current;
    clearError();
    busy.current = true;
    const clientId = crypto.randomUUID();
    pendingSend.current = clientId;
    setRun(steering ?? { status: 'running' });
    if (!steering || followLatest) jumpToLatest.current = true;
    let added = false;
    try {
      const ref = await ensureSession(client, (text || files[0]?.name || '').slice(0, 48), scope);
      if (!ref) return false;
      const input = text ? [{ kind: 'text', text }] : [];
      for (const file of files) input.push(file.kind === 'image'
        ? { kind: 'image', path: file.path }
        : { kind: 'file', path: file.path, name: file.name });
      updateRows(previous => [...previous, { kind: 'user', text, clientId, key: clientId,
        ...(files.length && { attachments: attachmentArtifacts(files) }),
        turnId: steering?.id, optimistic: true, queued: steering && delivery === 'followUp' ? 'queued' : undefined }]);
      added = true;
      onDispatch?.();
      if (steering && delivery === 'followUp') {
        await client.turns.followUp(ref, input, clientId);
      } else if (steering) {
        await steer.call(client.turns, ref, steering.id, input, clientId);
      } else {
        const runVersion = callbacks.current.run;
        const result = await client.turns.start(ref, input, selectedOptions, clientId);
        if (scope === layer.current) {
          rememberWorkspace(config, ref.id);
          if (runVersion === callbacks.current.run) changeRun(result);
        }
      }
      return true;
    } catch (error) {
      if (scope !== layer.current) return false;
      if (added) updateRows(previous => previous.filter(row => row.key !== clientId || !row.optimistic));
      setRun(currentRun.current);
      report(error);
      return false;
    } finally {
      if (pendingSend.current === clientId) {
        pendingSend.current = null;
        busy.current = false;
      }
    }
  }

  async function withSession(action, { create = false, idle = false, title = '', allowEmpty = false } = {}) {
    const client = agent.current;
    if (!client || connection !== 'ready' || loading || (idle && (currentRun.current || busy.current))) {
      throw new Error('请等当前任务或连接完成。');
    }
    const scope = layer.current;
    if (!active.current && !create && !allowEmpty) throw new Error('请先打开一个会话。');
    if (!active.current && busy.current) throw new Error('请等当前会话启动完成。');
    const starting = !active.current && create;
    if (starting) busy.current = true;
    try {
      const ref = create ? await ensureSession(client, title, scope) : active.current?.ref ?? null;
      if ((!ref && !allowEmpty) || scope !== layer.current) return;
      const result = await action(client, ref);
      if (scope === layer.current) {
        if (create) rememberWorkspace(config, ref.id);
        return result;
      }
    } finally {
      if (starting && scope === layer.current) busy.current = false;
    }
  }

  async function stop() {
    const turnId = currentRun.current?.id;
    if (!turnId || stopRequest.current?.turnId === turnId) return;
    const request = { turnId };
    stopRequest.current = request;
    clearError();
    setStopping(true);
    try {
      await withSession((client, ref) => client.turns.stop(ref, turnId));
    } catch (error) {
      if (stopRequest.current !== request) return;
      clearStop();
      throw error;
    }
  }

  async function goalAction(action) {
    const version = ++callbacks.current.goal;
    const capability = agent.current?.goal;
    if (!capability || (action && capability.actions && !capability.actions.includes(action.kind))) {
      throw new Error('当前 Agent 不支持这个目标操作。');
    }
    const value = await withSession((client, ref) => action ? client.goal.update(ref, action, options) : client.goal.read(ref),
      { create: action?.kind === 'set', title: action?.objective?.slice(0, 48) });
    if (version === callbacks.current.goal && value !== undefined) setGoal(value);
    return value;
  }

  async function refreshUsage(scope) {
    const client = agent.current;
    const readSession = scope !== 'account' && client?.usage;
    const readAccount = client?.accountQuota?.read;
    if ((!readSession && !readAccount) || usageRefresh.current) return;
    const target = active.current;
    const request = { received: new Set(), quota: undefined };
    usageRefresh.current = request;
    const current = () => client === agent.current && usageRefresh.current === request;
    setUsageRefreshing(true);
    try {
      const [sessionUsage, account] = await Promise.all([
        readSession ? client.usage(target?.ref) : undefined,
        readAccount ? client.accountQuota.read() : undefined,
      ]);
      if (!current()) return;
      const sameSession = target?.key === active.current?.key;
      const value = { ...sessionUsage, ...(account && { account }) };
      // Notifications supersede the requested snapshot only for the fields they update.
      const fields = Object.entries(value).filter(([field]) => (sameSession || field === 'account') && !request.received.has(field));
      if (fields.length) {
        const snapshot = Object.fromEntries(fields);
        // An account read can resolve a plan change after an earlier rate-limit notification.
        if (snapshot.account && request.quota &&
          (!snapshot.account.plan || !request.quota.plan || snapshot.account.plan === request.quota.plan)) {
          snapshot.account = mergeAccountQuota(snapshot.account, request.quota);
        }
        setUsage(previous => ({ ...previous, ...snapshot }));
      }
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (usageRefresh.current === request) {
        usageRefresh.current = null;
        setUsageRefreshing(false);
      }
    }
  }

  async function refreshDelegation() {
    if (!active.current || (!agent.current?.delegation?.members && !agent.current?.delegation?.teams)) return;
    await withSession(async (client, ref) => {
      const refresh = { members: new Map(), teams: new Map() };
      rosterRefresh.current = refresh;
      try {
        const [newMembers, newTeams] = await Promise.all([
          client.delegation.members?.(ref), client.delegation.teams?.(ref),
        ]);
        if (rosterRefresh.current !== refresh) return;
        // Replay only changes that arrived after this request began.
        if (newMembers) setMembers(previous => reconcileRoster(previous, newMembers, refresh.members));
        if (newTeams) setTeams(previous => {
          const next = reconcileRoster(previous, newTeams, refresh.teams);
          return client.delegation.teamRefreshMs && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
        });
      } catch (error) {
        if (rosterRefresh.current === refresh) throw error;
      } finally {
        if (rosterRefresh.current === refresh) rosterRefresh.current = null;
      }
    });
  }

  async function delegate(action) {
    const member = await withSession((client, ref) => client.delegation.act(ref, action));
    if (member) changeRoster('members', member.id, member);
  }

  async function manageTeam(action) {
    const scope = layer.current;
    const team = await withSession((client, ref) => client.delegation.manageTeam(ref, action));
    if (scope !== layer.current) return;
    if (team) changeRoster('teams', team.id, team);
    else if (action.kind === 'close') changeRoster('teams', action.teamId, null);
  }

  async function special(action) {
    await withSession(async (client, ref) => {
      const scope = layer.current;
      const version = callbacks.current.run;
      busy.current = true;
      jumpToLatest.current = true;
      setRun({ status: 'running' });
      try {
        const started = await action(client, ref);
        if (started && scope === layer.current && version === callbacks.current.run) changeRun(started);
      } catch (error) {
        if (scope === layer.current) setRun(currentRun.current);
        throw error;
      } finally {
        if (scope === layer.current) busy.current = false;
      }
    }, { idle: true });
  }

  return {
    api, connection, route, sessions, sessionCursor, catalogLoading, catalogRevision, archived, session, rows, cursor, historyCursors, loading, run, stopping, requests,
    goal, usage, usageRefreshing, teams, members, models, options, setOptions, loadOlder, open, reset, send, goalAction, refreshUsage, special,
    prepareConnection, timelineScope: () => layer.current,
    refreshDelegation, delegate, manageTeam,
    list: (showArchived = archived, more = false) => list(agent.current, showArchived, more ? sessionCursor : null),
    stop,
    respond: (id, reply) => {
      const request = requests.find(entry => entry.id === id);
      if (!api || api !== agent.current || !request ||
        (request.scope !== 'connection' && sessionKey(session?.ref) !== active.current?.key)) {
        throw new Error('此请求已经结束。');
      }
      return api.interactions.respond(id, reply);
    },
    withSession,
    fork: forkSession,
    rename: title => withSession(async (client, ref) => {
      await client.sessions.rename(ref, title);
      if (client !== agent.current) return;
      setCatalogRevision(value => value + 1);
      if (sessionKey(ref) === active.current?.key) setSession(previous => ({ ...previous, title }));
      putSession({ ref, title });
    }),
    archive: () => removeSession(),
    delete: () => removeSession(true),
    pin: pinSession,
  };
}
