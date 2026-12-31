// What a session's agents are doing, the moment they do it: sessionWatch.js for the transcripts an Agent call
// writes. Each agent is a list of its own on the hub (status-hub routes/agents.js), opened from its row in the
// session's conversation.
//
// Claude Code keeps two files per agent in `<conversation>/subagents/`: `agent-<id>.jsonl`, its transcript, and
// `agent-<id>.meta.json`, a sidecar written at launch and rewritten when it ends. The folder is watched, so an
// agent is followed whether or not its session is in a turn. The sidecar decides whether it has ended: most
// transcripts end on a tool call (`SubagentHandback`, which carries the report), with no `end_turn` to go by.
//
// ONE NUMBERED LIST PER AGENT, READ FROM ITS TRANSCRIPT'S FIRST LINE. Reading the same file always numbers the
// same way, so the hub's answer to every post (`{ have }`, how far its list goes) is all the state there is:
// what it is missing is sent, whichever side restarted.
import fs from 'node:fs';
import nodePath from 'node:path';
import { config } from './config.js';

const DEBOUNCE_MS = 150;
// An agent whose transcript was last written longer ago than this when a watch starts is history, not read.
const RECENT_MS = 24 * 3600 * 1000;
const CHUNK = 1024 * 1024;
const BATCH = 200;                      // events in one post
const UNHEARD_MS = 10 * 60 * 1000;      // how long the hub may take nothing of an agent before that is an error
// A process record's start and a sidecar's mtime are two clocks reading one launch.
const START_SLACK_MS = 5000;

const isAgentFile = (f) => /^agent-[\w-]+\.meta\.json$/.test(f);
const FORK_NOTE = /^\s*<fork-boilerplate>[\s\S]*?<\/fork-boilerplate>\s*/;

export async function pushAgent(body) {
  if (!config.HUB_URL || !config.HUB_TOKEN) return null;
  try {
    const r = await fetch(`${config.HUB_URL}/api/session-agent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Token': config.HUB_TOKEN },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) { console.warn(`[agentWatch] hub answered an agent's steps with ${r.status}`); return null; }
    return await r.json();
  } catch (e) { console.warn('[agentWatch] sending an agent\'s steps failed (will retry):', e.message); return null; }
}

export const newAgent = (id, meta = {}) => ({
  id, meta, offset: 0, rest: Buffer.alloc(0), events: [], started: null, last: null, state: 'running',
  prompted: false, pending: null, st: { id: `agent:${id}`, said: null, queue: [], echo: null, turn: null, onActivity() {} },
});

const say = (a, ev) => a.events.push({ ...ev, n: a.events.length + 1 });

/** The words an agent ended on. Text is only known to be its answer once nothing follows it. */
export function settleReply(a) {
  if (a.pending) say(a, { state: 'reply', text: a.pending.text.join('\n\n') });
  a.pending = null;
}

/** One record of an agent's transcript, onto its list. `step` is sessionWatch's own reader. */
export function agentStep(a, d, step) {
  if (typeof d.timestamp === 'string') { a.started ||= d.timestamp; a.last = d.timestamp; }
  const blocks = Array.isArray(d.message?.content) ? d.message.content : [];
  if (d.type === 'user' && !(blocks.length && blocks.every((b) => b?.type === 'tool_result'))) {
    settleReply(a);
    a.prompted = true;
  }
  const handed = [];
  if (d.type === 'assistant') {
    for (const b of blocks) {
      if (b?.type === 'text' && String(b.text || '').trim()) {
        if (a.pending && a.pending.id !== d.message.id) settleReply(a);
        (a.pending ||= { id: d.message.id, text: [] }).text.push(b.text.trim());
      } else if (b?.type === 'tool_use') {
        a.pending = null;                                      // `step` says those words, ahead of the call
        if (b.name === 'SubagentHandback') handed.push(String(b.input?.message || ''));
      }
    }
  }
  step(a.st, d, (ev) => {
    // A fork's transcript opens with its parent's own last message, the Agent call that made it.
    if (!a.prompted) return;
    if (ev.state === 'tool' && /^SubagentHandback\b/.test(ev.text)) {
      const text = handed.shift();
      if (text && text.trim()) say(a, { state: 'reply', text: text.trim() });
      return;
    }
    if (ev.state === 'said') {
      const text = ev.text.replace(FORK_NOTE, '').trim();
      if (text) say(a, { state: 'said', text, id: ev.id });
      return;
    }
    if (ev.state === 'text' || ev.state === 'tool') say(a, { state: ev.state, text: ev.text, ...(ev.call ? { call: ev.call } : {}) });
  }, false);
}

/** Whether an agent is over, by its sidecar. `since` is when its session's process started: an agent launched
 *  before that belongs to a process that died with it running and never wrote its end. */
export function stateOf(meta, launchedMs, since) {
  if (meta.stoppedByUser || meta.sweptByStop) return 'stopped';
  if (meta.finished) return 'done';
  return since && launchedMs < since - START_SLACK_MS ? 'stopped' : 'running';
}

/** Reads what was added to an agent's transcript, a megabyte at a time so a long one never holds the process. */
export async function readMore(a, file, step) {
  let fh;
  try { fh = await fs.promises.open(file, 'r'); }
  catch (e) { if (e.code !== 'ENOENT') console.warn('[agentWatch] opening %s:', file, e.message); return; }
  try {
    for (;;) {
      const buf = Buffer.allocUnsafe(CHUNK);
      const { bytesRead } = await fh.read(buf, 0, CHUNK, a.offset);
      if (!bytesRead) return;
      a.offset += bytesRead;
      let all = Buffer.concat([a.rest, buf.subarray(0, bytesRead)]);
      let nl;
      let from = 0;
      while ((nl = all.indexOf(10, from)) >= 0) {
        const line = all.toString('utf8', from, nl);
        from = nl + 1;
        if (!line.trim()) continue;
        let d;
        try { d = JSON.parse(line); } catch { continue; }
        agentStep(a, d, step);
      }
      a.rest = Buffer.from(all.subarray(from));
    }
  } finally { await fh.close(); }
}

/** Sends the hub what it is missing of an agent. False when it did not take it (the next pass sends it again). */
export async function sendAgent(a, session, send = pushAgent) {
  for (;;) {
    const state = a.state, total = a.events.length;
    if (a.have === total && a.told === state) return true;
    const events = a.have == null ? [] : a.events.slice(a.have, a.have + BATCH);
    const r = await send({ session, total, events, agent: {
      id: a.id, call: a.meta.toolUseId || null, parent: a.meta.parentAgentId || null,
      label: String(a.meta.description || a.meta.agentType || '').slice(0, 200),
      state, started: a.started, ended: state === 'running' ? null : a.last } });
    if (!r || !Number.isInteger(r.have)) return false;
    // The hub took nothing of what was sent: sending it again at once would go on for good.
    if (events.length && r.have === a.have) return false;
    a.have = Math.min(r.have, total);
    if (a.have === total) a.told = state;
  }
}

/**
 * Follows the agents of one session. `step` is sessionWatch's reader (handed in, since that module holds this
 * one). `since` is when the session's process started, ms, when known. Answers `{ look, stop }`: `look` is the
 * net the reconcile tick runs, for an event the file watcher dropped or a post the hub did not take.
 */
export function watchAgents(session, transcriptPath, step, { since = 0, send = pushAgent } = {}) {
  const conv = transcriptPath.replace(/\.jsonl$/, ''), dir = nodePath.join(conv, 'subagents');
  const agents = new Map();
  const attached = Date.now();
  let watcher = null, watching = null, timer = null, running = null, again = false, stopped = false;

  // The folder appears with the session's first agent, so until then the nearest folder above it is watched.
  function aim() {
    if (stopped) return;
    const at = [dir, conv, nodePath.dirname(conv)].find((p) => fs.existsSync(p));
    if (!at || at === watching) return;
    try { watcher?.close(); } catch { /* already gone */ }
    watcher = watching = null;
    try {
      watcher = fs.watch(at, () => { if (watching !== dir) aim(); if (watching === dir) soon(); });
      watching = at;
      watcher.on('error', (e) => { console.warn('[agentWatch] watching %s failed (the next pass re-attaches):', at, e.message); watcher = watching = null; });
    } catch (e) { if (e.code !== 'ENOENT') console.warn('[agentWatch] watching %s:', at, e.message); }
    if (watching && watching !== dir && fs.existsSync(nodePath.join(watching, nodePath.relative(watching, dir).split(nodePath.sep)[0]))) aim();
  }
  function soon() { if (!timer && !stopped) timer = setTimeout(() => { timer = null; look(); }, DEBOUNCE_MS); }

  async function one(f) {
    const id = f.slice('agent-'.length, -'.meta.json'.length), file = nodePath.join(dir, `agent-${id}.jsonl`);
    let a = agents.get(id);
    if (a === null) return;                                    // history, left alone
    let m, log;
    try { m = fs.statSync(nodePath.join(dir, f)); } catch { return; }
    try { log = fs.statSync(file); } catch { log = null; }     // the sidecar is written first
    if (!a) {
      if (Math.max(m.mtimeMs, log ? log.mtimeMs : 0) < attached - RECENT_MS) { agents.set(id, null); return; }
      agents.set(id, a = newAgent(id));
    }
    if (a.metaAt !== m.mtimeMs) {
      try { a.meta = JSON.parse(fs.readFileSync(nodePath.join(dir, f), 'utf8')); a.metaAt = m.mtimeMs; }
      catch { again = true; return; }                          // read while it was being written
    }
    // Its state first, then its transcript: words written before the end are then never read after it.
    const state = stateOf(a.meta, m.mtimeMs, since);
    if (log && log.size > a.offset) await readMore(a, file, step);
    if (state !== 'running') settleReply(a);
    a.state = state;
    if (a.have === a.events.length && a.told === a.state) return;
    if (await sendAgent(a, session, send)) { a.unheard = 0; return; }
    a.unheard ||= Date.now();
    if (Date.now() - a.unheard > UNHEARD_MS && !a.raised) {
      a.raised = true;
      console.error(`[agentWatch] the hub has taken nothing of an agent for ${Math.round(UNHEARD_MS / 60000)} minutes\nsession ${session}, agent ${id}: ${a.have ?? 'none'} of ${a.events.length} events`);
    }
  }

  function look() {
    if (stopped) return Promise.resolve();
    if (running) { again = true; return running; }
    running = (async () => {
      for (let i = 0; i < 20; i++) {
        again = false;
        let files = [];
        try { files = fs.readdirSync(dir).filter(isAgentFile); }
        catch (e) { if (e.code !== 'ENOENT') console.warn('[agentWatch] reading %s:', dir, e.message); }
        // Side by side: one agent's long backlog does not hold up another's live steps.
        await Promise.all(files.map((f) => one(f).catch((e) => console.error('[agentWatch] following an agent:', e))));
        if (!again || stopped) break;
        await new Promise((r) => setTimeout(r, DEBOUNCE_MS));
      }
    })().finally(() => { running = null; });
    return running;
  }

  aim();
  look();
  return {
    look: () => { aim(); return look(); },
    stop() { stopped = true; clearTimeout(timer); try { watcher?.close(); } catch { /* already gone */ } watcher = null; },
  };
}
