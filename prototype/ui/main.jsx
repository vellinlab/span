import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Archive, ArrowUp, ChevronDown, Folder, FolderOpen, List,
  Maximize2, Minimize2, Network, PanelLeftClose, PanelLeftOpen, PanelRight, PanelsTopLeft,
  Paperclip, Pencil, Pin, Plus, Search, Square, SquarePen, SquareTerminal, X,
} from 'lucide-react';
import { agentBackends, sessionKey, sessionTitle } from './agent.js';
import { agentCommands, commandSuggestions, commonAgentCommands, AgentMenu, AgentPanel, ComposerContext, ComposerPermission,
  ComposerRuntime, GoalStrip, nextSpeedTier, SidebarQuota } from './agent-controls.jsx';
import { contextWindow } from './usage.js';
import { canvasDirty, CanvasEditor, CanvasTabs, useCanvas } from './canvas.jsx';
import { memberName } from './agent-members.jsx';
import { AttachmentReference, FileReferenceName, WorkspaceFileIcon } from './file-reference-name.jsx';
import { imageFileName, maxFileReferences } from './file-references.js';
import { FittedJpeg } from './fitted-jpeg.jsx';
import { Interactions } from './interactions.jsx';
import { FileMarkdown, prepareMarkdown } from './markdown.jsx';
import { PreviewGrip, splitLimits, splitWorkspaceWidth } from './preview-split.jsx';
import { ReasoningStrip } from './reasoning.jsx';
import { startupWorkspace } from './recent-workspaces.js';
import { SessionActions } from './session-actions.jsx';
import { SessionCatalog } from './session-catalog.jsx';
import { useCatalogSearch } from './use-catalog-search.js';
import { Sidebar } from './sidebar.jsx';
import { copyWrappedCode, previewPosition, restorePreviewPosition, TextFile, TextWrapButton } from './text-file.jsx';
import { DeferredTranscript, LatestMessageButton, prepareTranscript, transcriptIsAtEnd } from './transcript-navigation.jsx';
import { turnReasoning, turnReasoningRows } from './timeline.js';
import { useAgent } from './use-agent.js';
import { draftKey, useDrafts } from './use-drafts.js';
import { WorkspaceFiles } from './workspace-files.jsx';
import { directoryName, windowsPath } from './workspace-path.js';
import './workbench.css';

const TerminalPanel = lazy(() => import('./terminal.jsx').then(module => ({ default: module.TerminalPanel })));
const PdfPreview = lazy(() => import('./pdf-preview.jsx'));
const WordPreview = lazy(() => import('./word-preview.jsx'));
const ExcelPreview = lazy(() => import('./excel-preview.jsx'));
const filePreviewFeedbackDelay = 180;
const recentWrappedPreviewLimit = 24;
const compactSidebarQuery = '(max-width: 336px)';
const documentKinds = new Set(['pdf', 'docx', 'xlsx']);
const initialDocumentView = {};
const imageScales = [25, 50, 75, 100, 125, 150, 200];
const connectionLabels = { ready: '已连接', connecting: '正在连接', offline: '连接断开' };
const routeLabels = { shared: '共享后台', stdio: '独立进程', fixture: '演示数据', remote: '远程服务' };
const extensionCommands = { '/mcp': 'mcp', '/skills': 'skill', '/plugins': 'plugin', '/apps': 'connector', '/tools': 'tool' };
const extensionTitles = { mcp: 'MCP 服务器', skill: '技能', plugin: '插件', connector: '连接器', tool: '工具' };
function workspaceRelativePath(cwd, filename) {
  const windows = windowsPath.test(cwd);
  const slashes = value => windows ? value.replaceAll('\\', '/') : value;
  const path = slashes(filename);
  if (!/^(?:\/|[a-z]:\/)/i.test(path)) return path;
  const root = slashes(cwd).replace(/\/$/, '') + '/';
  const compare = value => windows ? value.toLowerCase() : value;
  return compare(path).startsWith(compare(root)) ? path.slice(root.length) : null;
}

const ComposerInput = memo(function ComposerInput({ input, value, placeholder, suggest, change, keyDown, paste, commandsId, activeCommandId }) {
  const preview = useRef(null);
  const draft = value.trim();
  const firstLine = draft.match(/^[^\r\n]{1,160}/u)?.[0];
  return <div className="composer-input">
    <textarea ref={input} rows={1} placeholder={placeholder} aria-label="消息" value={value}
      aria-autocomplete="list" aria-controls={commandsId} aria-activedescendant={activeCommandId}
      onPointerDown={event => {
        const field = event.currentTarget;
        if (event.button !== 0 || field === field.ownerDocument.activeElement || !preview.current?.getClientRects().length) return;
        // A click on the preview resumes editing at the original selection.
        event.preventDefault();
        field.focus({ preventScroll: true });
      }}
      onFocus={() => suggest(true)} onBlur={() => suggest(false)} onChange={change} onKeyDown={keyDown} onPaste={paste} />
    {firstLine && <span ref={preview} className="composer-draft-preview" aria-hidden="true" dir="auto">
      {firstLine.trimEnd()}{firstLine.length < draft.length ? '…' : ''}
    </span>}
  </div>;
});

const PreviewImage = memo(function PreviewImage({ blob, name, scale, onLoad, onError }) {
  const [original, setOriginal] = useState(null);
  const attach = useCallback(image => {
    if (!image) return;
    const url = URL.createObjectURL(blob);
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  if (!scale && blob.type === 'image/jpeg' && original !== blob && typeof ImageDecoder === 'function') {
    return <FittedJpeg blob={blob} name={name} onLoad={onLoad} onFallback={setOriginal} />;
  }
  return <img ref={attach} alt={name} style={scale ? { zoom: scale / 100 } : undefined} data-preview-image=""
    onLoad={event => { const image = event.currentTarget; onLoad(image, image.naturalWidth, image.naturalHeight); }}
    onError={onError} />;
});

function imageViewportCenter(reader) {
  const image = reader?.querySelector('[data-preview-image]');
  if (!image || (image.tagName === 'IMG' && !image.naturalWidth)) return;
  const { left, top } = reader.getBoundingClientRect();
  const bounds = image.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  return {
    x: left + reader.clientLeft + reader.clientWidth / 2 - bounds.left,
    y: top + reader.clientTop + reader.clientHeight / 2 - bounds.top,
    width: bounds.width, height: bounds.height,
  };
}

function App() {
  const [config, setConfig] = useState(null);
  const [workspaceIdentity, setWorkspaceIdentity] = useState(null);
  const [backend, setBackend] = useState('codex');
  const [target, setTarget] = useState('');
  const [connectionCwd, setConnectionCwd] = useState('');
  const [tab, setTab] = useState('sessions');
  const [error, setError] = useState('');
  const [composerFeedback, setComposerFeedback] = useState(null);
  const [dockedSidebarOpen, setDockedSidebarOpen] = useState(true);
  const [compactSidebar, setCompactSidebar] = useState(() => matchMedia(compactSidebarQuery).matches);
  const [compactSidebarOpen, setCompactSidebarOpen] = useState(false);
  const sidebarToggle = useRef(null);
  const sidebarOpen = compactSidebar ? compactSidebarOpen : dockedSidebarOpen;
  const setSidebarOpen = compactSidebar ? setCompactSidebarOpen : setDockedSidebarOpen;
  const sidebarOverlayOpen = compactSidebar && compactSidebarOpen;
  useLayoutEffect(() => {
    const media = matchMedia(compactSidebarQuery);
    const sync = () => {
      const focusedInSidebar = Boolean(document.activeElement?.closest('#workbench-sidebar'));
      if (!media.matches && !dockedSidebarOpen && focusedInSidebar) {
        sidebarToggle.current?.focus({ preventScroll: true });
      }
      setCompactSidebarOpen(media.matches && focusedInSidebar);
      setCompactSidebar(media.matches);
    };
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [dockedSidebarOpen]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showLatest, setShowLatest] = useState(false);
  const { drafts, edit, move, clearSent } = useDrafts();
  const [dispatchedDraft, setDispatchedDraft] = useState();
  const [pasting, setPasting] = useState(null);
  const [suggesting, setSuggesting] = useState(false);
  const [commandIndex, setCommandIndex] = useState(0);
  const commandListId = useId();
  const [panel, setPanel] = useState(null);
  const [terminal, setTerminal] = useState('closed');
  const [directory, setDirectory] = useState('');
  const [entries, setEntries] = useState([]);
  const [preview, setPreview] = useState(null);
  const [openingFile, setOpeningFile] = useState(null);
  const [directoryRevision, setDirectoryRevision] = useState(0);
  const refreshDirectory = useCallback(() => setDirectoryRevision(value => value + 1), []);
  const canvas = useCanvas(refreshDirectory);
  const activeCanvas = canvas.tabs.find(tab => tab.id === preview?.canvasId);
  const closingCanvas = Boolean(activeCanvas && canvas.closePrompt === activeCanvas.id);
  const previewTabId = activeCanvas?.id ?? preview?.pinnedId;
  const tabPosition = canvas.position;
  const workspaceCanvases = useMemo(() => canvas.tabs.filter(tab => tab.workspace === config?.cwd), [canvas.tabs, config?.cwd]);
  const workspaceArea = useRef(null);
  const [compactWorkspace, setCompactWorkspace] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const previewOverlay = compactWorkspace || previewExpanded;
  useLayoutEffect(() => {
    const element = workspaceArea.current;
    let overlay = element.clientWidth < splitWorkspaceWidth;
    setCompactWorkspace(overlay);
    const observer = new ResizeObserver(([entry]) => {
      const next = entry.contentRect.width < splitWorkspaceWidth;
      if (next === overlay) return;
      overlay = next;
      setCompactWorkspace(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const jumpToLatest = useRef(true);
  const input = useRef(null);
  const choosingFiles = useRef(false);
  const search = useRef(null);
  const catalog = useRef(null);
  const searchTrigger = useRef(null);
  const restoreSearchFocus = useRef(false);
  const archiveTrigger = useRef(null);
  const backendControl = useRef(null);
  const scroll = useRef(null);
  const rememberBeforePreviewResize = useRef(null);
  const catalogScroll = useRef({ scope: '', top: 0 });
  const searchScroll = useRef({ scope: '', top: 0 });
  const fileScroll = useRef({ scope: '', top: 0 });
  const readingViews = useRef(new Map());
  const previewScope = useRef(0);
  const pendingPreview = useRef();
  const previewRegion = useRef(null);
  const previewReader = useRef(null);
  const recentWrappedPreviews = useRef(new Set());
  const imageZoomAnchor = useRef(null);
  const previewTrigger = useRef(null);
  const previewFocus = useRef(null);
  const workspaceFiles = useRef(null);
  const conversationFocus = useRef(null);
  const directoryLabel = useRef(null);
  const directoryFocus = useRef(false);
  const directoryTrail = useRef([]);
  const returnFolder = useRef(null);
  const interactionRegion = useRef(null);
  const reasoningHadFocus = useRef(false);
  const panelScope = useRef(0);
  const panelTrigger = useRef(null);
  const panelReturnFocus = useRef(null);
  const composerActions = useRef(null);
  const commandSelection = useRef(null);
  const terminalToggle = useRef(null);
  const terminalFocusRequest = useRef(null);
  const terminalReturnFocus = useRef(null);
  const closeTerminal = useCallback(() => {
    terminalFocusRequest.current = null;
    terminalReturnFocus.current = null;
    setTerminal('closed');
    terminalToggle.current?.focus({ preventScroll: true });
  }, []);
  const report = useCallback(error => setError(error.message), []);
  const clearError = useCallback(() => setError(''), []);
  const returnComposerFocus = useCallback(button => {
    if (!button) return;
    return () => {
      if (button === document.activeElement) input.current?.focus({ preventScroll: true });
    };
  }, []);
  const rememberReadingView = useCallback((key, view) => {
    const recent = readingViews.current;
    recent.delete(key);
    if (view.anchor || view.expansion.length || view.openGroups.length || view.outputPositions.size) recent.set(key, view);
    if (recent.size > 24) recent.delete(recent.keys().next().value);
  }, []);
  const previewCoversConversation = previewOverlay && Boolean(preview && !preview.parked);
  const adoptDraft = useCallback((connection, ref) => move(draftKey(connection), draftKey(connection, ref)), [move]);
  const work = useAgent(config, { report, clearError, adoptDraft, jumpToLatest, suspendTimeline: previewCoversConversation });
  const { api, connection, route, sessions, session, rows, loading, run, goal } = work;
  const hasSession = Boolean(session);
  useEffect(() => {
    if (hasSession) prepareMarkdown().catch(() => {});
  }, [hasSession]);
  const catalogQuery = sidebarOpen && tab === 'sessions' && searchOpen ? query.trim() : '';
  const catalogSearch = useCatalogSearch(api, catalogQuery, work.archived, connection === 'ready', work.catalogRevision);
  const refKey = sessionKey(session?.ref);
  const composerKey = draftKey(config, session?.ref);
  const activeDraft = drafts.get(composerKey);
  const visibleDraft = activeDraft === dispatchedDraft ? undefined : activeDraft;
  const draft = visibleDraft?.text ?? '';
  const files = visibleDraft?.files ?? [];
  const setDraft = text => edit(composerKey, text, files);
  const rememberedReading = readingViews.current.get(refKey);
  const running = run?.status === 'running';
  const interaction = work.requests[0];
  const liveReasoning = turnReasoning(rows, running ? run.id : undefined);
  const showReasoning = Boolean(liveReasoning?.preview && !interaction);
  const reasoningOpen = panel?.kind === 'reasoning';
  const reasoningInSession = reasoningOpen && panel.sessionKey === refKey;
  const keepReasoning = reasoningInSession && connection === 'ready' && !interaction &&
    (!running || run.id === panel.turnId);
  const reasoningArchived = keepReasoning && !running;
  // Keep links mounted until the layout effect can move focus out of the closing panel.
  const reasoningDetails = reasoningInSession ? turnReasoningRows(rows, panel.turnId) : undefined;
  const reasoningExpanded = keepReasoning && panel.turnId === liveReasoning?.turnId;
  const previewBlocked = previewOverlay && Boolean(interaction);
  const readingOverlay = previewCoversConversation && !interaction;
  const terminalVisible = terminal === 'visible' && !readingOverlay;
  const interactionItem = interaction?.itemId && rows.findLast(row => row.id === interaction.itemId && row.turnId === interaction.turnId);
  const canSteer = Boolean(api?.turns.steer && run?.id);
  const canQueue = Boolean(api?.turns.followUp && run?.id);
  const localFiles = Boolean(api?.localFileReferences && window.span.chooseFiles);
  const canSendImages = Boolean(localFiles && api.localImageInputs && !running && selectedModel()?.inputs.includes('image'));
  const canAttach = localFiles && connection === 'ready' && !loading && !interaction && (!running || canSteer || canQueue);
  const pastingScreenshot = pasting === composerKey;
  const canSendDraft = Boolean(draft.trim() || files.length);
  const commands = useMemo(() => agentCommands(api, work.models, work.options), [api, work.models, work.options]);
  const { used: contextUsed, limit: contextLimit, usedPercent: contextUsedPercent } = contextWindow(work.usage.tokens);
  const contextPercent = contextUsedPercent === undefined ? undefined : Math.round(contextUsedPercent);
  const accountPanel = panel?.usageScope === 'account';
  const model = selectedModel();
  const fastTier = model?.tiers.find(item => item.id === 'priority' || item.id === 'fast');
  const suggestions = suggesting && !files.length && !panel && !interaction && draft.startsWith('/') && !draft.includes('\n')
    ? commandSuggestions(commands, draft, {
      '/model': model?.label,
      '/reasoning': model?.efforts.find(effort => effort.id === (work.options.effort ?? model.defaultEffort))?.label,
      '/fast': fastTier && (work.options.tier ?? model.defaultTier) === fastTier.id ? '已开启' : undefined,
      '/plan': work.options.mode === 'plan' ? '已开启' : undefined,
      '/compact': contextPercent === undefined ? undefined : `上下文 ${contextPercent}%`,
      '/pin': session?.pinned ? '取消置顶' : undefined,
    }) : [];
  const activeCommand = suggestions.length ? commandIndex % suggestions.length : -1;
  const windowsWorkspace = config?.windows && !config.ssh && !config.demo ? config.cwd : undefined;

  useEffect(() => {
    if (!windowsWorkspace) return;
    let current = true;
    window.span.workspaceIdentity(windowsWorkspace).then(identity => {
      if (current) setWorkspaceIdentity({ cwd: windowsWorkspace, identity });
    }).catch(() => {});
    return () => { current = false; };
  }, [windowsWorkspace]);

  useEffect(() => {
    if (!composerFeedback) return;
    const timer = setTimeout(() => setComposerFeedback(null), 3000);
    return () => clearTimeout(timer);
  }, [composerFeedback]);

  useEffect(() => {
    window.span.workspace(false).then(settings => {
      const initial = startupWorkspace(settings);
      move(draftKey(null), draftKey(initial));
      setConfig(initial);
    }).catch(report);
    return window.span.onEvent(packet => {
      if (packet.event === 'core-error') setError(packet.data);
    }, { events: ['core-error'] });
  }, [move, report]);

  useEffect(() => {
    if (!sidebarOpen || tab !== 'files' || !config || config.ssh) return;
    let active = true;
    window.span.request('files.list', { cwd: config.cwd, path: directory }).then(files => {
      if (!active) return;
      setEntries(previous => previous.length === files.length && previous.every((entry, index) =>
        entry.name === files[index].name && entry.directory === files[index].directory) ? previous : files);
    }).catch(error => {
      if (active) report(error);
    });
    return () => { active = false; };
  }, [sidebarOpen, tab, config, directory, directoryRevision, report]);

  useLayoutEffect(() => {
    if (!directoryFocus.current) return;
    directoryFocus.current = false;
    directoryLabel.current?.focus({ preventScroll: true });
  }, [directory]);

  useEffect(() => {
    setShowLatest(false);
    setCommandIndex(0);
  }, [refKey]);

  useLayoutEffect(() => {
    const button = commandSelection.current;
    if (!button) return;
    const list = button.parentElement;
    const top = button.offsetTop;
    const bottom = top + button.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [commandIndex, suggestions.length]);

  useLayoutEffect(() => {
    if (showReasoning && (!reasoningOpen || keepReasoning)) return;
    const region = reasoningOpen ? document.getElementById('reasoning-panel') : null;
    const stripHadFocus = reasoningHadFocus.current;
    reasoningHadFocus.current = false;
    if (keepReasoning) {
      if (stripHadFocus) region?.querySelector('.agent-panel-content')?.focus({ preventScroll: true });
      return;
    }
    const focused = stripHadFocus || region?.contains(document.activeElement);
    if (reasoningOpen) {
      panelScope.current++;
      panelTrigger.current = null;
      setPanel(null);
    }
    if (focused) (interactionRegion.current ?? input.current)?.focus({ preventScroll: true });
  }, [keepReasoning, reasoningOpen, showReasoning]);

  useLayoutEffect(() => {
    const trigger = panelReturnFocus.current;
    panelReturnFocus.current = null;
    if (!panel && trigger) (trigger.isConnected ? trigger : input.current)?.focus({ preventScroll: true });
  }, [panel]);

  const rememberPinnedPreviewPosition = useCallback(() => {
    const reader = previewReader.current;
    const saved = tabPosition(reader?.dataset.pinnedReadingTab);
    if (!saved) return;
    // Capture the reading position before replacing the reader, including a scroll in this same frame.
    if (!previewRegion.current?.hidden && (reader.matches('.excel-scroll, .pdf-page:not([aria-busy="true"])') ||
      reader.firstElementChild?.matches('pre, .prose:not(.markdown-pending, :empty)'))) {
      saved.reading = previewPosition(reader);
    }
    return saved.reading;
  }, [tabPosition]);

  const parkPreview = useCallback(value => {
    const reader = previewReader.current;
    const canvasReader = value.canvasId && reader?.querySelector('.canvas-rendered');
    const canvasPosition = canvasReader && tabPosition(value.canvasId);
    if (canvasPosition && canvasReader.firstElementChild?.matches('pre, .prose:not(.markdown-pending)')) {
      canvasPosition.rendered = previewPosition(canvasReader);
    }
    const position = !value.canvasId && reader && !reader.matches('[aria-busy="true"]')
      ? rememberPinnedPreviewPosition() ?? previewPosition(reader) : undefined;
    const selection = reader?.ownerDocument.getSelection();
    const preserveSelection = selection?.type === 'Range' && selection.containsNode(reader, true);
    setPreview({ ...value, parked: true, position, preserveSelection });
  }, [rememberPinnedPreviewPosition, tabPosition]);

  const restorePreviewBodyPosition = useCallback(body => {
    if (body && !preview?.parked && preview?.position) restorePreviewPosition(body.parentElement, preview.position);
  }, [preview?.parked, preview?.position]);
  const restoreDocumentPosition = useCallback(() => {
    if (previewReader.current && !preview?.parked && preview?.position) {
      restorePreviewPosition(previewReader.current, preview.position);
    }
  }, [preview?.parked, preview?.position]);

  const documentScope = preview?.scope;
  const documentTab = preview?.pinnedId;
  const previewKind = preview?.kind;
  const pinnedTextTab = (previewKind === 'text' || previewKind === 'markdown' || previewKind === 'docx') ? documentTab : undefined;
  const documentScroll = previewKind === 'xlsx' || previewKind === 'pdf';
  const wrapCode = previewKind === 'text' && Boolean(preview.view?.wrapCode);
  const imageScale = previewKind === 'image' ? preview.view?.imageScale : undefined;
  const restoreImageZoom = useCallback(() => {
    const anchor = imageZoomAnchor.current;
    if (!anchor) return;
    if (anchor.scope !== documentScope) {
      imageZoomAnchor.current = null;
      return;
    }
    const reader = previewReader.current;
    const center = imageViewportCenter(reader);
    if (!center) return;
    imageZoomAnchor.current = null;
    reader.scrollBy({ left: anchor.x * center.width - center.x, top: anchor.y * center.height - center.y });
  }, [documentScope]);
  const onPreviewImageLoad = useCallback((image, width, height) => {
    restorePreviewBodyPosition(image);
    restoreImageZoom();
    const dimensions = `${width} × ${height}`;
    setPreview(current => current?.scope === documentScope && current.imageDimensions !== dimensions
      ? { ...current, imageDimensions: dimensions } : current);
  }, [documentScope, restoreImageZoom, restorePreviewBodyPosition]);
  const onPreviewImageError = useCallback(() => {
    setPreview(current => current?.scope === documentScope ? { ...current, blob: undefined, imageError: true } : current);
  }, [documentScope]);
  const updateDocumentView = useCallback(patch => {
    if (documentScroll) {
      const saved = tabPosition(documentTab);
      if (saved) saved.reading = undefined;
      if (previewKind === 'pdf' && patch.page === undefined) previewReader.current?.scrollTo(0, 0);
    }
    setPreview(current => current?.scope === documentScope
      ? { ...current, view: { ...current.view, ...patch }, position: documentScroll ? undefined : current.position }
      : current);
  }, [documentScope, documentTab, documentScroll, previewKind, tabPosition]);
  const rememberPreviewScroll = useMemo(() => documentTab && !pinnedTextTab && previewKind !== 'loading' ? event => {
    const saved = tabPosition(documentTab);
    const reader = event.currentTarget;
    if (saved) saved.reading = { top: reader.scrollTop, left: reader.scrollLeft };
  } : undefined, [documentTab, pinnedTextTab, previewKind, tabPosition]);
  function toggleCodeWrap() {
    const reader = previewReader.current;
    if (!reader) return;
    const wrap = !wrapCode;
    if (preview.root && !preview.attachment) {
      const key = JSON.stringify([preview.root, preview.path]);
      const recent = recentWrappedPreviews.current;
      recent.delete(key);
      if (wrap) recent.add(key);
      if (recent.size > recentWrappedPreviewLimit) recent.delete(recent.values().next().value);
    }
    setPreview({ ...preview, view: { ...preview.view, wrapCode: wrap }, position: previewPosition(reader) });
  }
  function changeImageScale(scale) {
    const center = imageViewportCenter(previewReader.current);
    if (center) imageZoomAnchor.current = {
      scope: documentScope, x: center.x / center.width, y: center.y / center.height,
    };
    updateDocumentView({ imageScale: scale });
  }
  useLayoutEffect(() => {
    restoreImageZoom();
  }, [restoreImageZoom, imageScale]);

  useLayoutEffect(() => {
    if (preview?.kind === 'loading') return;
    const saved = tabPosition(preview?.pinnedId);
    if (saved) saved.view = preview.view;
  }, [preview?.kind, preview?.pinnedId, preview?.view, tabPosition]);

  useLayoutEffect(() => {
    const focus = previewFocus.current;
    previewFocus.current = null;
    if (focus === 'trigger') {
      const trigger = previewTrigger.current;
      previewTrigger.current = null;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      else if (!trigger?.dataset?.filePath || !workspaceFiles.current?.focusFile(trigger.dataset.filePath)) {
        input.current?.focus({ preventScroll: true });
      }
    } else if (focus === 'composer') {
      input.current?.focus({ preventScroll: true });
    } else if (focus === 'conversation') {
      const previous = conversationFocus.current?.deref();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      if (!previous || document.activeElement !== previous) {
        (hasSession ? scroll.current : input.current)?.focus({ preventScroll: true });
      }
    }
    if (!preview || preview.parked) return;
    if (previewBlocked) {
      parkPreview(preview);
      if (previewRegion.current?.contains(document.activeElement)) {
        interactionRegion.current?.focus({ preventScroll: true });
      }
    } else if (focus === 'canvas') {
      const editor = previewRegion.current?.querySelector('.canvas-editor textarea, .canvas-rendered');
      editor?.focus({ preventScroll: true });
    } else if (focus === 'pinned-tab') {
      previewRegion.current?.querySelector('.canvas-tab-list button[aria-pressed="true"]')?.focus({ preventScroll: true });
    } else if (focus === 'content' || (readingOverlay && !previewRegion.current?.contains(document.activeElement) &&
      !document.activeElement?.matches('.sidebar-grip'))) {
      if (focus === 'content' && preview.kind !== 'markdown' && preview.position && previewReader.current) {
        restorePreviewPosition(previewReader.current, preview.position);
      }
      const target = preview.attachment ? '.preview-close' : preview.canvasId && readingOverlay
        ? '.canvas-editor textarea, .canvas-rendered' : '.preview-content';
      previewRegion.current?.querySelector(target)?.focus({ preventScroll: true });
    }
  }, [hasSession, parkPreview, preview, previewBlocked, readingOverlay, sidebarOverlayOpen]);

  const finishPreviewRead = useCallback(request => {
    if (pendingPreview.current !== request) return;
    pendingPreview.current = undefined;
    clearTimeout(request.feedbackTimer);
    if (request.showingFeedback) setOpeningFile(null);
    if (request.keepPane) {
      setPreview(value => value?.kind === 'loading' && value.scope === request.scope ? null : value);
    }
  }, []);

  const nextPreviewScope = useCallback(() => {
    const pending = pendingPreview.current;
    if (pending) {
      window.span.cancelFilePreview(pending.scope);
      finishPreviewRead(pending);
    }
    return ++previewScope.current;
  }, [finishPreviewRead]);

  const loadPreview = useCallback(async (read, path, { attachment = false, root, focus = false, pinned, keepPane } = {}) => {
    const trigger = document.activeElement === document.body ? null : document.activeElement;
    const pending = pendingPreview.current;
    const showLoading = request => {
      request.keepPane = true;
      setPreview({ kind: 'loading', root, path, pinnedId: pinned, scope: request.scope });
    };
    if (root && !attachment && pending?.root === root && !pending.attachment && pending.path === path && pending.pinned === pinned) {
      pending.trigger = trigger;
      pending.focus = focus;
      if (keepPane) showLoading(pending);
      return;
    }
    const scope = nextPreviewScope();
    const request = { scope, root, path, pinned, attachment, trigger, focus };
    pendingPreview.current = request;
    if (keepPane) showLoading(request);
    if (root && (pinned || tab === 'files')) {
      request.feedbackTimer = setTimeout(() => {
        request.showingFeedback = true;
        setOpeningFile({ root, path, pinned });
      }, filePreviewFeedbackDelay);
    }
    try {
      const result = await read(scope);
      if (result && scope === previewScope.current) {
        const { kind, data, mime } = result;
        const binary = kind === 'image' || documentKinds.has(kind);
        const decoded = binary && typeof data === 'string' ? Uint8Array.fromBase64(data) : data;
        const content = kind === 'image' ? { blob: new Blob([decoded], { type: mime }) } : { data: decoded };
        previewTrigger.current = request.trigger;
        if (attachment || (request.focus && (document.activeElement === request.trigger || document.activeElement === document.body))) {
          previewFocus.current = 'content';
        }
        rememberPinnedPreviewPosition();
        const saved = tabPosition(pinned);
        const rememberedWrap = kind === 'text' && root && !attachment &&
          recentWrappedPreviews.current.has(JSON.stringify([root, path]));
        const view = saved?.view ?? (rememberedWrap ? { wrapCode: true } : undefined);
        if (!previewRegion.current || previewRegion.current.hidden) rememberBeforePreviewResize.current?.();
        setPreview({ kind, ...content, path, scope, attachment, root, pinnedId: pinned, view, position: saved?.reading });
      }
    } catch (error) {
      if (scope === previewScope.current) report(error);
    } finally {
      finishPreviewRead(request);
    }
  }, [finishPreviewRead, nextPreviewScope, rememberPinnedPreviewPosition, report, tab, tabPosition]);

  const showCanvas = useCallback(tab => {
    const trigger = document.activeElement;
    if (trigger !== document.body && !previewRegion.current?.contains(trigger)) previewTrigger.current = trigger;
    previewFocus.current = 'canvas';
    rememberPinnedPreviewPosition();
    if (!previewRegion.current || previewRegion.current.hidden) rememberBeforePreviewResize.current?.();
    setPreview({ kind: 'canvas', canvasId: tab.id, scope: nextPreviewScope() });
  }, [nextPreviewScope, rememberPinnedPreviewPosition]);

  const lookupCanvas = canvas.lookup;
  const readPreview = useCallback((cwd, path, focus = false, keepPane = false) => {
    const tab = lookupCanvas(cwd, path);
    if (tab && !tab.readOnly) showCanvas(tab);
    else loadPreview(previewScope => window.span.request('files.preview', { cwd, path, bytes: true, previewScope }),
      path, { root: cwd, focus, pinned: tab?.id, keepPane });
  }, [lookupCanvas, showCanvas, loadPreview]);
  const selectCanvasTab = useCallback(tab => {
    if (tab.id === previewTabId && !preview?.parked) {
      const pending = pendingPreview.current;
      if (pending && pending.pinned !== tab.id) nextPreviewScope();
      return;
    }
    if (tab.readOnly) readPreview(tab.root, tab.path, true);
    else showCanvas(tab);
  }, [nextPreviewScope, previewTabId, preview?.parked, readPreview, showCanvas]);

  const previewCwd = session?.cwd || config?.cwd;
  const localArtifactCwd = config?.ssh ? undefined : previewCwd;
  const canPreviewArtifact = useCallback(file => {
    if (!localArtifactCwd || !file.path) return false;
    const path = workspaceRelativePath(localArtifactCwd, file.path);
    if (!path || path.split('/').includes('..')) return false;
    if (imageFileName(path) || /\.(?:pdf|docx|xlsx)$/i.test(path)) return true;
    if (file.kind === 'image') return false;
    const mime = file.mime?.split(';', 1)[0].trim().toLowerCase();
    if (mime && mime !== 'application/octet-stream') {
      return mime.startsWith('text/') || /^application\/(?:[\w.-]+\+)?(?:json|xml)$/.test(mime);
    }
    return !/\.(?:avif|heic|ico|bmp|tiff?|svg|pdf|epub|docx?|xlsx?|pptx?|od[stp]|zip|gz|7z|rar|tar|exe|dll|rpm|deb|mp[34]|mov|avi|mkv|wav|webm|woff2?)$/i.test(path);
  }, [localArtifactCwd]);
  const openImage = useCallback(file => {
    const path = previewCwd && workspaceRelativePath(previewCwd, file.path);
    const read = path
      ? previewScope => window.span.request('files.preview', { cwd: previewCwd, path, imageOnly: true, bytes: true, previewScope })
      : previewScope => window.span.previewImage(file.path, previewScope);
    return loadPreview(read, file.name, { attachment: true });
  }, [previewCwd, loadPreview]);
  const previewImage = config?.ssh || !window.span.previewImage ? undefined : openImage;

  const cancelUnpinnedPreviewRead = useCallback(() => {
    const pending = pendingPreview.current;
    if (pending && !pending.pinned) nextPreviewScope();
  }, [nextPreviewScope]);

  const openDirectory = useCallback((path, inset) => {
    cancelUnpinnedPreviewRead();
    directoryFocus.current = true;
    returnFolder.current = null;
    if (inset === undefined) returnFolder.current = directoryTrail.current.pop() ?? null;
    else directoryTrail.current.push({ name: path.split('/').at(-1), inset });
    setEntries([]);
    setDirectory(path);
  }, [cancelUnpinnedPreviewRead]);

  function selectSidebarTab(next) {
    if (next === tab) return;
    cancelUnpinnedPreviewRead();
    setTab(next);
  }

  const openArtifact = useCallback(artifact => {
    if (!localArtifactCwd || !artifact.path) {
      report(new Error(`产物位置 · ${artifact.path ?? artifact.name}`));
      return;
    }
    const path = workspaceRelativePath(localArtifactCwd, artifact.path);
    if (path === null) {
      report(new Error(`产物位于工作区之外 · ${artifact.path}`));
      return;
    }
    readPreview(localArtifactCwd, path, true);
  }, [localArtifactCwd, report, readPreview]);

  function closePanel({ restoreFocus = true } = {}) {
    const id = ++panelScope.current;
    const returnTo = panel?.returnTo;
    if (restoreFocus && returnTo && connection === 'ready' && sessionKey(panel.session) === refKey) {
      const { trigger, ...rosterPosition } = returnTo;
      panelTrigger.current = trigger;
      setPanel({ kind: 'agents', id, focus: true, rosterPosition });
      return;
    }
    const trigger = panelTrigger.current;
    panelTrigger.current = null;
    setPanel(null);
    if (restoreFocus && (trigger || document.activeElement?.closest('.agent-panel'))) {
      if (trigger?.matches('.reasoning-strip, .goal-strip')) panelReturnFocus.current = trigger;
      else (trigger?.isConnected ? trigger : input.current)?.focus({ preventScroll: true });
    }
  }

  function closeSidebarOverlay() {
    if (!sidebarOverlayOpen) return;
    if (accountPanel) closePanel({ restoreFocus: false });
    sidebarToggle.current?.focus({ preventScroll: true });
    setCompactSidebarOpen(false);
  }

  function openOverlayFile(cwd, path) {
    closeSidebarOverlay();
    readPreview(cwd, path, true);
  }

  function applyConfig(next) {
    closeSidebarOverlay();
    if (tab === 'hosts') setTab('sessions');
    if (connection !== 'offline' && next.backend === config?.backend && next.ssh === config.ssh && next.cwd === config.cwd) {
      if (sidebarOverlayOpen) previewFocus.current = 'composer';
      else input.current?.focus();
      return;
    }
    dismissPreview();
    directoryTrail.current = [];
    returnFolder.current = null;
    fileScroll.current = { scope: '', top: 0 };
    setEntries([]);
    setDirectory('');
    closePanel({ restoreFocus: false });
    if (terminal === 'collapsed' && (next.ssh !== config?.ssh || next.cwd !== config?.cwd)) setTerminal('closed');
    work.prepareConnection();
    setConfig(next);
  }

  const focusSearch = useCallback(() => search.current?.focus({ preventScroll: true }), []);

  function openSearch() {
    setSidebarOpen(true);
    selectSidebarTab('sessions');
    setSearchOpen(true);
    requestAnimationFrame(focusSearch);
  }

  function closeSearch() {
    restoreSearchFocus.current = true;
    setSearchOpen(false);
    setQuery('');
  }

  useLayoutEffect(() => {
    if (!searchOpen && restoreSearchFocus.current) {
      restoreSearchFocus.current = false;
      searchTrigger.current?.focus({ preventScroll: true });
    }
  }, [searchOpen]);

  function newSession() {
    if (!work.reset()) return false;
    closeSidebarOverlay();
    closePanel({ restoreFocus: false });
    setTab('sessions');
    if (readingOverlay || preview?.attachment) dismissPreview('composer');
    else {
      nextPreviewScope();
      if (sidebarOverlayOpen) previewFocus.current = 'composer';
      else input.current?.focus();
    }
    return true;
  }

  function openSession(entry) {
    const key = sessionKey(entry.ref);
    if (key === refKey) {
      closeSidebarOverlay();
      return;
    }
    if (loading || running || connection !== 'ready') return;
    closeSidebarOverlay();
    closePanel({ restoreFocus: false });
    if (readingOverlay || preview?.attachment) dismissPreview();
    else nextPreviewScope();
    work.open(entry, readingViews.current.get(key));
  }

  function openMemberTrace(member, trigger) {
    if (!session || loading || connection !== 'ready' || !api?.delegation?.watchTranscript) return;
    const roster = trigger?.closest('.agent-panel[data-kind="agents"] .agent-panel-content');
    const returnTo = roster && { trigger: panelTrigger.current,
      memberId: member.id, scrollTop: roster.scrollTop,
      offset: trigger.getBoundingClientRect().top - roster.getBoundingClientRect().top };
    showPanel('subagent', trigger, { member, session: session.ref, title: memberName(member), returnTo });
  }

  async function forkConversation() {
    if (!await work.fork()) return false;
    closePanel({ restoreFocus: false });
    if (readingOverlay || preview?.attachment) dismissPreview('composer');
    else {
      nextPreviewScope();
      input.current?.focus({ preventScroll: true });
    }
    return true;
  }

  const latestWork = useRef();
  latestWork.current = { newSession, openSearch, openSession, openMemberTrace, chooseWorkspace, list: work.list, archived: work.archived, catalogSearch,
    composerKey, draft, visibleDraft, files, canAttach, canSendImages };
  // Keep memoized controls bound to the conversation represented by the committed DOM.
  useLayoutEffect(() => {
    composerActions.current = { setDraft, textareaKey, pasteScreenshot, toggleReasoningPanel, toggleGoalPanel,
      insertTerminalSelection, toggleTerminal, goalAction: work.goalAction, showPanel, showExtensions };
  });
  const openRef = useCallback(ref => latestWork.current.openSession({ ref }), []);
  const openTrace = useCallback((member, trigger) => latestWork.current.openMemberTrace(member, trigger), []);
  const openCatalogSession = useCallback(entry => latestWork.current.openSession(entry), []);
  const openWorkspacePicker = useCallback(() => latestWork.current.chooseWorkspace(), []);
  const changeDraft = useCallback(event => {
    const text = event.target.value;
    const content = text.trimStart();
    if (content && !content.startsWith('/')) prepareTranscript();
    composerActions.current.setDraft(text);
    setSuggesting(true);
    setCommandIndex(0);
  }, []);
  const onDraftKey = useCallback(event => composerActions.current.textareaKey(event), []);
  const onDraftPaste = useCallback(event => composerActions.current.pasteScreenshot(event), []);
  const onTerminalSelection = useCallback(text => composerActions.current.insertTerminalSelection(text), []);
  const onReasoningToggle = useCallback(event => composerActions.current.toggleReasoningPanel(event.currentTarget), []);
  const onGoalToggle = useCallback(event => composerActions.current.toggleGoalPanel(event.currentTarget), []);
  const onGoalAction = useCallback(action => composerActions.current.goalAction(action), []);
  const onAgentMenuSelect = useCallback((kind, trigger, options) => {
    const { showPanel, showExtensions } = composerActions.current;
    if (kind === 'skill') showExtensions('skill', trigger);
    else showPanel(kind, trigger, options);
  }, []);
  const loadCatalogPage = useCallback(() => {
    const { list, archived, catalogSearch } = latestWork.current;
    if (catalogSearch) catalogSearch.load?.();
    else list(archived, true).catch(report);
  }, [report]);

  useEffect(() => {
    function onTerminalShortcut(event) {
      if (event.isComposing || event.defaultPrevented || !event.ctrlKey || !event.shiftKey ||
        event.altKey || event.metaKey || event.code !== 'KeyJ') return;
      // Intercept before xterm can treat Ctrl+J as a line feed.
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) composerActions.current.toggleTerminal(true);
    }
    function onShortcut(event) {
      if (event.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.code === 'KeyN') {
        event.preventDefault();
        latestWork.current.newSession();
      } else if (event.code === 'KeyK') {
        event.preventDefault();
        latestWork.current.openSearch();
      }
    }
    window.addEventListener('keydown', onTerminalShortcut, true);
    window.addEventListener('keydown', onShortcut);
    return () => {
      window.removeEventListener('keydown', onTerminalShortcut, true);
      window.removeEventListener('keydown', onShortcut);
    };
  }, []);

  function showPanel(kind, trigger = input.current, options = {}) {
    if ((kind === 'compute' || kind === 'permissions' || options.usageScope) && panel?.kind === kind && panelTrigger.current === trigger) {
      closePanel();
      return;
    }
    const id = ++panelScope.current;
    panelTrigger.current = trigger;
    setPanel({ kind, id, focus: Boolean(trigger), ...options });
    setSuggesting(false);
    if (kind === 'usage' && options.usageScope !== 'context') work.refreshUsage(options.usageScope).catch(report);
  }

  function toggleReasoningPanel(trigger) {
    if (reasoningExpanded) closePanel();
    else showPanel('reasoning', trigger, { sessionKey: refKey, turnId: liveReasoning.turnId });
  }

  function toggleGoalPanel(trigger) {
    if (panel?.kind === 'goal') closePanel();
    else showPanel('goal', trigger);
  }

  function showExtensions(kind, trigger, options = {}) {
    showPanel('extensions', trigger, { extension: kind, title: extensionTitles[kind], ...options,
      load: cursor => work.withSession((client, ref) => client.extensions.list(kind, ref, { cursor, cwd: session?.cwd }),
        { allowEmpty: kind === 'skill' }) });
  }

  function chooseWorkspace() {
    window.span.workspace(true).then(cwd => {
      if (cwd) applyConfig({ ...config, cwd, ssh: '' });
    }).catch(report);
  }

  function dismissPreview(focus = null) {
    nextPreviewScope();
    rememberPinnedPreviewPosition();
    previewFocus.current = focus;
    if (focus !== 'trigger') previewTrigger.current = null;
    if (previewRegion.current && !previewRegion.current.hidden) rememberBeforePreviewResize.current?.();
    setPreview(null);
    setPreviewExpanded(false);
  }

  function closePreview(discard = false) {
    if (activeCanvas?.saving) return;
    if (activeCanvas && canvasDirty(activeCanvas) && !discard) {
      canvas.setClosePrompt(activeCanvas.id);
      return;
    }
    if (previewTabId) canvas.remove(previewTabId);
    const index = workspaceCanvases.findIndex(tab => tab.id === previewTabId);
    const next = index < 0 ? workspaceCanvases.at(-1) : workspaceCanvases[index + 1] ?? workspaceCanvases[index - 1];
    if (next?.readOnly) readPreview(next.root, next.path, true, true);
    else if (next) selectCanvasTab(next);
    else dismissPreview('trigger');
  }

  function pinPreview(event) {
    const tab = canvas.add(config.cwd, preview, true);
    if (!tab) {
      report(new Error('已打开 8 个右侧标签，请先关闭一个。'));
      return;
    }
    const reader = previewReader.current;
    const saved = tabPosition(tab.id);
    if (reader && saved && !reader.matches('[aria-busy="true"]')) saved.reading = previewPosition(reader);
    if (event.currentTarget === document.activeElement) previewFocus.current = 'pinned-tab';
    setPreview({ ...preview, pinnedId: tab.id });
  }

  function editCanvas(file) {
    if (!config || config.ssh) return;
    const tab = canvas.add(config.cwd, file);
    if (!tab) {
      report(new Error('已打开 8 个右侧标签，请先关闭一个。'));
      return;
    }
    const position = tabPosition(tab.id);
    if (file?.kind === 'text' && previewReader.current && !position.rendered) {
      position.rendered = previewPosition(previewReader.current);
    }
    showCanvas(tab);
  }

  function openCanvas() {
    if (activeCanvas) {
      if (preview.parked) togglePreview();
      else previewRegion.current?.querySelector('.canvas-editor textarea, .canvas-rendered')?.focus();
      return;
    }
    const current = workspaceCanvases.at(-1);
    if (current) selectCanvasTab(current);
    else editCanvas();
  }

  function togglePreview() {
    previewFocus.current = preview.parked ? preview.canvasId ? 'canvas' : 'content' : 'conversation';
    if (preview.parked) {
      rememberBeforePreviewResize.current?.();
      setPreview({ ...preview, parked: false });
    } else parkPreview(preview);
  }

  function toggleTerminal(moveFocus = false) {
    if (!config) return;
    closeSidebarOverlay();
    if (!terminalVisible) {
      const origin = moveFocus ? new WeakRef(document.activeElement ?? document.body) : null;
      terminalReturnFocus.current = origin;
      terminalFocusRequest.current = origin;
      if (readingOverlay) parkPreview(preview);
      setTerminal('visible');
      return;
    }
    terminalFocusRequest.current = null;
    if (moveFocus && document.activeElement?.closest('#workbench-terminal')) {
      const origin = terminalReturnFocus.current?.deref();
      origin?.focus({ preventScroll: true });
      if (document.activeElement !== origin) input.current?.focus({ preventScroll: true });
    }
    terminalReturnFocus.current = null;
    setTerminal('collapsed');
  }

  function showConnection() {
    setBackend(config?.backend ?? 'codex');
    setTarget(config?.ssh ?? '');
    setConnectionCwd(config?.cwd ?? '');
    setSidebarOpen(true);
    selectSidebarTab('hosts');
    requestAnimationFrame(() => backendControl.current?.focus());
  }

  function selectedModel() {
    return work.models.find(model => model.id === work.options.model) ?? work.models.find(model => model.isDefault);
  }

  function effectiveOptions(overrides = {}) {
    const options = { ...work.options, ...overrides };
    if (options.mode && !options.model) options.model = selectedModel()?.id;
    return options;
  }

  async function runCommand(command, args, submitted) {
    switch (command) {
      case '/new':
        if (!newSession()) throw new Error('请先结束当前任务。');
        return true;
      case '/resume':
        if (args) {
          if (running) throw new Error('请先结束当前任务。');
          if (/\s/.test(args)) throw new Error('用法 /resume <会话 ID>');
          openSession({ ref: { backend: config.backend, location: config.ssh ? { kind: 'ssh', host: config.ssh } : { kind: 'local' }, id: args } });
        } else {
          openSearch();
        }
        return true;
      case '/status': {
        const state = interaction ? (interaction.kind === 'approval' ? '等待审批' : '等待回答') : running ? '运行中' : connectionLabel;
        const context = contextPercent === undefined ? undefined
          : `${contextUsed.toLocaleString('zh-CN')} / ${contextLimit.toLocaleString('zh-CN')}（${contextPercent}%）`;
        const limits = work.usage.account?.limits.map(limit => `${limit.label} 已用 ${limit.used}%`).join(' · ');
        showPanel('output', input.current, {
          title: '会话状态',
          text: [['会话', sessionTitle(session)], ['会话 ID', session?.ref.id], ['Agent', backendName], ['主机', host],
            ['状态', state], ['传输', routeLabels[route]], ['工作目录', session?.cwd], ['模型', model?.label ?? work.options.model],
            ['运行 ID', run?.id], ['上下文', context], ['账号额度', limits]]
            .filter(([, value]) => value).map(([label, value]) => `${label}  ${value}`).join('\n'),
        });
        return true;
      }
      case '/pwd':
        showPanel('output', input.current, { title: '工作目录', text: session?.cwd ?? (config.ssh ? host : config.cwd) });
        return true;
      case '/copy': {
        if (args && args !== 'markdown' && args !== 'rich') throw new Error('用法 /copy、/copy markdown 或 /copy rich');
        const final = rows.findLast(row => row.kind === 'message' && row.final && (!row.phase || row.phase === 'final'));
        if (!final) throw new Error('当前会话没有可复制的完整回复。');
        const parts = rows.filter(row => row.turnId === final.turnId && row.id === final.id && row.kind === 'message');
        const text = parts.map(row => row.text).join('');
        const scope = work.timelineScope();
        const rich = args === 'rich';
        const copied = rich ? await window.span.copyRich(text) : await window.span.copyText(text);
        if (copied !== false && scope === work.timelineScope()) {
          setComposerFeedback({ scope, text: rich ? '已复制富文本' : '已复制 Markdown' });
        }
        return true;
      }
      case '/goal': {
        if (!args || args === 'status' || args === 'edit') {
          showPanel('goal', input.current, { editGoal: args === 'edit' });
          if (session) await work.goalAction();
          return true;
        }
        const action = ['pause', 'resume', 'clear'].includes(args) ? { kind: args } : { kind: 'set', objective: args };
        return (await work.goalAction(action)) !== undefined;
      }
      case '/usage':
        showPanel('usage');
        return true;
      case '/agents':
        showPanel('agents');
        return true;
      case '/model': {
        if (!args) {
          if (work.models.length) showPanel('compute', input.current, { startAt: 'models' });
          else showPanel('settings');
          return true;
        }
        const model = work.models.find(item => item.id === args || item.label.toLowerCase() === args.toLowerCase());
        if (!model) throw new Error('当前后端没有这个模型。');
        work.setOptions(options => ({ ...options, model: model.id, tier: undefined, effort: undefined }));
        return true;
      }
      case '/reasoning':
        if (!args) {
          if (work.models.length) showPanel('compute', input.current, { startAt: 'effort' });
          else showPanel('settings');
          return true;
        }
        if (!selectedModel()?.efforts.some(item => item.id === args)) throw new Error('这个模型不支持该思考强度。');
        work.setOptions(options => ({ ...options, effort: args }));
        return true;
      case '/fast': {
        if (!fastTier) { showPanel(work.models.length ? 'compute' : 'settings'); return true; }
        work.setOptions(options => ({ ...options, tier: nextSpeedTier(model, options.tier, fastTier.id) }));
        return true;
      }
      case '/plan': {
        if (args && running) throw new Error('请先结束当前任务，再用规划模式发送。');
        const modes = work.api?.modes ?? [];
        if (!modes.some(mode => mode.id === 'plan')) throw new Error('当前后端没有提供规划模式。');
        const executionMode = modes.find(mode => mode.id === 'default') ?? modes.find(mode => mode.id !== 'plan');
        const mode = !args && work.options.mode === 'plan' && executionMode ? executionMode.id : 'plan';
        work.setOptions(options => ({ ...options, mode }));
        return args ? work.send(args, effectiveOptions({ mode })) : true;
      }
      case '/permissions':
        showPanel('permissions');
        return true;
      case '/compact':
        await work.special((client, ref) => client.turns.compact(ref));
        return true;
      case '/review': {
        const [flag, ...value] = args.split(/\s+/);
        const kind = { '--base': 'branch', '--commit': 'commit', '--prompt': 'custom' }[flag];
        if (kind && !value.length) throw new Error(`请为 ${flag} 指定参数。`);
        const target = args ? { kind: kind ?? 'custom', value: kind ? value.join(' ') : args } : { kind: 'worktree' };
        await work.special((client, ref) => client.turns.review(ref, target));
        return true;
      }
      case '/fork':
        return forkConversation();
      case '/rename':
        if (!args) { setDraft('/rename '); return false; }
        await work.rename(args);
        return true;
      case '/archive':
        await work.archive();
        return true;
      case '/pin': {
        if (args) throw new Error('用法 /pin');
        const scope = work.timelineScope();
        const pinned = await work.pin();
        if (pinned !== undefined && work.timelineScope() === scope) {
          setComposerFeedback({ scope, text: pinned ? '已置顶会话' : '已取消置顶' });
        }
        return true;
      }
      case '/delete':
        if (args) throw new Error('用法 /delete');
        if (!session) throw new Error('请先打开一个会话。');
        if (running || interaction) throw new Error('请先结束当前任务。');
        if (window.confirm(`永久删除「${sessionTitle(session)}」及其子会话？此操作无法撤销。`)) {
          if (!await work.delete()) return false;
          closePanel({ restoreFocus: false });
          if (readingOverlay || preview?.attachment) dismissPreview('composer');
          else input.current?.focus({ preventScroll: true });
        }
        return true;
      case '/feedback': {
        if (args) throw new Error('用法 /feedback');
        if (!session) throw new Error('请先打开一个会话。');
        const scope = work.timelineScope();
        const id = panelScope.current + 1;
        showPanel('feedback', input.current, { title: '反馈', send: async reason => {
          if (scope !== work.timelineScope() || id !== panelScope.current) return;
          await work.withSession((client, ref) => client.sessions.feedback(ref, reason));
          if (scope !== work.timelineScope() || id !== panelScope.current) return;
          closePanel();
          setComposerFeedback({ scope, text: '反馈已发送' });
        } });
        return true;
      }
      case '/diff': {
        if (args === 'turn' || (!args && !api.repository)) {
          const change = rows.findLast(row => row.kind === 'patch' && (row.text || row.files?.length));
          if (!change) throw new Error('当前会话没有可显示的差异。');
          showPanel('diff', input.current, { title: '最近一次会话补丁', change });
          return true;
        }
        if (args) throw new Error('用法 /diff 或 /diff turn');
        const directory = session?.cwd;
        if (!directory) throw new Error('请先打开一个有工作目录的会话。');
        showPanel('diff', input.current, { directory, loading: true });
        const id = panelScope.current;
        try {
          const result = await work.withSession(client => client.repository.diff(directory));
          if (result && id === panelScope.current) setPanel(panel => ({ ...panel, result, loading: false }));
        } catch (error) {
          if (id === panelScope.current) setPanel(panel => ({ ...panel, error: error.message, loading: false }));
        }
        return true;
      }
      default: {
        const resultTrigger = () => input.current === document.activeElement && latestWork.current.visibleDraft === submitted
          ? input.current : null;
        const kind = extensionCommands[command];
        if (kind && api.extensions?.kinds.includes(kind)) {
          const verbose = kind === 'mcp' && args === 'verbose';
          if (kind === 'mcp' && args && !verbose) throw new Error('用法 /mcp 或 /mcp verbose');
          if (!session && kind !== 'skill') throw new Error('请先打开一个会话。');
          showExtensions(kind, resultTrigger(), { verbose, query: kind === 'skill' ? args.trim() : '' });
          return true;
        }
        if (api.execute && api.commands?.some(item => '/' + item.id === command)) {
          const scope = ++panelScope.current;
          const result = await api.execute(command.slice(1), session?.ref ?? null, args);
          if (result && scope === panelScope.current) showPanel('output', resultTrigger(), { title: result.title, text: result.text });
          return true;
        }
        return false;
      }
    }
  }

  async function submit(raw = draft, delivery = running && !canSteer && canQueue ? 'followUp' : 'steer') {
    const text = raw.trim();
    if ((!text && !files.length) || connection !== 'ready' || loading || pastingScreenshot) return;
    const submitted = raw === draft ? visibleDraft : setDraft(raw);
    const scope = work.timelineScope();
    const followLatest = !running || transcriptIsAtEnd(scroll.current);
    setSuggesting(false);
    const command = text.startsWith('/') && text.match(/^([^\s]+)(?:\s+([\s\S]+))?$/);
    const known = command && (commands.some(([name]) => name === command[1]) ||
      (command[1] === '/diff' && rows.some(row => row.kind === 'patch')));
    let dispatched = false;
    try {
      if (known && files.length) throw new Error('请先移除附件，再运行会话命令。');
      if (!canSendImages && files.some(file => file.kind === 'image')) {
        throw new Error(running ? '请等当前任务结束，再发送图片。' : '当前模型不支持图片。请选择支持图片的模型，或移除图片。');
      }
      const nativePrompt = known && !api.execute && api.commands?.some(item => '/' + item.id === command[1])
        && !commonAgentCommands(api, work.models, work.options).some(([name]) => name === command[1]);
      if (!known || nativePrompt) {
        prepareTranscript();
        prepareMarkdown().catch(() => {});
      }
      const sent = known && !nativePrompt ? await runCommand(command[1], command[2] ?? '', submitted)
        : await work.send(text, effectiveOptions(), delivery, {
          files, followLatest,
          onDispatch() {
            const screenshots = files.filter(file => file.screenshot).map(file => file.path);
            if (screenshots.length) window.span.retainScreenshots(screenshots);
            dispatched = true;
            setComposerFeedback(null);
            setDispatchedDraft(submitted);
          },
        });
      if (sent) {
        clearSent(submitted);
        if (dispatched && running && !followLatest && work.timelineScope() === scope) {
          setComposerFeedback({ scope, text: delivery === 'followUp' ? '已排队' : '已追加' });
        }
      }
    } catch (error) {
      if (work.timelineScope() === scope) report(error);
    } finally {
      if (dispatched) setDispatchedDraft(current => current === submitted ? undefined : current);
    }
  }

  function appendFiles(current, picked) {
    const selected = new Map(current.files.map(file => [file.path, file]));
    for (const file of picked) {
      if (!selected.has(file.path)) selected.set(file.path, {
        ...file, kind: current.canSendImages && imageFileName(file.name) ? 'image' : 'file',
      });
      if (selected.size > maxFileReferences) throw new Error(`最多附加 ${maxFileReferences} 个文件。`);
    }
    const attachments = [...selected.values()];
    edit(current.composerKey, current.draft, [
      ...attachments.filter(file => file.kind !== 'image'),
      ...attachments.filter(file => file.kind === 'image'),
    ]);
  }

  async function addFiles() {
    if (!canAttach || choosingFiles.current) return;
    const scope = work.timelineScope();
    choosingFiles.current = true;
    try {
      const picked = await window.span.chooseFiles();
      const current = latestWork.current;
      if (!picked.length || !current.canAttach || current.composerKey !== composerKey || scope !== work.timelineScope()) return;
      appendFiles(current, picked);
      input.current?.focus();
    } catch (error) {
      if (scope === work.timelineScope()) report(error);
    } finally {
      choosingFiles.current = false;
    }
  }

  async function pasteScreenshot(event) {
    const clipboard = event.clipboardData;
    if (!canAttach || !canSendImages || !window.span.stageScreenshot || clipboard.getData('text/plain')) return;
    const image = [...clipboard.files].find(file => file.type === 'image/png');
    if (!image) return;
    event.preventDefault();
    if (choosingFiles.current) return;
    if (files.length >= maxFileReferences || image.size > 4 * 1024 * 1024) {
      report(new Error(files.length >= maxFileReferences
        ? `最多附加 ${maxFileReferences} 个文件。` : '截图不能超过 4 MiB。'));
      return;
    }
    const scope = work.timelineScope();
    choosingFiles.current = true;
    setPasting(composerKey);
    let staged;
    try {
      staged = await window.span.stageScreenshot(await image.arrayBuffer());
      const current = latestWork.current;
      if (!staged || !current.canAttach || !current.canSendImages ||
        current.composerKey !== composerKey || scope !== work.timelineScope()) return;
      appendFiles(current, [{ ...staged, screenshot: true }]);
      staged = null;
      clearError();
    } catch (error) {
      if (scope === work.timelineScope()) report(error);
    } finally {
      if (staged) window.span.discardScreenshot(staged.path).catch(() => {});
      choosingFiles.current = false;
      setPasting(null);
    }
  }

  function insertTerminalSelection(selection) {
    const field = input.current;
    if (!field) return;
    const text = selection.replace(/\r\n?/g, '\n').replaceAll('\0', '�');
    const { read } = new TextEncoder().encodeInto(text, new Uint8Array(64 * 1024));
    const truncated = read < text.length;
    const cursor = field.selectionEnd;
    const before = cursor ? '\n\n' : '';
    field.setRangeText(before + '[终端选区]\n' + text.slice(0, read) +
      (truncated ? '\n…' : '') + '\n[/终端选区]\n', cursor, cursor, 'end');
    setDraft(field.value);
    field.focus({ preventScroll: true });
    setComposerFeedback({ scope: work.timelineScope(), text: truncated ? '已加入部分终端选区' : '已加入终端选区' });
  }

  function textareaKey(event) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      setSuggesting(false);
      closePanel({ restoreFocus: false });
      return;
    }
    if (suggestions.length && ['ArrowDown', 'ArrowUp', 'Tab'].includes(event.key)) {
      if (event.key === 'Tab' && event.shiftKey) return;
      event.preventDefault();
      if (event.key === 'Tab') {
        setDraft(suggestions[activeCommand].name + ' ');
        setCommandIndex(0);
      } else {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setCommandIndex(index => (index + step + suggestions.length) % suggestions.length);
      }
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (event.altKey && canQueue) {
        submit(draft, 'followUp');
        return;
      }
      if (activeCommand >= 0 && (activeCommand || !suggestions.some(({ name }) => name === draft))) {
        submit(suggestions[activeCommand].name);
      } else {
        submit();
      }
    }
  }

  const cwd = config?.cwd;
  const directorySeparator = directory.lastIndexOf('/');
  const directoryTitle = directory ? directory.slice(directorySeparator + 1) : directoryName(cwd);
  const directoryPath = directory && cwd ? windowsPath.test(cwd)
    ? `${cwd.replace(/[/\\]$/, '')}\\${directory.replaceAll('/', '\\')}`
    : `${cwd.replace(/\/$/, '')}/${directory}` : cwd;
  const parentDirectory = directory.slice(0, Math.max(0, directorySeparator));
  const parentDirectoryTitle = parentDirectory ? parentDirectory.slice(parentDirectory.lastIndexOf('/') + 1) : directoryName(cwd);
  const visibleFile = preview?.parked ? null : activeCanvas ?? preview;
  const currentWorkspaceFile = visibleFile?.root === cwd ? visibleFile?.path : undefined;
  const previewPath = activeCanvas?.name || preview?.path;
  const previewSeparator = previewPath?.lastIndexOf('/') ?? -1;
  const previewName = previewPath?.slice(previewSeparator + 1);
  const previewDirectory = previewSeparator >= 0 ? previewPath.slice(0, previewSeparator) : null;
  const previewDirectorySplit = Math.max(0, previewDirectory?.lastIndexOf('/') ?? 0);
  const editablePreview = preview?.root && (preview.kind === 'markdown' || preview.kind === 'text');
  const host = config?.ssh || '本机';
  const backendName = agentBackends.find(item => item.id === config?.backend)?.label ?? 'Codex';
  const workspace = directoryName(session?.cwd) || (config?.ssh ? host : directoryName(cwd)) || '工作区';
  const name = sessionTitle(session);
  const branch = session?.branch;
  const workspaceHint = [session?.cwd || cwd, branch && `Git 分支 · ${branch}`].filter(Boolean).join('\n');
  const previewToggleLabel = preview?.parked ? '继续预览' : '返回会话';
  const connectionLabel = connectionLabels[connection];
  const feedback = composerFeedback && composerFeedback.scope === work.timelineScope() ? composerFeedback.text : undefined;
  const composerStatus = connection !== 'ready' ? connectionLabel : interaction ? '' :
    work.stopping ? '正在停止…' : pastingScreenshot ? '正在添加截图' :
      feedback ?? (running && !showReasoning ? '正在处理' : '');
  const reasoningFeedback = showReasoning && composerStatus === feedback ? feedback : undefined;
  const archiveLabel = work.archived ? '查看会话' : '已归档';
  const connectionError = connection === 'offline' && error;
  const sessionActions = refKey && (api?.sessions.rename || api?.sessions.fork || api?.sessions.archive);
  const conversationPanel = accountPanel ? null : panel;
  const hasJumpSlot = rows.length > 0;
  const showConversationJump = showLatest && !readingOverlay && !suggestions.length &&
    (!conversationPanel || conversationPanel.kind === 'reasoning' || conversationPanel.kind === 'goal');
  const returnToLatest = () => {
    jumpToLatest.current = true;
    setShowLatest(false);
    if (reasoningOpen) closePanel({ restoreFocus: false });
  };

  async function archiveFromTitle() {
    if (!await work.archive()) return;
    closePanel({ restoreFocus: false });
    if (readingOverlay || preview?.attachment) dismissPreview(archiveTrigger.current ? null : 'composer');
    if (archiveTrigger.current) archiveTrigger.current.focus();
    else if (!readingOverlay && !preview?.attachment) input.current?.focus();
  }

  return <div className={`workbench${sidebarOpen ? '' : ' sidebar-collapsed'}`}
    data-side-preview={Boolean(preview && !preview.parked && !previewExpanded) || undefined}
    data-compact-sidebar={compactSidebar || undefined} onKeyDown={sidebarOverlayOpen ? event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      closeSidebarOverlay();
    } : undefined}>
    <header className="topbar">
      <div className="brand">
        <img src="./span.svg" alt="" /><strong>Span</strong>
        <button ref={sidebarToggle} className="icon-button sidebar-toggle" aria-label={sidebarOpen ? '收起侧栏' : '展开侧栏'}
          aria-expanded={sidebarOpen} aria-controls="workbench-sidebar" onClick={() => {
            if (sidebarOverlayOpen) {
              closeSidebarOverlay();
              return;
            }
            if (sidebarOpen && accountPanel) closePanel({ restoreFocus: false });
            setSidebarOpen(value => !value);
          }}>
          {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
        </button>
      </div>
      <div className="titlebar-content" inert={sidebarOverlayOpen}>
        <div className="titlebar-location">
          <div className="breadcrumb">
            <span className="breadcrumb-workspace" title={workspaceHint}>
              <Folder size={15} aria-hidden="true" /><span>{workspace}</span>
            </span>
            <span aria-hidden="true" className="breadcrumb-separator">/</span>
            {sessionActions ? <SessionActions key={refKey} title={name} workspaceHint={workspaceHint} archived={session.archived}
              disabled={loading || running || Boolean(interaction) || connection !== 'ready'}
              rename={api.sessions.rename && work.rename} fork={api.sessions.fork && forkConversation}
              archive={api.sessions.archive && archiveFromTitle} />
              : <strong title={[name, workspaceHint].filter(Boolean).join('\n')}>{name}</strong>}
          </div>
          {branch && <span className="branch" dir="auto" title={branch}>{branch}</span>}
        </div>
        {preview && (preview.parked || readingOverlay) && <button type="button" className="preview-toggle"
          aria-label={previewToggleLabel} aria-controls="file-preview"
          title={previewBlocked ? '处理请求后可继续预览' : previewToggleLabel}
          disabled={previewBlocked} onClick={togglePreview}>
          <PanelRight size={16} aria-hidden="true" /><span>{previewToggleLabel}</span>
        </button>}
        {config && !config.ssh && !previewBlocked && <button type="button" className="icon-button canvas-toggle" aria-label="打开画布"
          aria-controls="file-preview" aria-pressed={Boolean(previewTabId && !preview.parked)} title="打开画布" onClick={openCanvas}>
          <PanelsTopLeft size={16} aria-hidden="true" /><span>画布</span>
        </button>}
        <button ref={terminalToggle} className="icon-button terminal-toggle" aria-label="切换终端" aria-keyshortcuts="Control+Shift+J"
          title={`${terminalVisible ? '收起终端' : terminal === 'closed' ? '打开终端' : '展开终端'} (Ctrl+Shift+J)`}
          aria-controls={terminal === 'closed' ? undefined : 'workbench-terminal'}
          aria-pressed={terminalVisible} onClick={() => toggleTerminal()}><SquareTerminal size={16} /></button>
      </div>
    </header>
    <div className="layout">
      {sidebarOverlayOpen && <div className="sidebar-backdrop" aria-hidden="true" onClick={closeSidebarOverlay} />}
      {sidebarOpen && <Sidebar overlay={sidebarOverlayOpen}>
        <nav className="sidebar-actions" aria-label="会话操作">
          <button disabled={running || loading} onClick={newSession}><SquarePen size={16} />新会话<kbd>Ctrl+N</kbd></button>
          {tab === 'sessions' && searchOpen ? <div className="session-search" role="search" onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            closeSearch();
          }}>
            <Search size={16} aria-hidden="true" />
            <input ref={search} aria-label="搜索会话" aria-keyshortcuts="ArrowDown"
              placeholder="搜索会话…" title="按 ↓ 浏览匹配会话" defaultValue={query}
              onKeyDown={event => {
                if (event.key !== 'ArrowDown' || event.nativeEvent.isComposing ||
                  event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                if (catalog.current?.focusFirstResult()) event.preventDefault();
              }}
              onChange={event => { if (!event.nativeEvent.isComposing) setQuery(event.target.value); }}
              onCompositionEnd={event => setQuery(event.currentTarget.value)} />
            <button className="icon-button" type="button" aria-label="关闭搜索" title="关闭搜索"
              onClick={closeSearch}><X size={14} aria-hidden="true" /></button>
          </div> : <button ref={searchTrigger} type="button" aria-label="搜索" aria-keyshortcuts="Control+K"
            onClick={openSearch}><Search size={16} aria-hidden="true" />搜索<kbd>Ctrl+K</kbd></button>}
        </nav>
        {(tab === 'sessions' || (tab === 'files' && config?.ssh)) && <div className="section-heading"><strong>{tab === 'files' ? '文件' : work.archived ? '已归档' : '工作区'}</strong>
          {tab === 'sessions' && api?.sessions.archive && <button ref={archiveTrigger} className="archive-toggle" type="button"
            aria-label={archiveLabel} title={archiveLabel} disabled={connection !== 'ready'} onClick={() => work.list(!work.archived).catch(report)}>
            {work.archived ? <List size={15} aria-hidden="true" /> : <Archive size={15} aria-hidden="true" />}
            <span>{archiveLabel}</span>
          </button>}
          <button className="icon-button" aria-label="选择本地工作区" title="选择本地工作区"
            disabled={running || !config} onClick={chooseWorkspace}><FolderOpen size={16} /></button>
        </div>}
        {tab === 'sessions' && <SessionCatalog ref={catalog} sessions={sessions} project={config && (config.ssh || cwd || '工作区')}
          projectIdentity={windowsWorkspace && workspaceIdentity?.cwd === cwd ? workspaceIdentity.identity : undefined}
          remote={Boolean(config?.ssh)} scope={JSON.stringify([config?.backend, config?.ssh || cwd])}
          archived={work.archived} pending={work.catalogLoading} query={catalogQuery} selected={refKey}
          disabled={running || loading || connection !== 'ready'} more={Boolean(catalogSearch ? catalogSearch.cursor : work.sessionCursor)}
          searchResult={catalogSearch} open={openCatalogSession} loadMore={loadCatalogPage}
          returnToSearch={searchOpen ? focusSearch : undefined}
          scrollPosition={catalogQuery ? searchScroll : catalogScroll} />}
        {tab === 'hosts' && <form className="host-form" onSubmit={event => {
          event.preventDefault();
          if (config) applyConfig({ ...config, backend, ssh: target.trim(), cwd: connectionCwd || config.cwd });
        }}>
          <label>Agent 后端<select ref={backendControl} value={backend} onChange={event => setBackend(event.target.value)}>
            {agentBackends.filter(item => item.locations.includes(target.trim() ? 'ssh' : 'local')).map(item =>
              <option key={item.id} value={item.id}>{item.label}</option>)}
          </select></label>
          <label>SSH 目标<input value={target} placeholder="别名或 user@host" onChange={event => setTarget(event.target.value)} /></label>
          {!target.trim() && connectionCwd && <div className="host-workspace">
            <span>本地工作区</span>
            <button type="button" aria-label="选择本地工作区" title={connectionCwd} disabled={running}
              onClick={() => window.span.workspace(true).then(cwd => {
                if (cwd) setConnectionCwd(cwd);
              }).catch(report)}><FolderOpen size={15} /><span>{directoryName(connectionCwd)}</span></button>
          </div>}
          <button className="primary" disabled={running || !config}>连接{target.trim() ? ' SSH' : '本机'}</button>
        </form>}
        {tab === 'files' && (config?.ssh
          ? <div className="file-directory file-directory-status" ref={directoryLabel} tabIndex={-1}>仅支持预览本地文件</div>
          : <WorkspaceFiles ref={workspaceFiles} key={directoryPath} entries={entries} cwd={cwd} directory={directory} parent={parentDirectory}
            directoryTitle={directoryTitle} directoryPath={directoryPath} parentTitle={parentDirectoryTitle} labelRef={directoryLabel}
            returnFolder={returnFolder} scrollPosition={fileScroll}
            currentPath={currentWorkspaceFile}
            chooseWorkspace={running || !config ? undefined : openWorkspacePicker}
            openingFile={openingFile}
            openDirectory={openDirectory} openFile={sidebarOverlayOpen ? openOverlayFile : readPreview} />)}
        <div className="sidebar-footer">
          <nav className="sidebar-tools" aria-label="工作台面板">
            <button aria-label="会话" title="会话" aria-pressed={tab === 'sessions'} onClick={() => selectSidebarTab('sessions')}>
              <SquarePen size={16} aria-hidden="true" /><span className="sidebar-tool-label">会话</span></button>
            <button aria-label="文件" title="文件" aria-pressed={tab === 'files'} onClick={() => selectSidebarTab('files')}>
              <Folder size={16} aria-hidden="true" /><span className="sidebar-tool-label">文件</span></button>
            {connection === 'ready' && api?.accountQuota && <SidebarQuota provider={backendName} account={work.usage.account}
              refreshing={work.usageRefreshing} expanded={accountPanel} onSelect={onAgentMenuSelect} />}
          </nav>
          {accountPanel && <AgentPanel panel={panel} work={work} provider={backendName} onClose={closePanel} report={report} />}
        </div>
      </Sidebar>}
      <div ref={workspaceArea} className="workspace-area" style={splitLimits} inert={sidebarOverlayOpen}
        data-preview-overlay={previewOverlay || undefined}>
        <main className="main" inert={readingOverlay}
          onFocusCapture={event => { conversationFocus.current = new WeakRef(event.target); }}>
          <div className={`conversation${rows.length || session || loading ? '' : ' conversation-empty'}`}>
            <div className="transcript-area">
              <div className="transcript-viewport">
                {hasSession || loading || rows.length > 0 ?
                  <DeferredTranscript key={refKey} fallback={<div className="timeline" aria-busy="true" />}
                    viewKey={refKey} remembered={rememberedReading} remember={rememberReadingView}
                    rememberBeforePreviewResize={rememberBeforePreviewResize}
                    rows={rows} cursor={work.cursor} historyCursors={work.historyCursors} loadOlder={work.loadOlder} loading={loading}
                    liveReasoningItem={showReasoning ? liveReasoning.key : undefined} activeTurnId={run?.id} requests={work.requests}
                    hasJumpSlot={hasJumpSlot}
                    jumpToLatest={jumpToLatest} scroll={scroll} showLatest={showLatest} onScrollPosition={setShowLatest} openSession={openRef}
                    openArtifact={openArtifact} canPreviewArtifact={canPreviewArtifact} openImage={previewImage} openTrace={openTrace}
                    canOpenSession={!running && !loading && connection === 'ready'} />
                  : <div className="timeline" role="log" aria-label="会话记录" aria-live="off" data-testid="transcript" data-items={0} />}
              </div>
              {hasJumpSlot && <div className="transcript-jump-slot">
                {showConversationJump && <LatestMessageButton scroll={scroll} iconOnly className="transcript-jump"
                  running={running && !interaction && !work.stopping} onJump={returnToLatest} preservePointerFocus={input} />}
              </div>}
            </div>
            <div className="composer-wrap reading-column">
              {!rows.length && !session && !loading && !error && <div className="welcome"><h1>开始新会话</h1></div>}
              {error && <div className="error">
                <div className="error-message" role="alert">
                  {connectionError ? <>
                    <strong>无法连接到 {backendName}</strong><details><summary>技术详情</summary><p>{error}</p></details>
                  </> : error}
                </div>
                {connectionError && <>
                  <button type="button" className="retry" onClick={() => {
                    if (config) applyConfig({ ...config });
                  }}>重新连接</button>
                  <button type="button" className="retry" onClick={showConnection}>切换连接</button>
                </>}
                <button className="icon-button" type="button" aria-label="关闭错误提示" onClick={clearError}><X size={16} /></button>
              </div>}
              {loading && !rows.length && <div className="live" role="status"><i />{rememberedReading?.anchor ? '正在恢复阅读位置' : '正在加载会话'}</div>}
              <div className="composer-overlay-anchor" aria-hidden="true" />
              <div className="composer-overlay">
                <AgentPanel panel={conversationPanel} work={work} reasoning={reasoningDetails} reasoningArchived={reasoningArchived}
                  reasoningProgress={reasoningExpanded ? liveReasoning : undefined}
                  onClose={closePanel} onGoalAction={onGoalAction} report={report} openSession={openRef} openTrace={openTrace}
                  openArtifact={openArtifact} canPreviewArtifact={canPreviewArtifact} openImage={previewImage} />
                {suggestions.length > 0 && <div className="command-list popup-surface" id={commandListId} role="listbox" aria-label="会话命令">
                  {suggestions.map(({ name, title, Icon, description, detail }, index) => <button type="button" role="option" tabIndex={-1}
                    key={name} id={`${commandListId}-${index}`} ref={index === activeCommand ? commandSelection : undefined}
                    title={[title ?? name, detail ?? description, title && name].filter(Boolean).join(' · ')}
                    aria-selected={index === activeCommand} onMouseDown={event => event.preventDefault()}
                    onClick={() => submit(name)}>
                    {Icon ? <Icon size={15} aria-hidden="true" /> : <span className="command-icon" aria-hidden="true" />}
                    <span className="command-content">
                      {title && <code>{name}</code>}
                      <span className="command-description"><strong>{title ?? name}</strong><small>{detail ?? description}</small></span>
                    </span>
                  </button>)}
                </div>}
              </div>
              <Interactions requests={work.requests} respond={work.respond} item={interactionItem} host={host}
                focusTarget={interactionRegion} returnFocus={input} />
              {showReasoning && <ReasoningStrip turnId={liveReasoning.turnId} itemKey={liveReasoning.key}
                preview={liveReasoning.preview} completed={liveReasoning.final} feedback={reasoningFeedback}
                expanded={reasoningExpanded} hadFocus={reasoningHadFocus} toggle={onReasoningToggle} />}
              {goal && <GoalStrip ref={returnComposerFocus} objective={goal.objective} status={goal.status}
                activeWithoutTurn={api?.goal?.activeWithoutTurn}
                expanded={panel?.kind === 'goal'} toggle={onGoalToggle} />}
              <form className="composer" onSubmit={event => { event.preventDefault(); submit(); }}>
                {files.length > 0 && <ul className="composer-files" aria-label="待发送的附件">
                  {files.map(file => <li className="file-reference" key={file.path}>
                    <AttachmentReference file={file} onPreview={file.kind === 'image' ? previewImage
                      : canPreviewArtifact(file) ? openArtifact : undefined} />
                    <button type="button" className="attachment-remove" aria-label={'移除附件 · ' + file.name} onClick={() => {
                      edit(composerKey, draft, files.filter(other => other.path !== file.path));
                      if (file.screenshot) window.span.discardScreenshot(file.path).catch(report);
                      input.current?.focus();
                    }}><X size={13} /></button>
                  </li>)}
                </ul>}
                <ComposerInput input={input} value={draft}
                  placeholder={canSteer ? '追加指令…' : canQueue ? '排队跟进…' : session ? '继续这个会话…' : '描述要完成的任务…'}
                  commandsId={activeCommand >= 0 ? commandListId : undefined}
                  activeCommandId={activeCommand >= 0 ? `${commandListId}-${activeCommand}` : undefined}
                  suggest={setSuggesting} change={changeDraft} keyDown={onDraftKey} paste={onDraftPaste} />
                <div className="composer-bar">
                  {localFiles && <button type="button" className="icon-button composer-attach" aria-label="添加本机文件"
                    title={canSendImages ? '添加本机文件，也可在输入框粘贴截图' : '添加本机文件'}
                    disabled={!canAttach || pastingScreenshot} onClick={addFiles}><Paperclip size={16} /></button>}
                  {connection === 'ready' && <ComposerPermission api={api} options={work.options}
                    expanded={panel?.kind === 'permissions'} onSelect={onAgentMenuSelect} />}
                  <button type="button" className="composer-control connection" aria-label="主机" data-route={route || undefined}
                    aria-description="切换 Agent 与主机"
                    title={[backendName, host, connectionLabel, routeLabels[route], '切换 Agent 与主机'].filter(Boolean).join(' · ')}
                    onClick={showConnection}>
                    <Network className="connection-icon" size={16} aria-hidden="true" />
                    <i className={connection} /><span>{backendName} · {host}</span><ChevronDown className="connection-chevron" size={12} />
                  </button>
                  <span className="composer-status" role="status"
                    data-reasoning-feedback={reasoningFeedback ? '' : undefined}>{composerStatus}</span>
                  {connection === 'ready' && (api?.reportsContextUsage || contextUsed !== undefined || contextLimit !== undefined) &&
                    <ComposerContext usedPercent={contextUsedPercent} expanded={panel?.usageScope === 'context'} onSelect={onAgentMenuSelect} />}
                  {connection === 'ready' && <ComposerRuntime models={work.models}
                    options={work.options} expanded={panel?.kind === 'compute'} onSelect={onAgentMenuSelect} />}
                  {connection === 'ready' && <AgentMenu api={api} hasGoal={Boolean(goal)} models={work.models}
                    modelId={work.options.model} modeId={work.options.mode} onSelect={onAgentMenuSelect} />}
                  <div className="composer-actions">
                    {running && api?.turns.stop && <button ref={returnComposerFocus} type="button" className="send stop" aria-label="停止"
                      aria-disabled={work.stopping || undefined} disabled={!run.id} title={work.stopping ? '正在停止…' : undefined}
                      onClick={() => work.stop().catch(report)}><Square size={13} fill="currentColor" /></button>}
                    {(!running || ((canSteer || canQueue) && canSendDraft)) && <button className="send" type="submit" aria-label={running ? canSteer ? '追加' : '排队' : '发送'}
                      title={canSteer && canQueue ? 'Enter 追加，Alt+Enter 排队' : undefined}
                      disabled={!canSendDraft || connection !== 'ready' || loading || pastingScreenshot}><ArrowUp size={16} /></button>}
                  </div>
                </div>
              </form>
            </div>
          </div>
          {terminal !== 'closed' && config && <Suspense fallback={<div id="workbench-terminal" className="terminal-panel"
            hidden={terminal === 'collapsed'}>正在打开终端…</div>}>
            <TerminalPanel workspace={config.cwd} ssh={config.ssh} renderer={config.terminalRenderer}
              windowsPty={config.windowsPty}
              collapsed={terminal === 'collapsed'} covered={readingOverlay} focusRequest={terminalFocusRequest}
              reserveConversation={Boolean(interaction)} onInsertSelection={onTerminalSelection} onClose={closeTerminal} />
          </Suspense>}
        </main>
        {preview && <aside className="preview" id="file-preview" aria-label="文件预览" hidden={preview.parked} ref={previewRegion}
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              closePreview();
            }
          }}>
          {!preview.parked && <PreviewGrip hidden={previewOverlay} />}
          <header className={workspaceCanvases.length ? 'preview-tab-header' : undefined}>
            {workspaceCanvases.length ? <CanvasTabs tabs={workspaceCanvases} active={previewTabId}
              previewName={previewName} previewPath={previewPath} previewRoot={preview.root} select={selectCanvasTab}
              openingTab={preview.kind !== 'loading' ? openingFile?.pinned : undefined} /> : <>
              <WorkspaceFileIcon path={previewPath ?? ''} kind={preview.kind} size={16} />
              <div className="preview-location">
                <strong><FileReferenceName name={previewName || '未命名画布'} path={previewPath ?? ''} preserveExtension="short" /></strong>
                {previewDirectory && <span className="preview-directory" title={previewDirectory}>
                  {previewDirectorySplit > 0 && <span>{previewDirectory.slice(0, previewDirectorySplit)}</span>}
                  <span>{previewDirectory.slice(previewDirectorySplit)}</span>
                </span>}
              </div>
            </>}
            <div className="preview-actions">
              {workspaceCanvases.length > 0 && <button type="button" className="icon-button" aria-label="新建画布"
                title="新建画布" onClick={() => editCanvas()}><Plus size={15} aria-hidden="true" /></button>}
              {preview.root && !preview.pinnedId && <button type="button" className="icon-button preview-pin" aria-label="固定预览"
                title="固定预览" onClick={pinPreview}><Pin size={15} aria-hidden="true" /></button>}
              {editablePreview && <button type="button" className="icon-button preview-edit" aria-label="在画布中编辑"
                title="在画布中编辑" onClick={() => editCanvas(preview)}><Pencil size={15} /></button>}
              {preview.kind === 'text' && <TextWrapButton wrap={wrapCode} onToggle={toggleCodeWrap} />}
              {!compactWorkspace && <button type="button" className="icon-button"
                aria-label={previewExpanded ? '恢复并排' : '展开预览'} title={previewExpanded ? '恢复并排' : '展开预览'}
                disabled={Boolean(interaction) && !previewExpanded} onClick={() => {
                  rememberBeforePreviewResize.current?.();
                  setPreviewExpanded(value => !value);
                }}>
                {previewExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
              </button>}
              <button type="button" className="icon-button preview-close" aria-label={activeCanvas ? '关闭画布' : '关闭预览'}
                title={activeCanvas ? '关闭画布' : '关闭预览'} onClick={() => closePreview()}><X size={16} /></button>
            </div>
          </header>
          <div className="preview-content" key={preview.scope} ref={documentScroll ? undefined : previewReader}
            data-kind={preview.kind} data-pinned-reading-tab={pinnedTextTab} tabIndex={documentScroll ? -1 : 0}
            data-image-scale={imageScale} data-wrap={wrapCode || undefined}
            onScroll={documentScroll ? undefined : rememberPreviewScroll} onCopy={wrapCode ? copyWrappedCode : undefined}>
            {activeCanvas ? <CanvasEditor tab={activeCanvas} position={canvas.position(activeCanvas.id)}
              update={canvas.update} save={canvas.save} parked={Boolean(preview.parked)}
              cancelClose={closingCanvas ? () => canvas.setClosePrompt(null) : undefined}
              discard={closingCanvas ? () => closePreview(true) : undefined} />
              : preview.kind === 'loading' ? <p className="preview-resuming" role="status">正在打开文件…</p>
              : preview.kind === 'image' ? preview.imageError ? <p role="status">无法显示这张图片。</p>
              : !preview.parked && <PreviewImage name={preview.path} blob={preview.blob} scale={imageScale}
                onLoad={onPreviewImageLoad} onError={onPreviewImageError} />
              : preview.kind === 'markdown' ? <FileMarkdown text={preview.data} parked={Boolean(preview.parked)}
                preserveSelection={preview.preserveSelection} onBodyReady={restorePreviewBodyPosition} />
              : documentKinds.has(preview.kind) ? !preview.parked && <Suspense fallback={<p role="status">正在打开文档…</p>}>
                {preview.kind === 'pdf' ? <PdfPreview data={preview.data} view={preview.view ?? initialDocumentView} update={updateDocumentView}
                  scroll={previewReader} pinnedTab={documentTab} onReady={restoreDocumentPosition} />
                  : preview.kind === 'docx' ? <WordPreview data={preview.data} onReady={restoreDocumentPosition}
                    restoreThrough={preview.position?.top ? preview.position.anchor?.index ?? Infinity : -1} />
                  : <ExcelPreview data={preview.data} view={preview.view ?? initialDocumentView} update={updateDocumentView}
                    onReady={restoreDocumentPosition} scroll={previewReader} pinnedTab={documentTab} onScroll={rememberPreviewScroll} />}
              </Suspense> : <TextFile path={preview.path} text={preview.data} wrap={wrapCode} onReady={restorePreviewBodyPosition} />}
          </div>
          {preview.kind === 'image' && preview.blob && <footer className="image-preview-tools">
            <span title="原始像素尺寸">{preview.imageDimensions && `${preview.imageDimensions} px`}</span>
            <select aria-label="图片缩放" value={imageScale ?? ''} disabled={!preview.imageDimensions}
              onChange={event => changeImageScale(Number(event.target.value) || undefined)}>
              <option value="">适合窗口</option>
              {imageScales.map(scale => <option key={scale} value={scale}>{scale}%{scale === 100 ? ' · 原始尺寸' : ''}</option>)}
            </select>
          </footer>}
        </aside>}
      </div>
    </div>
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);
