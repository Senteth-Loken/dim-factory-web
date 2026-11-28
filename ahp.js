// Browser AHP client with write-ahead reconciliation.
//
// For every subscribed channel the client keeps:
//   confirmed — the host's state, advanced only by sequenced `action` envelopes
//   pending   — this client's own dispatched actions not yet echoed back
//   view      — confirmed with pending replayed on top (what the UI renders)
// Own echoes pop the pending head; foreign actions rebase the pending list;
// rejections drop the action and surface the reason. On a dropped connection
// it reconnects with `lastSeenServerSeq` and applies the replay (or the
// snapshots if the gap was too large), so the UI never has to reload.
//
// The reducers are the exact same modules the daemon runs: Microsoft's
// official AHP reducers and DIM's board reducer.

import { rootReducer, sessionReducer, chatReducer, PROTOCOL_VERSION } from './vendor/ahp/types/index.js';
import { boardReducer } from './shared/board.js';

const REDUCERS = { 'ahp-root:': rootReducer, 'ahp-session:': sessionReducer, 'ahp-chat:': chatReducer, 'dim-board:': boardReducer };
const reducerFor = (uri) => REDUCERS[uri.slice(0, uri.indexOf(':') + 1)];
const noop = () => {};

function persistentClientId() {
  try {
    let id = sessionStorage.getItem('dim.clientId');
    if (!id) { id = `web-${crypto.randomUUID().slice(0, 8)}`; sessionStorage.setItem('dim.clientId', id); }
    return id;
  } catch { return `web-${Math.random().toString(36).slice(2, 10)}`; }
}

export class AhpBrowserClient extends EventTarget {
  constructor({ url, token, clientInfo }) {
    super();
    this.url = url;
    this.token = token;
    this.clientInfo = clientInfo;
    this.clientId = persistentClientId();
    this.status = 'connecting';
    this.lastSeq = 0;
    this.everConnected = false;
    this.clientSeq = 0;
    this.nextId = 1;
    this.pendingRpc = new Map();
    /** @type {Map<string, {confirmed: any, pending: Array<{clientSeq: number, action: any}>, view: any}>} */
    this.channels = new Map();
    this.wanted = new Set(['ahp-root://']);
    this.sessions = new Map();
    this.serverMeta = {};
    this.retry = 0;
    this.stats = { replays: 0, snapshots: 0, reconnects: 0, rejected: 0 };
  }

  // ── connection ────────────────────────────────────────────────────────────

  connect() {
    this.closedByUser = false;
    const sep = this.url.includes('?') ? '&' : '?';
    const ws = new WebSocket(`${this.url}${sep}token=${encodeURIComponent(this.token)}`);
    this.ws = ws;
    this.#setStatus(this.everConnected ? 'reconnecting' : 'connecting');
    ws.onopen = () => this.#onOpen().catch((e) => { this.#emit('error', { message: e.message }); ws.close(); });
    ws.onmessage = (ev) => this.#onMessage(ev.data);
    ws.onclose = (ev) => {
      for (const { reject } of this.pendingRpc.values()) reject(new Error('connection closed'));
      this.pendingRpc.clear();
      if (this.closedByUser) return;
      if (ev.code === 1006 && !this.everConnected && this.retry > 2) this.#setStatus('unreachable');
      else this.#setStatus('reconnecting');
      const delay = Math.min(5000, 400 * 2 ** this.retry++);
      this.timer = setTimeout(() => this.connect(), delay);
    };
  }

  close() { this.closedByUser = true; clearTimeout(this.timer); this.ws?.close(); }

  /** Simulate a network drop (used by the "drop connection" button). */
  drop() { this.ws?.close(); }

  async #onOpen() {
    if (this.everConnected) {
      this.stats.reconnects++;
      const r = await this.request('reconnect', { clientId: this.clientId, lastSeenServerSeq: this.lastSeq, subscriptions: [...this.wanted].filter((u) => this.channels.has(u)) });
      if (r.type === 'replay') {
        this.stats.replays++;
        for (const env of r.actions) this.#applyEnvelope(env, true);
        for (const uri of r.missing || []) this.channels.delete(uri);
        this.#emit('recovered', { kind: 'replay', count: r.actions.length });
      } else {
        this.stats.snapshots++;
        for (const s of r.snapshots) this.#setSnapshot(s);
        this.#emit('recovered', { kind: 'snapshot', count: r.snapshots.length });
      }
      for (const ch of this.channels.values()) { ch.pending = []; ch.view = ch.confirmed; }
      // Channels wanted but never loaded (e.g. subscribed while offline):
      for (const uri of this.wanted) if (!this.channels.has(uri)) this.#subscribeNow(uri);
    } else {
      const init = await this.request('initialize', {
        protocolVersions: [PROTOCOL_VERSION, '1.0.0'], clientId: this.clientId, clientInfo: this.clientInfo, initialSubscriptions: [...this.wanted],
      });
      this.protocolVersion = init.protocolVersion;
      this.serverInfo = init.serverInfo;
      this.serverMeta = init._meta || {};
      this.lastSeq = Math.max(this.lastSeq, init.serverSeq);
      for (const s of init.snapshots) this.#setSnapshot(s);
      this.everConnected = true;
    }
    this.retry = 0;
    this.#setStatus('live');
    // Session catalog notifications are ephemeral: re-fetch after (re)connect.
    await this.refreshSessions();
    this.#emit('change', { uri: '*' });
  }

  #setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.#emit('status', { status: s });
  }

  #emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  request(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) { reject(new Error('not connected')); return; }
      const id = this.nextId++;
      this.pendingRpc.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: { channel: 'ahp-root://', ...params } }));
    });
  }

  #notify(method, params) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  #onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pendingRpc.get(msg.id);
      if (!p) return;
      this.pendingRpc.delete(msg.id);
      if (msg.error) { const e = new Error(msg.error.message); e.code = msg.error.code; e.data = msg.error.data; p.reject(e); } else p.resolve(msg.result);
      return;
    }
    switch (msg.method) {
      case 'action': this.#applyEnvelope(msg.params, false); break;
      case 'root/sessionAdded': this.sessions.set(msg.params.summary.resource, msg.params.summary); this.#emit('sessions', {}); break;
      case 'root/sessionRemoved': this.sessions.delete(msg.params.session); this.#emit('sessions', {}); break;
      case 'dim/pairingRequested':
      case 'dim/pairingResolved':
        this.#emit('pairing', msg.params);
        break;
      case 'root/sessionSummaryChanged': {
        const cur = this.sessions.get(msg.params.session);
        if (cur) this.sessions.set(msg.params.session, { ...cur, ...msg.params.changes });
        this.#emit('sessions', {});
        break;
      }
      default: break;
    }
  }

  // ── state ─────────────────────────────────────────────────────────────────

  #setSnapshot(s) {
    this.channels.set(s.resource, { confirmed: s.state, pending: [], view: s.state });
    if (s.fromSeq > this.lastSeq) this.lastSeq = s.fromSeq;
    this.#emit('change', { uri: s.resource });
  }

  #applyEnvelope(env, replay) {
    if (env.serverSeq > this.lastSeq) this.lastSeq = env.serverSeq;
    const ch = this.channels.get(env.channel);
    if (!ch) return;
    const reducer = reducerFor(env.channel);
    const mine = env.origin?.clientId === this.clientId;
    if (mine) ch.pending = ch.pending.filter((p) => p.clientSeq !== env.origin.clientSeq);
    if (env.rejectionReason) {
      if (mine) { this.stats.rejected++; this.#emit('rejected', { reason: env.rejectionReason, action: env.action }); }
    } else {
      ch.confirmed = reducer(ch.confirmed, env.action, noop);
    }
    ch.view = ch.pending.reduce((s, p) => reducer(s, p.action, noop), ch.confirmed);
    this.#emit('change', { uri: env.channel, replay });
  }

  state(uri) { return this.channels.get(uri)?.view; }
  pendingCount(uri) { return this.channels.get(uri)?.pending.length || 0; }

  // ── subscriptions & dispatch ──────────────────────────────────────────────

  subscribe(uri) {
    if (!uri || this.wanted.has(uri)) return;
    this.wanted.add(uri);
    if (this.status === 'live') this.#subscribeNow(uri);
  }

  async #subscribeNow(uri) {
    try {
      const r = await this.request('subscribe', { channel: uri });
      if (this.wanted.has(uri) && r.snapshot) this.#setSnapshot(r.snapshot);
    } catch (e) {
      this.wanted.delete(uri);
      this.#emit('error', { message: `subscribe ${uri}: ${e.message}` });
    }
  }

  unsubscribe(uri) {
    if (!this.wanted.delete(uri)) return;
    this.channels.delete(uri);
    this.#notify('unsubscribe', { channel: uri });
  }

  /** Optimistically apply and send an action (write-ahead). */
  dispatch(channel, action) {
    const clientSeq = ++this.clientSeq;
    const ch = this.channels.get(channel);
    if (ch) {
      ch.pending.push({ clientSeq, action });
      ch.view = reducerFor(channel)(ch.view, action, noop);
      this.#emit('change', { uri: channel });
    }
    this.#notify('dispatchAction', { channel, clientSeq, action });
    return clientSeq;
  }

  async refreshSessions() {
    try {
      const r = await this.request('listSessions', {});
      this.sessions = new Map(r.items.map((s) => [s.resource, s]));
      this.#emit('sessions', {});
    } catch { /* offline */ }
  }
}
