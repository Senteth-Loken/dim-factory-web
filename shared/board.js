// DIM factory board — an AHP extension channel (`dim-board:/<projectId>`).
//
// Like every AHP channel, the board is an immutable state tree mutated only by
// a pure, deterministic reducer. The same reducer runs in the daemon (the
// authority) and in every UI (for write-ahead / optimistic updates), so all
// interfaces converge on identical state by replaying actions in serverSeq
// order. Reducers never read the clock: timestamps travel inside actions.

export const BOARD_PROTOCOL_VERSION = '1.0.0';

export const COLUMNS = Object.freeze([
  { id: 'backlog', title: 'Backlog' },
  { id: 'ready', title: 'Ready' },
  { id: 'doing', title: 'In progress' },
  { id: 'review', title: 'Review' },
  { id: 'qa', title: 'QA' },
  { id: 'done', title: 'Done' },
]);
export const COLUMN_IDS = Object.freeze(COLUMNS.map((c) => c.id));

export const STAGES = Object.freeze([
  { id: 'intake', title: 'Intake', role: 'foreman' },
  { id: 'discovery', title: 'Discovery', role: 'pm' },
  { id: 'design', title: 'Design', role: 'architect' },
  { id: 'planning', title: 'Planning', role: 'planner' },
  { id: 'build', title: 'Build', role: 'engineer' },
  { id: 'release', title: 'Release', role: 'release' },
  { id: 'shipped', title: 'Shipped', role: 'foreman' },
]);
export const STAGE_IDS = Object.freeze(STAGES.map((s) => s.id));

export const ROLES = Object.freeze({
  foreman: { title: 'Foreman', short: 'FM', hue: 200, blurb: 'Talks to humans, keeps the line moving' },
  pm: { title: 'Product Manager', short: 'PM', hue: 280, blurb: 'Turns the idea into a crisp PRD' },
  architect: { title: 'Architect', short: 'AR', hue: 32, blurb: 'Chooses the stack and scaffolds the repo' },
  planner: { title: 'Planner', short: 'PL', hue: 160, blurb: 'Slices the PRD into buildable cards' },
  engineer: { title: 'Engineer', short: 'EN', hue: 210, blurb: 'Implements cards, writes tests, commits' },
  reviewer: { title: 'Reviewer', short: 'RV', hue: 340, blurb: 'Reviews every diff before it moves on' },
  qa: { title: 'QA', short: 'QA', hue: 95, blurb: 'Runs the suite and verifies acceptance criteria' },
  release: { title: 'Release Engineer', short: 'RE', hue: 48, blurb: 'Docs, changelog, version tag' },
});

export const AUTONOMY = Object.freeze({
  dark: { title: 'Dark', blurb: 'Lights-out. No human gates; the factory ships on its own.', gates: [] },
  dim: { title: 'Dim', blurb: 'Almost dark. One human gate: approve the spec. Everything else is autonomous.', gates: ['discovery'] },
  lit: { title: 'Lit', blurb: 'Supervised. Approve the spec, architecture, plan and release.', gates: ['discovery', 'design', 'planning', 'release'] },
});

export const BoardActionType = Object.freeze({
  CardAdded: 'board/cardAdded',
  CardUpdated: 'board/cardUpdated',
  CardMoved: 'board/cardMoved',
  CardRemoved: 'board/cardRemoved',
  CommentAdded: 'board/commentAdded',
  ProgressSet: 'board/progressSet',
  ChecklistSet: 'board/checklistSet',
  StageChanged: 'board/stageChanged',
  StatusChanged: 'board/statusChanged',
  AgentSet: 'board/agentSet',
  AgentRemoved: 'board/agentRemoved',
  GateSet: 'board/gateSet',
  TimelineAppended: 'board/timelineAppended',
  ArtifactSet: 'board/artifactSet',
  MetricsAdded: 'board/metricsAdded',
  ConfigChanged: 'board/configChanged',
  TitleChanged: 'board/titleChanged',
  IdeaChanged: 'board/ideaChanged',
});

const T = BoardActionType;

/** Actions a UI/client may dispatch. Everything else is host-only. */
export const BOARD_CLIENT_DISPATCHABLE = Object.freeze(new Set([
  T.CardAdded, T.CardUpdated, T.CardMoved, T.CardRemoved, T.CommentAdded, T.ConfigChanged, T.TitleChanged,
]));

export function isBoardClientDispatchable(action) {
  return BOARD_CLIENT_DISPATCHABLE.has(action?.type);
}

export const TIMELINE_LIMIT = 400;

export function createBoardState({ resource, projectId, title, idea, dir, session, factoryChat, config, createdAt }) {
  return {
    resource,
    projectId,
    title: title || 'Untitled product',
    idea: idea || '',
    dir,
    session,
    factoryChat,
    createdAt,
    modifiedAt: createdAt,
    stage: 'intake',
    status: 'running', // running | waiting | paused | failed | shipped
    statusReason: undefined,
    stages: STAGES.map((s) => ({ id: s.id, title: s.title, status: s.id === 'intake' ? 'active' : 'pending', startedAt: s.id === 'intake' ? createdAt : undefined, endedAt: undefined })),
    columns: COLUMNS.map((c) => ({ ...c })),
    cards: {},
    order: Object.fromEntries(COLUMN_IDS.map((id) => [id, []])),
    nextNumber: 1,
    agents: {},
    gates: [],
    timeline: [],
    artifacts: [],
    metrics: { inputTokens: 0, outputTokens: 0, costUsd: 0, agentRuns: 0, toolCalls: 0, testRuns: 0, testPasses: 0, testFailures: 0, commits: 0, reviewRounds: 0 },
    config: { autonomy: 'dim', engine: 'auto', gateTimeoutMinutes: 15, maxReviewLoops: 2, paused: false, ...(config || {}) },
    version: 0,
  };
}

function touch(state, at) {
  return at ? { ...state, modifiedAt: at, version: state.version + 1 } : { ...state, version: state.version + 1 };
}

function withCard(state, cardId, fn, at) {
  const card = state.cards[cardId];
  if (!card) return state;
  const next = fn(card);
  if (next === card) return state;
  return touch({ ...state, cards: { ...state.cards, [cardId]: { ...next, updatedAt: at ?? next.updatedAt } } }, at);
}

function removeFromOrder(order, cardId) {
  const out = {};
  for (const [col, ids] of Object.entries(order)) out[col] = ids.includes(cardId) ? ids.filter((x) => x !== cardId) : ids;
  return out;
}

function insertAt(list, id, index) {
  const copy = list.slice();
  const i = typeof index === 'number' && index >= 0 && index <= copy.length ? index : copy.length;
  copy.splice(i, 0, id);
  return copy;
}

function clampProgress(p) {
  const n = Number(p);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * Pure reducer: (BoardState, BoardAction) → BoardState.
 * @param {ReturnType<typeof createBoardState>} state
 * @param {{type: string, [k: string]: any}} action
 * @param {(msg: string) => void} [log]
 */
export function boardReducer(state, action, log) {
  switch (action.type) {
    case T.CardAdded: {
      const c = action.card;
      if (!c || !c.id || state.cards[c.id]) return state;
      const column = COLUMN_IDS.includes(c.column) ? c.column : 'backlog';
      const number = state.nextNumber;
      const card = {
        id: c.id,
        number,
        kind: c.kind || 'task', // phase | task | bug | feature
        stage: c.stage,
        title: String(c.title || `Card ${number}`).slice(0, 200),
        description: String(c.description || '').slice(0, 8000),
        acceptance: Array.isArray(c.acceptance) ? c.acceptance.map(String).slice(0, 30) : [],
        deps: Array.isArray(c.deps) ? c.deps.map(Number).filter(Number.isFinite) : [],
        labels: Array.isArray(c.labels) ? c.labels.map(String).slice(0, 10) : [],
        estimate: c.estimate,
        column,
        progress: clampProgress(c.progress ?? 0),
        note: c.note,
        checklist: Array.isArray(c.checklist) ? c.checklist : [],
        comments: [],
        assignee: undefined,
        attempts: 0,
        blocked: false,
        createdBy: c.createdBy || 'unknown',
        createdAt: action.at,
        updatedAt: action.at,
      };
      return touch({
        ...state,
        nextNumber: number + 1,
        cards: { ...state.cards, [card.id]: card },
        order: { ...state.order, [column]: insertAt(state.order[column] || [], card.id, action.index) },
      }, action.at);
    }
    case T.CardUpdated: {
      const allowed = ['title', 'description', 'acceptance', 'deps', 'labels', 'estimate', 'assignee', 'attempts', 'blocked', 'note', 'kind', 'baseCommit', 'headCommit', 'lastVerdict', 'chats', 'feedback', 'reviewRounds', 'qaRounds', 'evidence'];
      return withCard(state, action.cardId, (card) => {
        const changes = {};
        for (const k of allowed) if (action.changes && k in action.changes) changes[k] = action.changes[k];
        if (Object.keys(changes).length === 0) return card;
        return { ...card, ...changes };
      }, action.at);
    }
    case T.CardMoved: {
      const card = state.cards[action.cardId];
      if (!card || !COLUMN_IDS.includes(action.column)) return state;
      const order = removeFromOrder(state.order, card.id);
      order[action.column] = insertAt(order[action.column] || [], card.id, action.index);
      const progress = action.column === 'done' ? 100 : card.progress;
      return touch({
        ...state,
        order,
        cards: { ...state.cards, [card.id]: { ...card, column: action.column, progress, updatedAt: action.at, movedBy: action.by } },
      }, action.at);
    }
    case T.CardRemoved: {
      if (!state.cards[action.cardId]) return state;
      const { [action.cardId]: _gone, ...cards } = state.cards;
      return touch({ ...state, cards, order: removeFromOrder(state.order, action.cardId) }, action.at);
    }
    case T.CommentAdded: {
      const cm = action.comment;
      if (!cm || !cm.id) return state;
      return withCard(state, action.cardId, (card) => {
        if (card.comments.some((x) => x.id === cm.id)) return card;
        const comment = { id: cm.id, author: String(cm.author || 'someone'), role: cm.role, text: String(cm.text || '').slice(0, 8000), at: action.at, kind: cm.kind };
        return { ...card, comments: [...card.comments, comment].slice(-100) };
      }, action.at);
    }
    case T.ProgressSet:
      return withCard(state, action.cardId, (card) => ({ ...card, progress: clampProgress(action.progress), note: action.note ?? card.note }), action.at);
    case T.ChecklistSet:
      return withCard(state, action.cardId, (card) => ({
        ...card,
        checklist: (Array.isArray(action.checklist) ? action.checklist : []).slice(0, 40).map((i) => ({ text: String(i.text || ''), done: !!i.done })),
      }), action.at);
    case T.StageChanged: {
      if (!STAGE_IDS.includes(action.stage)) return state;
      const idx = STAGE_IDS.indexOf(action.stage);
      const stages = state.stages.map((s, i) => {
        if (s.id === action.stage) return { ...s, status: action.status || 'active', startedAt: s.startedAt ?? action.at, endedAt: action.status === 'done' ? action.at : undefined };
        if (i < idx && s.status !== 'done') return { ...s, status: 'done', endedAt: s.endedAt ?? action.at };
        if (i > idx && action.reset) return { ...s, status: 'pending', startedAt: undefined, endedAt: undefined };
        return s;
      });
      return touch({ ...state, stage: action.stage, stages }, action.at);
    }
    case T.StatusChanged:
      return touch({ ...state, status: action.status, statusReason: action.reason }, action.at);
    case T.AgentSet: {
      const a = action.agent;
      if (!a || !a.id) return state;
      return touch({ ...state, agents: { ...state.agents, [a.id]: { ...(state.agents[a.id] || {}), ...a, updatedAt: action.at } } }, action.at);
    }
    case T.AgentRemoved: {
      if (!state.agents[action.agentId]) return state;
      const { [action.agentId]: _gone, ...agents } = state.agents;
      return touch({ ...state, agents }, action.at);
    }
    case T.GateSet: {
      const g = action.gate;
      if (!g || !g.id) return state;
      const i = state.gates.findIndex((x) => x.id === g.id);
      const gates = state.gates.slice();
      if (i < 0) gates.push({ ...g }); else gates[i] = { ...gates[i], ...g };
      return touch({ ...state, gates }, action.at);
    }
    case T.TimelineAppended: {
      const e = action.entry;
      if (!e) return state;
      const entry = { id: e.id, at: action.at, kind: e.kind || 'info', text: String(e.text || '').slice(0, 600), role: e.role, cardId: e.cardId, chat: e.chat };
      const timeline = [...state.timeline, entry];
      return touch({ ...state, timeline: timeline.length > TIMELINE_LIMIT ? timeline.slice(-TIMELINE_LIMIT) : timeline }, action.at);
    }
    case T.ArtifactSet: {
      const a = action.artifact;
      if (!a || !a.path) return state;
      const i = state.artifacts.findIndex((x) => x.path === a.path);
      const artifacts = state.artifacts.slice();
      const item = { ...a, at: action.at };
      if (i < 0) artifacts.push(item); else artifacts[i] = { ...artifacts[i], ...item };
      return touch({ ...state, artifacts }, action.at);
    }
    case T.MetricsAdded: {
      const metrics = { ...state.metrics };
      for (const [k, v] of Object.entries(action.add || {})) {
        if (typeof v === 'number' && Number.isFinite(v)) metrics[k] = (metrics[k] || 0) + v;
      }
      for (const [k, v] of Object.entries(action.set || {})) metrics[k] = v;
      return touch({ ...state, metrics }, action.at);
    }
    case T.ConfigChanged: {
      const allowed = ['autonomy', 'engine', 'gateTimeoutMinutes', 'maxReviewLoops', 'paused', 'roleEngines'];
      const config = { ...state.config };
      for (const k of allowed) if (action.config && k in action.config) config[k] = action.config[k];
      return touch({ ...state, config }, action.at);
    }
    case T.TitleChanged:
      return touch({ ...state, title: String(action.title || state.title).slice(0, 120) }, action.at);
    case T.IdeaChanged:
      return touch({ ...state, idea: String(action.idea || '').slice(0, 20000) }, action.at);
    default:
      (log ?? console.warn)(`boardReducer: unhandled action type ${action.type}`);
      return state;
  }
}

// ── Selectors (pure, shared by orchestrator and UI) ─────────────────────────

export function cardsInColumn(state, column) {
  return (state.order[column] || []).map((id) => state.cards[id]).filter(Boolean);
}

export function workCards(state) {
  return Object.values(state.cards).filter((c) => c.kind !== 'phase');
}

/** The most recent phase card for a stage (a shipped product that re-enters
 *  build gets a fresh release card, so "latest" is the live one). */
export function phaseCard(state, stage) {
  let best;
  for (const c of Object.values(state.cards)) {
    if (c.kind === 'phase' && c.stage === stage && (!best || c.number > best.number)) best = c;
  }
  return best;
}

export function cardByNumber(state, number) {
  return Object.values(state.cards).find((c) => c.number === Number(number));
}

export function boardProgress(state) {
  const work = workCards(state);
  const done = work.filter((c) => c.column === 'done').length;
  const stageIdx = STAGE_IDS.indexOf(state.stage);
  // Weighted overall progress: phases 0..4 are 40%, build is 50%, release 10%.
  let pct;
  if (state.stage === 'shipped') pct = 100;
  else if (state.stage === 'release') pct = 90 + (phaseCard(state, 'release')?.progress ?? 0) / 10;
  else if (state.stage === 'build') pct = 40 + (work.length ? (50 * done) / work.length : 0);
  else pct = Math.max(0, stageIdx) * 10 + ((phaseCard(state, state.stage)?.progress ?? 0) / 10);
  return { done, total: work.length, percent: Math.round(Math.min(100, pct)) };
}

export function openGate(state) {
  return state.gates.find((g) => g.status === 'open');
}
