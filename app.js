// DIM web UI — a pure AHP client. Everything you see is derived from channel
// state the daemon pushes (root, session, chats, dim-board), reduced by the
// same reducers the daemon runs. Human actions (drag a card, approve a gate,
// pause, chat) are dispatched as AHP actions and applied optimistically.

import { h, render } from 'preact';
import { useState, useEffect, useMemo, useRef } from 'preact/hooks';
import htm from 'htm';
import { AhpBrowserClient } from './ahp.js';
import { renderMarkdown } from './markdown.js';
import { STAGES, ROLES, AUTONOMY, BoardActionType as B, boardProgress, cardsInColumn } from './shared/board.js';

const html = htm.bind(h);
const VERSION = '0.1.0';
const ROLE_ORDER = ['foreman', 'pm', 'architect', 'planner', 'engineer', 'reviewer', 'qa', 'release'];
const now = () => new Date().toISOString();
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
const strOrMd = (v) => (typeof v === 'string' ? v : v?.markdown ?? '');
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n || 0));
const fmtDur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`; };
const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } } };

function browserLabel() {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `Web UI · ${b}`;
}

function loadConnection() {
  const q = new URLSearchParams(location.search);
  const hash = new URLSearchParams(location.hash.slice(1));
  const fresh = hash.get('token') || q.get('token');
  if (fresh) {
    store.set('dim.token', fresh);
    const keep = q.get('daemon') ? `?daemon=${encodeURIComponent(q.get('daemon'))}` : '';
    history.replaceState(null, '', location.pathname + keep);
  }
  if (q.get('daemon')) store.set('dim.daemon', q.get('daemon'));
  const daemon = q.get('daemon') || (location.protocol.startsWith('http') ? location.origin : store.get('dim.daemon') || 'http://127.0.0.1:7777');
  return { token: fresh || store.get('dim.token'), daemon: daemon.replace(/\/+$/, '') };
}

async function api(conn, method, path, body) {
  const r = await fetch(`${conn.daemon}${path}`, { method, headers: { authorization: `Bearer ${conn.token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

// ── hooks ───────────────────────────────────────────────────────────────────

function useTick(client) {
  const [, set] = useState(0);
  useEffect(() => {
    let raf = 0;
    const on = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; set((t) => t + 1); }); };
    for (const ev of ['change', 'status', 'sessions']) client.addEventListener(ev, on);
    return () => { cancelAnimationFrame(raf); for (const ev of ['change', 'status', 'sessions']) client.removeEventListener(ev, on); };
  }, [client]);
}

const subCounts = new Map();
function useChannel(client, uri) {
  useEffect(() => {
    if (!uri) return undefined;
    subCounts.set(uri, (subCounts.get(uri) || 0) + 1);
    client.subscribe(uri);
    return () => {
      const n = (subCounts.get(uri) || 1) - 1;
      subCounts.set(uri, n);
      if (n <= 0) { subCounts.delete(uri); client.unsubscribe(uri); }
    };
  }, [client, uri]);
  return uri ? client.state(uri) : undefined;
}

function useNow(ms = 1000) {
  const [t, set] = useState(Date.now());
  useEffect(() => { const i = setInterval(() => set(Date.now()), ms); return () => clearInterval(i); }, [ms]);
  return t;
}

function useToasts() {
  const [items, setItems] = useState([]);
  const push = (text, kind = '') => {
    const id = uid();
    setItems((xs) => [...xs.slice(-3), { id, text, kind }]);
    setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), 4200);
  };
  return [items, push];
}

// ── app ─────────────────────────────────────────────────────────────────────

function App() {
  const [conn, setConn] = useState(loadConnection);
  useEffect(() => {
    // A pairing link opened in an existing tab only changes the hash.
    const onHash = () => { if (/token=/.test(location.hash)) setConn(loadConnection()); };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  if (!conn.token) return html`<${ConnectScreen} conn=${conn} onConnect=${(c) => { store.set('dim.token', c.token); setConn(c); }} />`;
  return html`<${Factory} key=${conn.daemon + conn.token} conn=${conn} onReset=${() => { store.set('dim.token', null); setConn({ ...conn, token: null }); }} />`;
}

/**
 * Connect a page to a daemon. A hosted site asks for access (sign-in pairing):
 * the owner approves the shown code in their own, already-authenticated DIM
 * app, and the page then receives a credential bound to its origin.
 */
function ConnectScreen({ conn, onConnect }) {
  const [daemon, setDaemon] = useState(conn.daemon);
  const [token, setToken] = useState('');
  // A pending request survives reloads and closed tabs, so an approval is never lost.
  const [pair, setPair] = useState(() => { try { const p = JSON.parse(store.get('dim.pairRequest') || 'null'); return p?.daemon === conn.daemon && p.expiresAt > Date.now() ? p : null; } catch { return null; } }); // { code, requestId, status, error }
  const hosted = location.protocol.startsWith('http') && location.origin !== daemon.replace(/\/+$/, '');
  const base = daemon.replace(/\/+$/, '');
  useEffect(() => {
    if (!pair?.requestId || pair.status !== 'pending') return undefined;
    const poll = async () => {
      try {
        const s = await (await fetch(`${base}/api/pair/status/${pair.requestId}`, { cache: 'no-store' })).json();
        if (s.status === 'approved' && s.token) { store.set('dim.pairRequest', null); store.set('dim.daemon', base); onConnect({ daemon: base, token: s.token }); return true; }
        if (s.status !== 'pending') { store.set('dim.pairRequest', null); setPair({ ...pair, status: s.status }); return true; }
      } catch { /* daemon restarting; keep polling */ }
      return false;
    };
    poll();
    const t = setInterval(async () => { if (await poll()) clearInterval(t); }, 1500);
    return () => clearInterval(t);
  }, [pair?.requestId, pair?.status]);
  const request = async () => {
    setPair({ status: 'asking' });
    try {
      const r = await fetch(`${base}/api/pair/request`, { method: 'POST' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      const p = { code: j.code, requestId: j.requestId, status: 'pending', expiresAt: j.expiresAt, daemon: base };
      store.set('dim.pairRequest', JSON.stringify(p));
      setPair(p);
    } catch (e) { setPair({ status: 'error', error: /fetch/i.test(e.message) ? `No DIM daemon answered at ${base}. Is it running?` : e.message }); }
  };
  return html`<div class="shell"><div class="connect"><div class="modal">
    <div class="brand"><div class="mark"></div>DIM <small>connect to your factory</small></div>
    <p class="hint">This page drives a DIM daemon running on your machine over the Agent Host Protocol. Start it from the DIM folder with <code>npm start</code> (or <code>node bin/dim.js start</code>).</p>
    <div class="field"><label>Daemon URL</label><input id="daemon-url" value=${daemon} onInput=${(e) => setDaemon(e.target.value)} /></div>
    ${hosted && html`<div class="banner" style="box-shadow:none">
      ${!pair || pair.status === 'asking' || pair.status === 'error' ? html`
        <div class="row"><h3>Sign in with your DIM app</h3></div>
        <div class="sysnote" style="text-align:left">This site asks your daemon for access. You approve it in the DIM app on your computer. Nothing to copy.</div>
        ${pair?.status === 'error' && html`<div class="errbox">${pair.error}</div>`}
        <div class="row"><button class="btn primary" disabled=${pair?.status === 'asking'} onClick=${request}>Request access</button></div>`
      : pair.status === 'pending' ? html`
        <div class="row"><h3>Approve this site on your computer</h3><span class="spacer"></span><span class="dot warn"></span></div>
        <div class="mono" style="font-size:28px;letter-spacing:.14em;text-align:center;color:var(--amber)">${pair.code}</div>
        <div class="sysnote" style="text-align:left">Open the DIM app on this computer (the URL <code>dim start</code> printed) and click <b>Approve</b> next to this code, or run <code>node bin/dim.js pair approve ${pair.code}</code>. Check that the code matches.</div>`
      : html`<div class="errbox">Access was ${pair.status === 'denied' ? 'denied' : 'not granted (the request expired)'}. <button class="btn small" onClick=${request}>Ask again</button></div>`}
    </div>`}
    <details open=${!hosted}><summary class="sysnote" style="text-align:left;cursor:pointer">${hosted ? 'Or paste the owner token' : 'Token'}</summary>
      <div class="field" style="margin-top:8px"><input id="owner-token" value=${token} onInput=${(e) => setToken(e.target.value)} placeholder="from ~/.dim/token (node bin/dim.js url)" /></div>
      <div class="modal-foot"><button class="btn" disabled=${!token} onClick=${() => { store.set('dim.daemon', base); onConnect({ daemon: base, token: token.trim() }); }}>Connect</button></div>
    </details>
  </div></div></div>`;
}

/** Shown in the owner's authenticated app: hosted sites asking for access. */
function PairingRequests({ client, conn, toast }) {
  const [pending, setPending] = useState([]);
  const owner = conn.token && !conn.token.startsWith('dimp_');
  const refresh = () => api(conn, 'GET', '/api/pair/pending').then(setPending, () => {});
  useEffect(() => {
    if (!owner) return undefined;
    refresh();
    const on = () => refresh();
    client.addEventListener('pairing', on);
    const t = setInterval(refresh, 15000);
    return () => { client.removeEventListener('pairing', on); clearInterval(t); };
  }, [client, owner]);
  if (!owner || !pending.length) return null;
  const decide = async (r, approve) => {
    try { await api(conn, 'POST', `/api/pair/${approve ? 'approve' : 'deny'}`, { id: r.id, by: client.clientInfo.title }); toast(approve ? `Paired ${r.origin}` : `Denied ${r.origin}`, approve ? 'ok' : ''); }
    catch (e) { toast(e.message, 'err'); }
    refresh();
  };
  return html`<div class="pairing-requests">${pending.map((r) => html`<div class="banner" key=${r.id}>
    <div class="row"><span class="dot warn"></span><h3>${r.origin} wants to drive this factory</h3><span class="spacer"></span>
      <span class="mono" style="font-size:18px;letter-spacing:.12em;color:var(--amber)">${r.code}</span></div>
    <div class="sysnote" style="text-align:left">Approve only if you just clicked "Request access" on that site and it shows the same code. It will be able to start lines, answer gates and change settings. You can revoke it any time with <code>dim pair revoke ${r.origin}</code>.</div>
    <div class="row"><button class="btn primary" onClick=${() => decide(r, true)}>Approve</button><button class="btn" onClick=${() => decide(r, false)}>Deny</button></div>
  </div>`)}</div>`;
}

function Factory({ conn, onReset }) {
  const client = useMemo(() => new AhpBrowserClient({ url: `${conn.daemon.replace(/^http/, 'ws')}/ahp`, token: conn.token, clientInfo: { name: 'dim-web', title: browserLabel(), version: VERSION } }), [conn]);
  useTick(client);
  const [toasts, toast] = useToasts();
  const [selected, setSelected] = useState(() => store.get('dim.selected'));
  const [modal, setModal] = useState(null);

  useEffect(() => {
    client.connect();
    const onRej = (e) => toast(`Host rejected your action: ${e.detail.reason}`, 'err');
    const onRec = (e) => toast(e.detail.kind === 'replay' ? `Reconnected · replayed ${e.detail.count} missed action${e.detail.count === 1 ? '' : 's'}` : `Reconnected · resynced ${e.detail.count} channel snapshot${e.detail.count === 1 ? '' : 's'}`, 'ok');
    client.addEventListener('rejected', onRej);
    client.addEventListener('recovered', onRec);
    return () => { client.removeEventListener('rejected', onRej); client.removeEventListener('recovered', onRec); client.close(); };
  }, [client]);

  const sessions = [...client.sessions.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  useEffect(() => {
    if ((!selected || !client.sessions.has(selected)) && sessions.length) setSelected(sessions[0].resource);
  }, [sessions.length, selected]);
  useEffect(() => { store.set('dim.selected', selected); }, [selected]);
  const summary = selected && client.sessions.get(selected);

  return html`<div class="shell">
    <${TopBar} client=${client} onNew=${() => setModal('new')} onSettings=${() => setModal('settings')} onReset=${onReset} />
    <${PairingRequests} client=${client} conn=${conn} toast=${toast} />
    <div class="main">
      <${Sidebar} sessions=${sessions} selected=${selected} onSelect=${setSelected} onNew=${() => setModal('new')} />
      ${summary
        ? html`<${Project} key=${selected} client=${client} conn=${conn} sessionUri=${selected} summary=${summary} toast=${toast} />`
        : html`<main class="center"><${Empty} client=${client} onNew=${() => setModal('new')} /></main><aside class="right"></aside>`}
    </div>
    ${modal === 'new' && html`<${NewIdea} client=${client} onClose=${() => setModal(null)} onCreated=${(uri) => { setSelected(uri); setModal(null); }} toast=${toast} />`}
    ${modal === 'settings' && html`<${Settings} conn=${conn} client=${client} onClose=${() => setModal(null)} onReset=${onReset} toast=${toast} />`}
    <div class="toasts">${toasts.map((t) => html`<div class="toast ${t.kind}" key=${t.id}>${t.text}</div>`)}</div>
  </div>`;
}

function TopBar({ client, onNew, onSettings, onReset }) {
  const st = client.status;
  const dot = st === 'live' ? 'live' : st === 'unreachable' ? 'err' : 'warn';
  const label = st === 'live' ? 'Live' : st === 'connecting' ? 'Connecting…' : st === 'unreachable' ? 'Daemon unreachable' : 'Reconnecting…';
  return html`<header class="top">
    <div class="brand"><div class="mark"></div>DIM<small>almost-dark software factory</small></div>
    <div class="spacer"></div>
    <span class="pill" title="Agent Host Protocol connection: shared state, sequenced actions, replay on reconnect">
      <i class="dot ${dot}"></i>${label}
      <span class="mono hide-sm">AHP ${client.protocolVersion || '…'} · seq ${client.lastSeq}</span>
    </span>
    ${st === 'unreachable' && html`<button class="btn small" onClick=${onReset}>Change token</button>`}
    <button class="btn" onClick=${onSettings} title="Engines, keys, defaults">⚙ Settings</button>
    <button class="btn primary" onClick=${onNew}>＋ New idea</button>
  </header>`;
}

function Sidebar({ sessions, selected, onSelect, onNew }) {
  return html`<nav class="side">
    <div class="side-head"><span>Product lines</span><button class="btn small ghost" onClick=${onNew} title="New idea">＋</button></div>
    <div class="lines">
      ${sessions.length === 0 && html`<div class="sysnote" style="padding:12px">No lines yet.</div>`}
      ${sessions.map((s) => {
        const m = s._meta?.dim || {};
        const color = m.status === 'shipped' ? 'var(--ok)' : m.status === 'failed' ? 'var(--err)' : m.status === 'waiting' ? 'var(--amber)' : 'var(--cyan)';
        return html`<div key=${s.resource} class="line-item ${s.resource === selected ? 'sel' : ''}" onClick=${() => onSelect(s.resource)}>
          <div class="ring" style="--p:${m.progress || 0};--c:${color}"><span>${m.progress || 0}</span></div>
          <div style="min-width:0"><div class="t">${s.title}</div><div class="s">${m.status === 'waiting' ? '⏸ needs you · ' : ''}${s.activity || m.stage || ''}</div></div>
        </div>`;
      })}
    </div>
  </nav>`;
}

function Empty({ client, onNew }) {
  const engines = client.state('ahp-root://')?.agents?.[0]?.models || [];
  return html`<div class="empty">
    <div class="boot-mark" style="animation-duration:6s"></div>
    <h2>Turn an idea into a shipped product</h2>
    <p>Describe what you want. A line of AI agents — product manager, architect, planner, engineers, reviewer, QA and release engineer — specs it, builds it, tests it and ships it, directly on this machine. You watch the board; the lights come on where work happens.</p>
    <button class="btn primary" onClick=${onNew}>＋ Start a product line</button>
    <div class="sysnote">${engines.length ? `Engines available: ${engines.map((e) => e.name).join(' · ')}` : 'Connecting to the daemon…'}</div>
  </div>`;
}

// ── project ─────────────────────────────────────────────────────────────────

function Project({ client, conn, sessionUri, summary, toast }) {
  const boardUri = summary._meta?.dim?.board;
  const session = useChannel(client, sessionUri);
  const board = useChannel(client, boardUri);
  const [follow, setFollow] = useState(null);
  const [tab, setTab] = useState('live');
  const [cardId, setCardId] = useState(null);
  const [doc, setDoc] = useState(null);

  useEffect(() => {
    if (session && client.status === 'live' && !session.activeClients?.some((c) => c.clientId === client.clientId)) {
      client.dispatch(sessionUri, { type: 'session/activeClientSet', activeClient: { clientId: client.clientId, displayName: client.clientInfo.title, tools: [] } });
    }
  }, [!!session, client.status, session?.activeClients?.length]);

  if (!session || !board) return html`<main class="center"><div class="empty"><div class="boot-mark"></div><span>Loading line…</span></div></main><aside class="right"></aside>`;

  const working = Object.values(board.agents).find((a) => a.status === 'working' && a.role !== 'foreman');
  const agentChats = session.chats.filter((c) => c.interactivity === 'read-only');
  const liveChat = follow || working?.chat || agentChats.at(-1)?.resource;
  const openDoc = (d) => { setDoc(d); setTab('docs'); };
  const card = cardId && board.cards[cardId];

  return [
    html`<main class="center" key="c">
      <${Header} client=${client} conn=${conn} board=${board} session=${session} />
      <${Pipeline} board=${board} />
      <${Banners} client=${client} board=${board} session=${session} openDoc=${openDoc} />
      <${Stations} board=${board} follow=${liveChat} onPick=${(a) => { if (a.chat) { setFollow(a.chat); setTab('live'); } }} />
      <${Kanban} client=${client} board=${board} onOpen=${setCardId} toast=${toast} />
    </main>`,
    html`<aside class="right" key="r">
      <div class="tabs" role="tablist">
        ${[['live', '◉ Live'], ['floor', '💬 Floor'], ['timeline', 'Timeline'], ['docs', 'Docs & files'], ['clients', `Interfaces`]].map(([id, label]) => html`<button class="tab ${tab === id ? 'on' : ''}" role="tab" aria-selected=${tab === id} onClick=${() => setTab(id)}>${label}${id === 'clients' ? html`<span class="count">${session.activeClients?.length || 0}</span>` : ''}${id === 'timeline' ? html`<span class="count">${board.timeline.length}</span>` : ''}</button>`)}
      </div>
      ${tab === 'live' && html`<${LivePanel} client=${client} uri=${liveChat} pinned=${!!follow} onUnpin=${() => setFollow(null)} chats=${agentChats} onPick=${setFollow} />`}
      ${tab === 'floor' && html`<${FloorPanel} client=${client} uri=${session.defaultChat} openDoc=${openDoc} />`}
      ${tab === 'timeline' && html`<${TimelinePanel} board=${board} onCard=${setCardId} />`}
      ${tab === 'docs' && html`<${DocsPanel} client=${client} board=${board} doc=${doc} setDoc=${setDoc} rootUri=${session.workingDirectories?.[0]} />`}
      ${tab === 'clients' && html`<${ClientsPanel} client=${client} session=${session} />`}
    </aside>`,
    card && html`<${CardDrawer} key="d" client=${client} board=${board} card=${card} onClose=${() => setCardId(null)} onChat=${(c) => { setFollow(c); setTab('live'); setCardId(null); }} />`,
  ];
}

function Header({ client, conn, board, session }) {
  const prog = boardProgress(board);
  const t = useNow(1000);
  const [ideaOpen, setIdeaOpen] = useState(false);
  const engines = client.state('ahp-root://')?.agents?.[0]?.models || [];
  const m = board.metrics;
  const end = m.shippedAt && board.status === 'shipped' ? new Date(m.shippedAt).getTime() : t;
  const dispatchCfg = (config) => client.dispatch(board.resource, { type: B.ConfigChanged, config, at: now() });
  const stop = async () => {
    const working = Object.values(board.agents).find((a) => a.status === 'working' && a.chat);
    const chat = working && client.state(working.chat);
    if (chat?.activeTurn) client.dispatch(working.chat, { type: 'chat/turnCancelled', turnId: chat.activeTurn.id, duration: 0 });
    else await api(conn, 'POST', `/api/projects/${board.projectId}/stop`).catch(() => {});
  };
  const ringColor = board.status === 'shipped' ? 'var(--ok)' : board.status === 'failed' ? 'var(--err)' : 'var(--amber)';
  return html`<section>
    <div class="phead">
      <div class="ring big" style="--p:${prog.percent};--c:${ringColor}"><span>${prog.percent}%</span></div>
      <div style="min-width:0">
        <h1>${board.title} <span class="badge ${board.status}">${board.status}</span></h1>
        <div class="idea ${ideaOpen ? 'open' : ''}" title="Click to expand" onClick=${() => setIdeaOpen(!ideaOpen)}>${board.idea || 'Waiting for an idea — send it in the Floor chat.'}</div>
      </div>
      <div class="controls">
        <div class="seg" role="group" aria-label="Autonomy">
          ${Object.entries(AUTONOMY).map(([k, a]) => html`<button class=${board.config.autonomy === k ? 'on' : ''} title=${a.blurb} onClick=${() => dispatchCfg({ autonomy: k })}><i class="lamp lamp-${k}"></i>${a.title}</button>`)}
        </div>
        <select class="sel" value=${board.config.engine} onChange=${(e) => dispatchCfg({ engine: e.target.value })} title="Engine for the next agent runs">
          <option value="auto">Engine: auto</option>
          ${engines.map((e) => html`<option value=${e.id}>${e.name}</option>`)}
        </select>
        ${board.config.paused || board.status === 'failed'
          ? html`<button class="btn" onClick=${() => dispatchCfg({ paused: false })}>▶ Resume</button>`
          : html`<button class="btn" onClick=${() => dispatchCfg({ paused: true })} disabled=${board.status === 'shipped'}>⏸ Pause</button>`}
        <button class="btn danger icon-btn" title="Stop the agent that is working now (and pause)" onClick=${stop} disabled=${!Object.values(board.agents).some((a) => a.status === 'working')}>■</button>
      </div>
    </div>
    <div class="metrics" style="margin-top:12px">
      <${Metric} k="Cards" v=${`${prog.done}/${prog.total}`} />
      <${Metric} k="Agent runs" v=${m.agentRuns} />
      <${Metric} k="Tool calls" v=${m.toolCalls} />
      <${Metric} k="Tests" v=${html`${m.testPasses || 0}<small>✓</small> ${m.testFailures ? html`${m.testFailures}<small>✗</small>` : ''}`} />
      <${Metric} k="Commits" v=${m.commits} />
      <${Metric} k="Tokens" v=${html`${fmtTok(m.inputTokens + m.outputTokens)}<small>${fmtTok(m.outputTokens)} out</small>`} />
      <${Metric} k="Est. cost" v=${`$${(m.costUsd || 0).toFixed(m.costUsd >= 10 ? 0 : 3)}`} />
      <${Metric} k=${board.status === 'shipped' ? 'Lead time' : 'Elapsed'} v=${fmtDur(end - new Date(board.createdAt).getTime())} />
    </div>
  </section>`;
}

const Metric = ({ k, v }) => html`<div class="metric"><div class="k">${k}</div><div class="v">${v ?? 0}</div></div>`;

function Pipeline({ board }) {
  const waiting = board.status === 'waiting';
  return html`<div class="pipeline" aria-label="SDLC stages">
    ${board.stages.map((s, i) => {
      const cls = s.status === 'done' ? 'done' : s.status === 'active' ? (waiting && s.id === board.stage ? 'active waiting' : board.stage === 'shipped' ? 'done' : 'active') : '';
      const icon = s.status === 'done' || (s.id === 'shipped' && board.stage === 'shipped') ? '✓' : s.id === 'shipped' ? '🚀' : i + 1;
      const dur = s.startedAt && s.endedAt ? fmtDur(new Date(s.endedAt) - new Date(s.startedAt)) : '';
      return html`<div class="stage ${cls}"><div class="node">${icon}</div><div>${s.title}</div><div class="when">${dur}</div></div>`;
    })}
  </div>`;
}

function Banners({ client, board, session, openDoc }) {
  const t = useNow(1000);
  const [fb, setFb] = useState('');
  const [asking, setAsking] = useState(false);
  const reqs = (session.inputNeeded || []).filter((r) => r.kind === 'chatInput');
  const out = [];
  for (const r of reqs) {
    const gate = board.gates.find((g) => g.requestId === r.id);
    const left = gate?.deadline ? new Date(gate.deadline).getTime() - t : null;
    const answer = (decision) => {
      client.dispatch(r.chat, {
        type: 'chat/inputCompleted', requestId: r.id, response: 'accept',
        answers: { decision: { state: 'submitted', value: { kind: 'selected', value: decision } }, ...(fb.trim() ? { feedback: { state: 'submitted', value: { kind: 'text', value: fb.trim() } } } : {}) },
      });
      setFb(''); setAsking(false);
    };
    const art = gate?.artifact && board.artifacts.find((a) => a.path === gate.artifact);
    out.push(html`<div class="banner" key=${r.id}>
      <div class="row"><span class="dot warn"></span><h3>Waiting for you: ${gate?.title || r.request.message}</h3>
        <span class="spacer"></span>${left !== null && html`<span class="pill mono">auto-approves in ${fmtDur(left)}</span>`}</div>
      <div class="row">
        ${art && html`<button class="btn" onClick=${() => openDoc(art)}>📄 Review ${art.path}</button>`}
        <button class="btn primary" onClick=${() => answer('approve')}>✓ Approve</button>
        <button class="btn" onClick=${() => setAsking(!asking)}>↩ Request changes</button>
      </div>
      ${asking && html`<div class="row" style="align-items:stretch"><textarea placeholder="What should change? The agent gets this verbatim." value=${fb} onInput=${(e) => setFb(e.target.value)}></textarea><button class="btn" onClick=${() => answer('changes')} disabled=${!fb.trim()}>Send back</button></div>`}
    </div>`);
  }
  if (board.status === 'failed') {
    out.push(html`<div class="banner err" key="failed"><div class="row"><span class="dot err"></span><h3>The line stopped</h3><span class="spacer"></span>
      <button class="btn" onClick=${() => client.dispatch(board.resource, { type: B.ConfigChanged, config: { paused: false }, at: now() })}>▶ Resume</button></div>
      <div>${board.statusReason}</div></div>`);
  }
  if (board.status === 'shipped') {
    out.push(html`<div class="banner ok shipburst" key=${`ship-${board.metrics.version}`}><div class="row"><span>🚀</span><h3>Shipped v${board.metrics.version || '1.0.0'}</h3><span class="spacer"></span><span class="pill mono">${board.dir}</span></div>
      <div class="sysnote" style="text-align:left">Built, reviewed, tested and tagged. Add a card to the backlog (or ask the Foreman) to start the next release.</div></div>`);
  }
  return out;
}

function Stations({ board, follow, onPick }) {
  return html`<div class="stations">
    ${ROLE_ORDER.map((role) => {
      const a = board.agents[role] || { status: 'idle' };
      const r = ROLES[role];
      const card = a.cardId && board.cards[a.cardId];
      const status = a.status === 'working' ? (a.activity || 'working') + (card ? ` · #${card.number}` : '') : a.status === 'error' ? a.activity : a.lastVerdict && a.lastVerdict !== 'done' ? `last: ${a.lastVerdict}` : a.engine ? `idle · ${a.engine}` : r.blurb;
      return html`<div class="station ${a.status} ${a.chat && a.chat === follow ? 'followed' : ''}" style="--h:${r.hue}" title=${`${r.title}: ${r.blurb}`} onClick=${() => onPick(a)}>
        <div class="av">${r.short}</div><div class="nm">${r.title}</div><div class="st">${status}</div>
      </div>`;
    })}
  </div>`;
}

// ── kanban ──────────────────────────────────────────────────────────────────

function Kanban({ client, board, onOpen }) {
  const [drag, setDrag] = useState(null);
  const [over, setOver] = useState(null);
  const [adding, setAdding] = useState(false);
  const activeCards = new Map(Object.values(board.agents).filter((a) => a.status === 'working' && a.cardId).map((a) => [a.cardId, a]));
  const pending = client.pendingCount(board.resource);
  const drop = (column) => {
    if (!drag) return;
    const ids = (board.order[column] || []).filter((x) => x !== drag);
    const idx = over?.before ? ids.indexOf(over.before) : -1;
    if (board.cards[drag].column !== column || idx >= 0) client.dispatch(board.resource, { type: B.CardMoved, cardId: drag, column, ...(idx >= 0 ? { index: idx } : {}), by: 'human', at: now() });
    setDrag(null); setOver(null);
  };
  return html`<div>
    <div class="section-title" style="display:flex;justify-content:space-between"><span>Board</span>${pending ? html`<span class="mono">${pending} pending write${pending > 1 ? 's' : ''}…</span>` : ''}</div>
    <div class="kanban" style="margin-top:8px">
      ${board.columns.map((col) => {
        const cards = cardsInColumn(board, col.id);
        return html`<section class="col ${over?.column === col.id ? 'over' : ''}" key=${col.id}
          onDragOver=${(e) => { e.preventDefault(); if (over?.column !== col.id) setOver({ column: col.id }); }}
          onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOver(null); }}
          onDrop=${(e) => { e.preventDefault(); drop(col.id); }}>
          <div class="col-head"><span>${col.title}<span class="n">${cards.length}</span></span>${col.id === 'backlog' && html`<button class="btn small ghost" onClick=${() => setAdding(!adding)} title="Add a card">＋</button>`}</div>
          <div class="col-body">
            ${col.id === 'backlog' && adding && html`<${AddCard} client=${client} board=${board} onDone=${() => setAdding(false)} />`}
            ${cards.map((c) => html`<${Card} key=${c.id} card=${c} board=${board} agent=${activeCards.get(c.id)} dragging=${drag === c.id} dropBefore=${over?.before === c.id}
              onDragStart=${() => setDrag(c.id)} onDragEnd=${() => { setDrag(null); setOver(null); }}
              onDragOverCard=${(e) => { e.preventDefault(); e.stopPropagation(); setOver({ column: col.id, before: c.id }); }}
              onOpen=${() => onOpen(c.id)} />`)}
          </div>
        </section>`;
      })}
    </div>
  </div>`;
}

function Card({ card, board, agent, dragging, dropBefore, onDragStart, onDragEnd, onDragOverCard, onOpen }) {
  const role = agent?.role || card.assignee;
  const hue = role && ROLES[role] ? ROLES[role].hue : 210;
  const checklist = card.checklist || [];
  const doneItems = checklist.filter((x) => x.done).length;
  const deps = (card.deps || []).map((n) => Object.values(board.cards).find((c) => c.number === n)).filter(Boolean);
  const blocked = card.column !== 'done' && deps.some((d) => d.column !== 'done');
  return html`<article class="card ${card.kind === 'phase' ? 'phase' : ''} ${agent ? 'active' : ''} ${dragging ? 'dragging' : ''} ${dropBefore ? 'drop-before' : ''} ${card.column === 'done' ? 'done-card' : ''}"
    style="--h:${hue}" draggable="true" onDragStart=${(e) => { e.dataTransfer.setData('text/plain', card.id); e.dataTransfer.effectAllowed = 'move'; onDragStart(); }} onDragEnd=${onDragEnd} onDragOver=${onDragOverCard} onClick=${onOpen} tabindex="0" onKeyDown=${(e) => { if (e.key === 'Enter') onOpen(); }}>
    <div class="meta"><span class="num">#${card.number}</span><span class="kind ${card.kind}">${card.kind === 'phase' ? card.stage : card.kind}</span>${card.estimate ? html`<span>${card.estimate}</span>` : ''}
      ${role && ROLES[role] && html`<span class="mini-av ${agent ? 'on' : ''}" style="--h:${hue}" title=${ROLES[role].title}>${ROLES[role].short}</span>`}</div>
    <div class="title">${card.title}</div>
    ${(card.progress > 0 || agent) && html`<div class="bar"><i style="width:${card.progress}%"></i></div>`}
    ${agent && card.note && html`<div class="note">${card.note}</div>`}
    <div class="chips">
      ${deps.length > 0 && html`<span class="chip ${blocked ? 'warn' : ''}" title="Depends on">⛓ ${deps.map((d) => `#${d.number}`).join(' ')}</span>`}
      ${checklist.length > 0 && html`<span class="chip">☑ ${doneItems}/${checklist.length}</span>`}
      ${card.comments?.length > 0 && html`<span class="chip">💬 ${card.comments.length}</span>`}
      ${card.reviewRounds > 0 && html`<span class="chip warn" title="Review rounds">↺ ${card.reviewRounds}</span>`}
      ${card.qaRounds > 0 && html`<span class="chip warn" title="QA rounds">QA↺ ${card.qaRounds}</span>`}
      ${card.feedback && card.column === 'doing' && html`<span class="chip warn" title=${card.feedback}>rework</span>`}
    </div>
  </article>`;
}

function AddCard({ client, board, onDone }) {
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const submit = () => {
    if (!title.trim()) return;
    const acceptance = desc.split('\n').map((l) => l.replace(/^[-*]\s*/, '').trim()).filter(Boolean);
    client.dispatch(board.resource, { type: B.CardAdded, card: { id: `h-${uid().slice(0, 8)}`, kind: 'feature', title: title.trim(), description: desc.trim(), acceptance, column: 'backlog', createdBy: 'human' }, at: now() });
    onDone();
  };
  return html`<div class="add-card">
    <input placeholder="Card title" value=${title} onInput=${(e) => setTitle(e.target.value)} onKeyDown=${(e) => e.key === 'Enter' && submit()} autofocus />
    <textarea rows="3" placeholder="Acceptance criteria, one per line" value=${desc} onInput=${(e) => setDesc(e.target.value)}></textarea>
    <div style="display:flex;gap:6px;justify-content:flex-end"><button class="btn small ghost" onClick=${onDone}>Cancel</button><button class="btn small primary" onClick=${submit}>Add</button></div>
  </div>`;
}

function CardDrawer({ client, board, card, onClose, onChat }) {
  const [text, setText] = useState('');
  useEffect(() => { const k = (e) => e.key === 'Escape' && onClose(); addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, []);
  const comment = () => {
    if (!text.trim()) return;
    client.dispatch(board.resource, { type: B.CommentAdded, cardId: card.id, comment: { id: uid().slice(0, 10), author: 'You', role: null, text: text.trim(), kind: 'human' }, at: now() });
    setText('');
  };
  return html`<div class="overlay" onClick=${(e) => e.target === e.currentTarget && onClose()} style="place-items:stretch end;padding:0;background:rgba(2,4,6,.4)">
    <div class="drawer" role="dialog" aria-label=${`Card ${card.number}`}>
      <div style="display:flex;gap:8px;align-items:center"><span class="mono" style="color:var(--muted)">#${card.number}</span><span class="badge">${card.column}</span><span class="spacer"></span><button class="btn small ghost" onClick=${onClose}>✕</button></div>
      <h2>${card.title}</h2>
      ${card.description && html`<div class="md" dangerouslySetInnerHTML=${{ __html: renderMarkdown(card.description) }}></div>`}
      ${card.acceptance?.length > 0 && html`<div><div class="section-title">Acceptance criteria</div><ul class="md">${card.acceptance.map((a) => html`<li>${a}</li>`)}</ul></div>`}
      ${card.checklist?.length > 0 && html`<div><div class="section-title">Checklist</div><ul class="md">${card.checklist.map((x) => html`<li class="task ${x.done ? 'done' : ''}">${x.text}</li>`)}</ul></div>`}
      ${card.feedback && html`<div class="banner" style="padding:10px"><b>Rework requested</b><div class="md" dangerouslySetInnerHTML=${{ __html: renderMarkdown(card.feedback) }}></div></div>`}
      ${card.evidence && html`<div><div class="section-title">Evidence</div><div class="md" dangerouslySetInnerHTML=${{ __html: renderMarkdown(card.evidence) }}></div></div>`}
      <dl class="kv">
        <dt>Progress</dt><dd>${card.progress}%${card.note ? ` — ${card.note}` : ''}</dd>
        <dt>Attempts</dt><dd>${card.attempts || 0} build · ${card.reviewRounds || 0} review · ${card.qaRounds || 0} QA</dd>
        ${card.deps?.length > 0 && html`<dt>Depends on</dt><dd>${card.deps.map((d) => `#${d}`).join(', ')}</dd>`}
        ${card.baseCommit && html`<dt>Commits</dt><dd>${card.baseCommit.slice(0, 8)}…${(card.headCommit || '').slice(0, 8)}</dd>`}
        <dt>Created by</dt><dd>${card.createdBy}</dd>
      </dl>
      ${card.chats?.length > 0 && html`<div><div class="section-title">Agent runs</div><div class="list">${card.chats.map((c, i) => html`<div class="row-item" onClick=${() => onChat(c)}><span>◉</span><span class="grow">Run ${i + 1}</span><span class="sub mono">${c.split('/').pop().slice(-8)}</span></div>`)}</div></div>`}
      <div><div class="section-title">Comments</div>
        <div class="list" style="margin-top:6px">${(card.comments || []).map((c) => html`<div class="msg" key=${c.id}><b style="color:var(--text)">${c.author}</b> <span class="sub">${clock(c.at)}</span><div class="md" dangerouslySetInnerHTML=${{ __html: renderMarkdown(c.text) }}></div></div>`)}</div>
        <div class="composer" style="position:static;padding:10px 0 0;border:0;background:none"><textarea placeholder="Comment (visible to every interface)" value=${text} onInput=${(e) => setText(e.target.value)}></textarea><button class="btn" onClick=${comment}>Post</button></div>
      </div>
    </div>
  </div>`;
}

// ── right panel ─────────────────────────────────────────────────────────────

function useStickyScroll(dep) {
  const ref = useRef(null);
  const stick = useRef(true);
  useEffect(() => { const el = ref.current; if (el && stick.current) el.scrollTop = el.scrollHeight; });
  const onScroll = () => { const el = ref.current; if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; };
  useEffect(() => { stick.current = true; }, [dep]);
  return [ref, onScroll];
}

function LivePanel({ client, uri, pinned, onUnpin, chats, onPick }) {
  const chat = useChannel(client, uri);
  const [ref, onScroll] = useStickyScroll(uri);
  if (!uri) return html`<div class="panel"><div class="sysnote">No agent has run yet. When one does, its reasoning, tool calls and output stream here live.</div></div>`;
  return html`<div class="panel chatpanel" ref=${ref} onScroll=${onScroll}>
    <div class="chat-head">
      <span class="dot ${chat?.activeTurn ? 'live' : ''}"></span><span class="ttl">${chat?.title || 'Loading…'}</span><span class="spacer"></span>
      <select class="sel" style="max-width:150px" value=${uri} onChange=${(e) => onPick(e.target.value)} title="Pick an agent run">${chats.slice().reverse().map((c) => html`<option value=${c.resource}>${c.title}</option>`)}</select>
      ${pinned && html`<button class="btn small" onClick=${onUnpin} title="Follow whichever agent is working">Follow live</button>`}
    </div>
    <div class="chat-body">${chat ? html`<${ChatView} chat=${chat} />` : html`<div class="typing"><i></i><i></i><i></i></div>`}</div>
  </div>`;
}

function FloorPanel({ client, uri, openDoc }) {
  const chat = useChannel(client, uri);
  const [text, setText] = useState('');
  const [ref, onScroll] = useStickyScroll(uri);
  const send = () => {
    if (!text.trim() || chat?.activeTurn) return;
    client.dispatch(uri, { type: 'chat/turnStarted', turnId: `t-${uid()}`, startedAt: now(), message: { text: text.trim(), origin: { kind: 'user' } } });
    setText('');
  };
  return html`<div class="panel chatpanel" ref=${ref} onScroll=${onScroll} style="display:flex;flex-direction:column">
    <div class="chat-head"><span class="ttl">Factory floor</span><span class="sysnote">talk to the Foreman · ask for status or new features</span></div>
    <div class="chat-body" style="flex:1" onClick=${(e) => linkToDoc(e, openDoc)}>${chat ? html`<${ChatView} chat=${chat} />` : ''}</div>
    <div class="composer"><textarea placeholder=${chat?.activeTurn ? 'The Foreman is replying…' : 'e.g. “Add an export to CSV feature” or “What is blocking the line?”'} value=${text} onInput=${(e) => setText(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}></textarea><button class="btn primary" onClick=${send} disabled=${!text.trim() || !!chat?.activeTurn}>Send</button></div>
  </div>`;
}

function linkToDoc(e, openDoc) {
  const a = e.target.closest?.('a[data-md-link]');
  if (a && a.getAttribute('href')?.startsWith('file:')) { e.preventDefault(); openDoc({ uri: a.getAttribute('href'), path: a.textContent }); }
}

function ChatView({ chat }) {
  const turns = chat.activeTurn ? [...chat.turns, { ...chat.activeTurn, active: true }] : chat.turns;
  if (!turns.length) return html`<div class="sysnote">Nothing here yet.</div>`;
  return turns.map((t) => html`<${Turn} key=${t.id} turn=${t} />`);
}

function Turn({ turn }) {
  const m = turn.message;
  const kind = m?.origin?.kind;
  const parts = turn.responseParts || [];
  const last = parts.at(-1);
  const streaming = turn.active && (!last || last.kind === 'markdown' || last.kind === 'reasoning');
  return html`<div class="turn">
    ${m?.text && (kind === 'user'
      ? html`<div class="msg user">${m.text}</div>`
      : html`<details class="msg"><summary>${kind === 'systemNotification' ? 'Notice' : 'Assignment'}</summary><div class="md" dangerouslySetInnerHTML=${{ __html: renderMarkdown(m.text) }}></div></details>`)}
    ${parts.map((p, i) => html`<${Part} key=${i} part=${p} live=${turn.active && i === parts.length - 1} />`)}
    ${turn.active && !parts.some((p) => p.kind === 'toolCall' && ['running', 'streaming'].includes(p.toolCall.status)) && streaming && html`<div class="typing"><i></i><i></i><i></i></div>`}
    ${turn.state === 'cancelled' && html`<div class="sysnote">Stopped.</div>`}
    ${turn.usage && (turn.usage.inputTokens || turn.usage.outputTokens) ? html`<div class="usage">${fmtTok(turn.usage.inputTokens)} in · ${fmtTok(turn.usage.outputTokens)} out${turn.duration ? ` · ${fmtDur(turn.duration)}` : ''}</div>` : ''}
  </div>`;
}

function Part({ part, live }) {
  switch (part.kind) {
    case 'markdown': return html`<div class="md" dangerouslySetInnerHTML=${{ __html: renderMarkdown(part.content) }}></div>`;
    case 'reasoning': return part.content ? html`<details class="reason" open=${live}><summary>thinking</summary>${part.content}</details>` : null;
    case 'toolCall': return html`<${Tool} tc=${part.toolCall} />`;
    case 'systemNotification': return html`<div class="sysnote">${strOrMd(part.content)}</div>`;
    case 'inputRequest': return html`<div class="msg">❓ ${part.request.message || 'Input requested'} — <b>${part.response ? `answered (${part.response})` : 'waiting for an answer'}</b></div>`;
    case 'error': return html`<div class="errbox">⚠ ${part.error?.message}</div>`;
    default: return null;
  }
}

function Tool({ tc }) {
  const running = ['running', 'streaming', 'pending-confirmation'].includes(tc.status);
  const ok = tc.status === 'completed' && tc.success !== false;
  const icon = running ? html`<span class="st-icon run"></span>` : ok ? html`<span class="st-icon ok">✓</span>` : tc.status === 'cancelled' ? html`<span class="st-icon skip">⊘</span>` : html`<span class="st-icon bad">✗</span>`;
  const text = (tc.content || []).map((c) => c.text || '').filter(Boolean).join('\n');
  return html`<details class="tool">
    <summary>${icon}<span class="inv">${strOrMd(tc.invocationMessage) || tc.displayName}</span><span class="past">${tc.status === 'completed' ? (tc.resultMetadata?.durationMs ? fmtDur(tc.resultMetadata.durationMs) : '') : tc.status}</span></summary>
    ${tc.toolInput && html`<pre>${typeof tc.toolInput === 'string' ? tc.toolInput : JSON.stringify(tc.toolInput, null, 1)}</pre>`}
    ${(text || tc.pastTenseMessage) && html`<pre>${tc.pastTenseMessage ? `${strOrMd(tc.pastTenseMessage)}\n\n` : ''}${text}</pre>`}
  </details>`;
}

function TimelinePanel({ board, onCard }) {
  return html`<div class="panel"><div class="timeline">
    ${board.timeline.slice().reverse().map((e) => html`<div class="tl ${e.kind}" key=${e.id} onClick=${() => e.cardId && onCard(e.cardId)} style=${e.cardId ? 'cursor:pointer' : ''}><time>${clock(e.at)}</time><i class="d"></i><span>${e.text}</span></div>`)}
  </div></div>`;
}

function DocsPanel({ client, board, doc, setDoc, rootUri }) {
  const [content, setContent] = useState(null);
  const [dir, setDir] = useState(null);
  const [entries, setEntries] = useState([]);
  const root = (rootUri || `file:///${board.dir.replace(/\\/g, '/').replace(/^\/+/, '')}`).replace(/\/+$/, '');
  const cwd = dir || root;
  useEffect(() => {
    if (!doc) { setContent(null); return; }
    setContent({ loading: true });
    client.request('resourceRead', { uri: doc.uri }).then((r) => setContent({ text: r.data, encoding: r.encoding }), (e) => setContent({ error: e.message }));
  }, [doc?.uri, board.version > 0 && doc ? Math.floor(board.version / 50) : 0]);
  useEffect(() => {
    client.request('resourceList', { uri: cwd }).then((r) => setEntries(r.entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1))), () => setEntries([]));
  }, [cwd, board.artifacts.length, board.metrics.commits]);
  const join = (base, name) => `${base.replace(/\/+$/, '')}/${encodeURIComponent(name)}`;
  if (doc) {
    const isMd = /\.md$/i.test(doc.path || doc.uri);
    return html`<div class="panel">
      <div style="display:flex;gap:8px;align-items:center"><button class="btn small" onClick=${() => setDoc(null)}>← Files</button><span class="mono" style="color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${doc.path || doc.uri}</span></div>
      ${content?.loading && html`<div class="typing"><i></i><i></i><i></i></div>`}
      ${content?.error && html`<div class="errbox">${content.error}</div>`}
      ${content?.text !== undefined && (content.encoding === 'base64' ? html`<div class="sysnote">Binary file</div>` : isMd ? html`<div class="md" onClick=${(e) => linkToDoc(e, setDoc)} dangerouslySetInnerHTML=${{ __html: renderMarkdown(content.text) }}></div>` : html`<pre class="md" style="white-space:pre-wrap"><code>${content.text}</code></pre>`)}
    </div>`;
  }
  return html`<div class="panel">
    ${board.artifacts.length > 0 && html`<div class="section-title">Artifacts</div><div class="list">${board.artifacts.map((a) => html`<div class="row-item" onClick=${() => setDoc(a)}><span>📄</span><span class="grow">${a.path}<div class="sub">by ${ROLES[a.by]?.title || a.by} · ${clock(a.at)}</div></span></div>`)}</div>`}
    <div class="section-title">Files — ${cwd === root ? 'project root' : decodeURIComponent(cwd.slice(root.length + 1))}</div>
    <div class="list">
      ${cwd !== root && html`<div class="row-item" onClick=${() => setDir(cwd.slice(0, cwd.lastIndexOf('/')) || root)}><span>↰</span><span class="grow">..</span></div>`}
      ${entries.map((e) => html`<div class="row-item" onClick=${() => (e.type === 'directory' ? setDir(join(cwd, e.name)) : setDoc({ uri: join(cwd, e.name), path: decodeURIComponent(join(cwd, e.name).slice(root.length + 1)) }))}><span>${e.type === 'directory' ? '📁' : '·'}</span><span class="grow mono">${e.name}</span></div>`)}
    </div>
    <div class="sysnote mono" style="text-align:left">${board.dir}</div>
  </div>`;
}

function ClientsPanel({ client, session }) {
  const s = client.stats;
  return html`<div class="panel">
    <p class="hint" style="margin:0;color:var(--muted)">Every interface below is attached to the <b>same running session</b>. The host sequences all actions; each client applies them with the same reducers, applies its own writes optimistically, and replays what it missed after a drop.</p>
    <div class="section-title">Connected interfaces</div>
    <div class="list">${(session.activeClients || []).map((c) => html`<div class="row-item" key=${c.clientId}><span class="dot live"></span><span class="grow">${c.displayName || c.clientId}${c.clientId === client.clientId ? ' (this tab)' : ''}<div class="sub mono">${c.clientId}</div></span></div>`)}</div>
    <div class="section-title">This connection</div>
    <dl class="kv">
      <dt>Status</dt><dd>${client.status}</dd>
      <dt>Protocol</dt><dd>AHP ${client.protocolVersion || '…'} · ${client.serverInfo?.name || ''} ${client.serverInfo?.version || ''}</dd>
      <dt>Client id</dt><dd>${client.clientId}</dd>
      <dt>Last serverSeq</dt><dd>${client.lastSeq}</dd>
      <dt>Reconnects</dt><dd>${s.reconnects} (${s.replays} replay · ${s.snapshots} snapshot)</dd>
      <dt>Rejected writes</dt><dd>${s.rejected}</dd>
      <dt>Subscriptions</dt><dd>${[...client.wanted].join('\n')}</dd>
    </dl>
    <div class="row" style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn" onClick=${() => client.drop()} title="Close the WebSocket; the client reconnects with lastSeenServerSeq and replays what it missed">⚡ Simulate connection drop</button>
      <button class="btn" onClick=${() => window.open(location.href, '_blank')}>Open another interface</button>
    </div>
    <p class="sysnote" style="text-align:left">Also try <code>dim watch</code> in a terminal — a third interface on the same session.</p>
  </div>`;
}

// ── modals ──────────────────────────────────────────────────────────────────

const EXAMPLES = [
  'A command-line habit tracker that logs daily habits and shows streaks',
  'A tiny local web app to split restaurant bills between friends',
  'A markdown link checker CLI that finds broken links in a docs folder',
  'A pomodoro timer for the terminal with daily stats',
];

function NewIdea({ client, onClose, onCreated, toast }) {
  const [idea, setIdea] = useState('');
  const [autonomy, setAutonomy] = useState('dim');
  const [engine, setEngine] = useState('auto');
  const [busy, setBusy] = useState(false);
  const engines = client.state('ahp-root://')?.agents?.[0]?.models || [];
  const create = async () => {
    setBusy(true);
    const uri = `ahp-session:/${uid()}`;
    try {
      await client.request('createSession', { channel: uri, provider: 'dim-factory', config: { idea: idea.trim(), autonomy, engine } });
      await client.refreshSessions();
      onCreated(uri);
      toast('Line started — watch the lights come on', 'ok');
    } catch (e) { toast(`Could not start the line: ${e.message}`, 'err'); setBusy(false); }
  };
  return html`<div class="overlay" onClick=${(e) => e.target === e.currentTarget && onClose()}><div class="modal" role="dialog" aria-label="New idea">
    <h2>What should the factory build?</h2>
    <p class="hint">One or two sentences is enough. The PM turns it into a spec; everything after that is automated.</p>
    <div class="field"><textarea autofocus placeholder="Describe the product…" value=${idea} onInput=${(e) => setIdea(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && idea.trim()) create(); }}></textarea></div>
    <div class="chips">${EXAMPLES.map((x) => html`<button class="chip" style="cursor:pointer;border:0" onClick=${() => setIdea(x)}>${x}</button>`)}</div>
    <div class="field"><label>Autonomy</label><div class="auto-opts">
      ${Object.entries(AUTONOMY).map(([k, a]) => html`<button class="auto-opt ${autonomy === k ? 'on' : ''}" onClick=${() => setAutonomy(k)}><b><i class="lamp lamp-${k}" style="width:9px;height:9px;border-radius:50%;display:inline-block"></i>${a.title}</b><span>${a.blurb}</span></button>`)}
    </div></div>
    <div class="field"><label>Engine</label><select class="sel" value=${engine} onChange=${(e) => setEngine(e.target.value)}>
      <option value="auto">Auto (best available)</option>${engines.map((e) => html`<option value=${e.id}>${e.name}</option>`)}
    </select></div>
    <div class="modal-foot"><button class="btn ghost" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${!idea.trim() || busy} onClick=${create}>${busy ? 'Starting…' : 'Start the line'}</button></div>
  </div></div>`;
}

const BYOK_ENGINES = [
  ['anthropic', 'Claude (Anthropic)', ['apiKey', 'model', 'baseUrl']],
  ['openai', 'OpenAI', ['apiKey', 'model', 'baseUrl']],
  ['openrouter', 'OpenRouter', ['apiKey', 'model']],
  ['gemini', 'Google Gemini', ['apiKey', 'model']],
  ['ollama', 'Ollama (local)', ['baseUrl', 'model']],
  ['custom', 'Custom OpenAI-compatible', ['baseUrl', 'model', 'apiKey']],
];

function Settings({ conn, client, onClose, onReset, toast }) {
  const [cfg, setCfg] = useState(null);
  const [engines, setEngines] = useState(null);
  const [patch, setPatch] = useState({});
  const load = () => Promise.all([api(conn, 'GET', '/api/config'), api(conn, 'GET', '/api/engines')]).then(([c, e]) => { setCfg(c); setEngines(e); }, (e) => toast(e.message, 'err'));
  useEffect(() => { load(); }, []);
  const set = (path, value) => setPatch((p) => { const n = structuredClone(p); path.split('.').reduce((o, k, i, a) => (o[k] = i === a.length - 1 ? value : o[k] || {}), n); return n; });
  const save = async () => {
    try { await api(conn, 'PUT', '/api/config', patch); setPatch({}); await load(); toast('Settings saved · engines refreshed', 'ok'); } catch (e) { toast(e.message, 'err'); }
  };
  if (!cfg) return html`<div class="overlay"><div class="modal"><div class="typing"><i></i><i></i><i></i></div></div></div>`;
  return html`<div class="overlay" onClick=${(e) => e.target === e.currentTarget && onClose()}><div class="modal" role="dialog" aria-label="Settings" style="width:min(760px,100%)">
    <h2>Settings</h2>
    <div class="section-title">Engines — bring your own key, or use an installed agent CLI</div>
    <div class="list">${engines.engines.map((e) => html`<div class="row-item" style="cursor:default"><span class="dot ${e.available ? 'live' : ''}"></span><span class="grow">${e.title}${e.id === engines.auto ? html` <span class="badge running">auto</span>` : ''}<div class="sub">${e.detail}</div></span><span class="sub mono">${e.id}</span></div>`)}</div>
    ${BYOK_ENGINES.map(([id, title, fields]) => html`<details class="cfg"><summary>${title}</summary><div class="field-row">
      ${fields.map((f) => html`<div class="field"><label>${f}</label><input type=${f === 'apiKey' ? 'password' : 'text'} placeholder=${cfg.engines[id]?.[f] || ''} onInput=${(e) => set(`engines.${id}.${f}`, e.target.value)} /></div>`)}
    </div></details>`)}
    <div class="section-title">Defaults</div>
    <div class="field-row">
      <div class="field"><label>Default engine</label><select class="sel" onChange=${(e) => set('defaultEngine', e.target.value)}>${['auto', ...engines.engines.map((e) => e.id)].map((id) => html`<option value=${id} selected=${cfg.defaultEngine === id}>${id}</option>`)}</select></div>
      <div class="field"><label>Default autonomy</label><select class="sel" onChange=${(e) => set('autonomy', e.target.value)}>${Object.keys(AUTONOMY).map((k) => html`<option value=${k} selected=${cfg.autonomy === k}>${k}</option>`)}</select></div>
      <div class="field"><label>Gate auto-approve after (minutes, 0 = wait)</label><input type="number" min="0" placeholder=${cfg.gateTimeoutMinutes} onInput=${(e) => set('gateTimeoutMinutes', Number(e.target.value))} /></div>
      <div class="field"><label>Max review rounds per card</label><input type="number" min="0" placeholder=${cfg.maxReviewLoops} onInput=${(e) => set('maxReviewLoops', Number(e.target.value))} /></div>
    </div>
    <details class="cfg"><summary>Per-role engines (e.g. Codex as engineer, Claude as reviewer)</summary><div class="field-row">
      ${ROLE_ORDER.map((r) => html`<div class="field"><label>${ROLES[r].title}</label><select class="sel" onChange=${(e) => set(`roleEngines.${r}`, e.target.value || undefined)}><option value="">(project engine)</option>${engines.engines.filter((e) => e.available).map((e) => html`<option value=${e.id} selected=${cfg.roleEngines?.[r] === e.id}>${e.id}</option>`)}</select></div>`)}
    </div></details>
    <div class="section-title">Connection</div>
    <dl class="kv"><dt>Daemon</dt><dd>${conn.daemon}</dd><dt>Home</dt><dd>${cfg.workspace}</dd><dt>Allowed origins</dt><dd>${(cfg.allowedOrigins || []).join(', ') || '(same origin only)'}</dd></dl>
    <div class="modal-foot"><button class="btn danger" onClick=${onReset}>Forget token</button><span class="spacer"></span><button class="btn ghost" onClick=${onClose}>Close</button><button class="btn primary" disabled=${!Object.keys(patch).length} onClick=${save}>Save</button></div>
  </div></div>`;
}

render(html`<${App} />`, document.getElementById('app'));
