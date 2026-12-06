/** Span's renderer protocol. Adapters own transport, storage and vendor-specific payloads. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type AgentLocation = { kind: 'local' } | { kind: 'ssh'; host: string };
export type SessionRef = { backend: string; location: AgentLocation; id: string };
export type Page<T> = { items: T[]; cursor: string | null };
export type Session = {
  ref: SessionRef; title?: string; preview?: string; cwd?: string; branch?: string;
  parent?: SessionRef; updatedAt?: number; archived?: boolean; pinned?: boolean;
};
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export type Run = { id: string; status: RunStatus; error?: string; durationMs?: number };
export type AgentTranscript = {
  rows: TimelineItem[]; run?: Run; cursor?: string | null; loadOlder?: () => void; loading?: boolean; error?: string;
};
export type Choice = { id: string; label: string; description?: string };
export type Input =
  | { kind: 'text'; text: string }
  | { kind: 'image'; url?: string; path?: string }
  | { kind: 'file' | 'skill' | 'mention'; path: string; name: string };
export type Artifact = {
  id: string; name: string; path?: string; url?: string; mime?: string;
  kind: 'file' | 'image' | 'link' | 'diff';
  reference?: boolean;
};
export type Model = Choice & {
  isDefault?: boolean; inputs: Input['kind'][]; efforts: Choice[]; defaultEffort?: string;
  tiers: Choice[]; defaultTier?: string;
};
export type RunOptions = { model?: string; effort?: string; tier?: string; mode?: string; permissions?: string };
export type Turn = { id: string; run: Run; rows: TimelineItem[] };
export type OpenSession = { session: Session; options?: RunOptions; models?: Model[]; history?: Page<Turn> };
export type Goal = {
  objective: string; status: 'active' | 'paused' | 'complete' | 'blocked' | 'waiting' | 'limited' | 'unknown';
  budget?: number; tokens?: number; seconds?: number; reason?: string;
};
export type GoalAction =
  | { kind: 'set'; objective: string; budget?: number }
  | { kind: 'edit'; objective: string; budget: number | null }
  | { kind: 'pause' | 'resume' | 'clear' };
type TokenCounts = { total?: number; input?: number; output?: number; cached?: number; cacheWrite?: number; reasoning?: number };
/** Each provided field replaces its group. Omitted fields leave their groups unchanged. */
export type Usage = {
  tokens?: TokenCounts & { contextUsed?: number; contextLimit?: number };
  /** Latest backend-reported counts when the adapter has no session token totals. */
  recentTokens?: TokenCounts;
  /** Account-wide limits for the active Agent connection. */
  account?: AccountQuota;
  cost?: { amount: number; currency: string };
};
export type AccountLimit = {
  id: string; label: string; used: number; windowMinutes?: number; resetsAt?: number;
  /** Provider labels model- or workspace-specific windows that do not summarize the plan. */
  scope?: 'specific';
};
export type AccountQuota = { plan?: string; limits: AccountLimit[] };
export type Checkpoint = { id: string; label: string; turnId?: string; createdAt?: number };
export type AgentStatus = 'pending' | 'running' | 'idle' | 'blocked' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type AgentMember = {
  id: string; name?: string; role?: string; status?: AgentStatus; detail?: string;
  session?: SessionRef; parent?: SessionRef; teamId?: string; model?: string;
  /** The adapter exposes this child transcript through its owning conversation. */
  attachedTranscript?: boolean;
};
export type TeamTask = {
  id: string; title: string; detail?: string; status: AgentStatus; assigneeId?: string;
  dependsOn?: string[]; blockedBy?: string[];
};
export type Team = {
  id: string; name: string; description?: string; status?: 'active' | 'closed' | 'orphaned';
  members: AgentMember[]; tasks?: TeamTask[];
};
export type TeamAction =
  | { kind: 'create'; name: string }
  | { kind: 'assign'; teamId: string; taskId: string; memberId: string }
  | { kind: 'completeTask'; teamId: string; taskId: string }
  | { kind: 'close'; teamId: string };
export type DelegationAction =
  | { kind: 'start'; prompt: string; agent?: string; teamId?: string }
  | { kind: 'message'; memberId: string; text: string }
  | { kind: 'cancel'; memberId: string };
export type PlanStep = { text: string; status: 'pending' | 'running' | 'completed' };
export type ToolTarget = { kind: 'path'; path: string };
type ItemBase = { id: string; turnId: string; status?: AgentStatus; depth?: number; actor?: AgentMember };
export type TimelineItem = ItemBase & (
  | { kind: 'user'; clientId?: string; text: string; attachments?: Artifact[] }
  | { kind: 'message'; text: string; phase?: 'commentary' | 'partial' | 'final' }
  | { kind: 'reasoning'; sections: string[] }
  | { kind: 'plan'; text?: string; steps?: PlanStep[] }
  | { kind: 'command'; command?: string; cwd?: string; text?: string; exitCode?: number }
  | { kind: 'patch'; files: { path: string; action?: string; diff?: string }[]; text?: string }
  | { kind: 'tool'; name: string; source?: string; target?: ToolTarget; query?: string; progress?: string; text?: string; errorMessage?: string }
  | { kind: 'delegation'; action: string; members: AgentMember[]; text?: string }
  | { kind: 'search'; query: string; url?: string; text?: string }
  | { kind: 'artifact'; artifacts: Artifact[]; purpose?: 'viewed'; text?: string }
  | { kind: 'notice'; title: string; text?: string }
);
export type ItemDelta = { id: string; turnId: string } & (
  | { kind: 'reasoning'; section: number; text: string }
  | { kind: 'message' | 'plan' | 'command' | 'patch'; text: string }
);
export type InteractionField = {
  id: string; label: string; description?: string; secret?: boolean; multiline?: boolean; prefill?: string;
  options?: Choice[]; allowOther?: boolean; required?: boolean;
};
export type Interaction = {
  id: string; title: string; detail?: string; turnId?: string; itemId?: string; cancel?: boolean;
  scope?: 'connection'; actor?: AgentMember;
} & (
  | { kind: 'approval'; choices: (Choice & { effect?: 'allow' | 'deny'; remember?: boolean })[];
      operation?: { kind: 'command' | 'files' | 'network' | 'permissions'; command?: string; cwd?: string;
        target?: string; protocol?: string; root?: string; permissions?: Json } }
  | { kind: 'input'; fields: InteractionField[] }
);
export type InteractionReply = { choice: string } | { values: Record<string, string> } | { cancelled: true };
export type ExtensionKind = 'tool' | 'mcp' | 'skill' | 'plugin' | 'connector';
export type Extension = Choice & { status?: string; enabled?: boolean; source?: string } & (
  | { kind: 'mcp'; tools?: string[]; toolError?: string;
      authentication?: 'unknown' | 'unsupported' | 'required' | 'token' | 'oauth';
      connection?: 'idle' | 'connecting' | 'ready' | 'auth-required' | 'failed' | 'cancelled' | 'disabled' }
  | { kind: 'skill'; name: string; path?: string; scope?: 'workspace' | 'user' | 'system' | 'managed' | 'temporary' }
  | { kind: Exclude<ExtensionKind, 'mcp' | 'skill'> }
);
export type ExtensionAction = 'enable' | 'disable' | 'install' | 'uninstall' | 'authorize' | 'refresh';
export type WorkspaceDiff = { patch: string; untracked: string[]; mayBeTruncated: boolean };
export type Event =
  | { kind: 'connection'; route: 'shared' | 'stdio' | 'fixture' | 'remote' }
  | { kind: 'disconnected'; error?: string }
  | { kind: 'connectionInteraction'; request: Interaction }
  | { kind: 'connectionInteractionResolved'; id: string }
  | { kind: 'quota'; quota: AccountQuota }
  | ({ session: SessionRef } & (
      | { kind: 'item'; item: TimelineItem; final: boolean }
      | { kind: 'delta'; delta: ItemDelta }
      | { kind: 'run'; run: Run }
      | { kind: 'goal'; goal: Goal | null }
      | { kind: 'usage'; usage: Usage }
      | { kind: 'models'; models: Model[] }
      | { kind: 'interaction'; request: Interaction }
      | { kind: 'interactionResolved'; id: string }
      | { kind: 'session'; info: Partial<Session> }
      | { kind: 'team'; team: Team }
      | { kind: 'member'; member: AgentMember }
      | { kind: 'queuedInput'; clientId: string; delivery: 'steer' | 'followUp'; state: 'queued' | 'delivered' | 'cancelled' }
      | { kind: 'extension'; name: `${string}:${string}`; data: Json }
    ));
export type AdapterContext = {
  generation: number; cwd: string; location: AgentLocation;
  onEvent(event: Event): void;
};
export type AdapterDefinition = {
  id: string; label: string; locations: AgentLocation['kind'][];
} & (
  | { create(context: AdapterContext): AgentAdapter; load?: never }
  | { create?: never; load(): Promise<(context: AdapterContext) => AgentAdapter> }
);

/** Only advertised operations are exposed by the UI. Cursors and IDs are opaque. */
export interface AgentAdapter {
  open(): Promise<void>;
  close(): void;
  localFileReferences?: boolean;
  localImageInputs?: boolean;
  /** Models come from the active session and are cleared when leaving it. */
  sessionModels?: boolean;
  sessions: {
    /** A saved reference can resume independently of the catalog. */
    resumeWithoutCatalog?: boolean;
    list(options: { cursor?: string; archived?: boolean }): Promise<Page<Session>>;
    listPinned?(): Promise<Session[]>;
    search?(options: { query: string; cursor?: string; archived?: boolean }): Promise<Page<Session>>;
    start(options: { cwd?: string }): Promise<OpenSession>;
    resume(ref: SessionRef, limit: number): Promise<OpenSession>;
    history(ref: SessionRef, options: { cursor?: string; limit: number }): Promise<Page<Turn>>;
    /** Start independent reads and project only pages consumed in cursor order. */
    prefetchHistory?(ref: SessionRef, options: { cursors: string[]; limit: number }):
      (cursor: string) => Promise<Page<Turn> | undefined>;
    release?(ref: SessionRef): Promise<void>;
    fork?(ref: SessionRef, from?: { turnId?: string; checkpointId?: string }): Promise<OpenSession>;
    checkpoints?(ref: SessionRef): Promise<Checkpoint[]>;
    rewind?(ref: SessionRef, checkpointId: string, mode: 'messages' | 'files' | 'both'): Promise<OpenSession>;
    rename?(ref: SessionRef, title: string): Promise<void>;
    archive?(ref: SessionRef, archived: boolean): Promise<void>;
    pin?(ref: SessionRef, pinned: boolean): Promise<void>;
    delete?(ref: SessionRef): Promise<void>;
    feedback?(ref: SessionRef, reason: string): Promise<void>;
  };
  turns: {
    start(ref: SessionRef, input: Input[], options: RunOptions, clientId: string): Promise<Run>;
    stop?(ref: SessionRef, runId: string): Promise<void>;
    steer?(ref: SessionRef, runId: string, input: Input[], clientId: string): Promise<void>;
    followUp?(ref: SessionRef, input: Input[], clientId: string): Promise<void>;
    compact?(ref: SessionRef): Promise<void>;
    review?(ref: SessionRef, target: { kind: 'worktree' } | { kind: 'branch' | 'commit' | 'custom'; value: string }): Promise<Run>;
  };
  models?(): Promise<Model[]>;
  modes?: Choice[];
  permissions?: Choice[];
  goal?: {
    actions?: GoalAction['kind'][];
    /** An active objective remains enabled between turns. */
    activeWithoutTurn?: boolean;
    budget?: boolean;
    startsOnSave?: boolean;
    canRestart?: boolean;
    objectiveLimit?: number;
    read(ref: SessionRef): Promise<Goal | null>;
    update(ref: SessionRef, action: GoalAction, options?: RunOptions): Promise<Goal | null>;
  };
  /** The backend reports session context measurements even when the active session has none yet. */
  reportsContextUsage?: boolean;
  /** Account limits may arrive by quota events, from a snapshot reader, or both. */
  accountQuota?: { read?(): Promise<AccountQuota> };
  usage?(ref?: SessionRef): Promise<Usage>;
  interactions?: { respond(id: string, reply: InteractionReply): Promise<void> };
  delegation?: {
    observe: boolean;
    actions?: DelegationAction['kind'][];
    teamActions?: TeamAction['kind'][];
    /** Complete lists for the session. Events received during a request take precedence. */
    members?(ref: SessionRef): Promise<AgentMember[]>;
    watchTranscript?(ref: SessionRef, memberId: string, listener: (view: AgentTranscript) => void): () => void;
    /** The member's conversation can also be opened for direct interaction. */
    resumeMemberSession?: boolean;
    /** A cancelled observation may return no snapshot. */
    teams?(ref: SessionRef): Promise<Team[] | undefined>;
    /** Optional refresh cadence while a visible roster is observing an active team or turn. */
    teamRefreshMs?: number;
    /** End a roster observation when the view closes or is hidden. */
    releaseTeamView?(ref: SessionRef): void;
    act?(ref: SessionRef, action: DelegationAction): Promise<AgentMember | void>;
    manageTeam?(ref: SessionRef, action: TeamAction): Promise<Team | void>;
  };
  extensions?: {
    kinds: ExtensionKind[];
    list(kind: ExtensionKind, ref: SessionRef | null, options?: { cursor?: string; cwd?: string }): Promise<Page<Extension>>;
    act?(kind: ExtensionKind, ref: SessionRef, id: string, action: ExtensionAction): Promise<void>;
  };
  repository?: { diff(cwd: string): Promise<WorkspaceDiff> };
  artifacts?: {
    list?(ref: SessionRef, cursor?: string): Promise<Page<Artifact>>;
    read?(ref: SessionRef, artifact: Artifact): Promise<{ mime: string; text?: string; base64?: string }>;
  };
  commands?: Choice[];
  execute?(name: `${string}:${string}`, ref: SessionRef | null, argument: string): Promise<{ title: string; text: string }>;
}

declare global {
  interface Window {
    span: {
      request(method: string, params?: Record<string, unknown>): Promise<any>;
      workspace(choose?: boolean): Promise<any>;
      chooseFiles(): Promise<{ path: string; name: string }[]>;
      stageScreenshot(bytes: ArrayBuffer): Promise<{ path: string; name: string } | null>;
      discardScreenshot(path: string): Promise<void>;
      retainScreenshots(paths: string[]): void;
      previewImage(path: string): Promise<{ kind: 'image'; mime: string; data: string } | null>;
      previewImage(path: string, scope: number): Promise<{ kind: 'image'; mime: string; data: Uint8Array | string } | null | undefined>;
      openLink(url: string): Promise<void>;
      onWindowHidden?(listener: (hidden: boolean) => void): () => void;
      onEvent(listener: (packet: { event: string; generation?: number; data: any }) => void,
        subscription?: { events?: string[]; generation?: number }): () => void;
    };
  }
}
