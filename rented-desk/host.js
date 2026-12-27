// The session host on the rented Mac (README.md). The rules: which commands it runs, how a session's turns are
// published, when one is closed. Everything outside (the database, claude, git, the clock) is passed in, so the
// tests run these rules with none of it.
import { missedByChannel } from '../orchestrator/src/heard.js';
import { checkCommand } from '../orchestrator/src/desksign.js';
import { RESTARTED_MARKER } from '../orchestrator/src/route.js';

export const REPO = 'non-local-frame';
export const rowId = (session) => `hub-${REPO}-${session}`;
const sessionOf = (id) => (String(id || '').startsWith(`hub-${REPO}-`) ? String(id).slice(`hub-${REPO}-`.length) : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODELS = ['opus', 'sonnet', 'haiku', 'fable'];

export const MAX_SESSIONS = 3;
export const MIN_FREE_PCT = 25;             // of memory: the picture jobs hold up to 3 GB of the 16
export const IDLE_MS = 30 * 60e3;
export const LATE_MS = 120e3;               // its sender took it to another machine long before this

export class Host {
  /**
   * db: claim() finish(id, ok, detail) publish(session, {resident, working, answers, reply}) sessions() beat(n, memPct, loginExpires)
   * start({session, model, resume, dir}, on) -> {send(id, text), interrupt(), stop()}; on = {took(id), result(text, failed), exit(why)}
   * work: prepare(session) -> dir; handBack(session) -> a label for what was handed back, or null
   */
  constructor({ db, start, work, freePct, loginExpires = () => null, relisten = () => {}, log = console, now = Date.now, signers }) {
    Object.assign(this, { db, start, work, freePct, loginExpires, relisten, log, now, signers });
    this.running = new Map();   // session -> {proc, sent: [ids], last, working, at, model}
    this.draining = null;
    this.again = false;
    this.heard = new Map();     // command ids the bell rang for -> when
    this.subscribedAt = 0;
  }

  /** Take and run what is waiting. One at a time; a bell during a pass means one more pass. */
  drain() {
    if (this.draining) { this.again = true; return this.draining; }
    this.draining = (async () => {
      do {
        this.again = false;
        const batch = await this.db.claim();
        // Lateness is judged as of the claim: a command that then waits behind a slow one in this batch
        // (a first fetch of the repo takes minutes) was taken in time.
        const claimedAt = this.now();
        this.checkHeard(batch);
        for (const cmd of batch) await this.take(cmd, claimedAt);
      } while (this.again);
    })().finally(() => { this.draining = null; });
    return this.draining;
  }

  /** The channel came (`since`, a time) or went (0). */
  channel(since) { this.subscribedAt = since; }

  /** A command the bell rang for. */
  rang(id) {
    this.heard.set(id, this.now());
    for (const [k, at] of this.heard) if (this.now() - at > 3600e3) this.heard.delete(k);
  }

  /** A command left while the bell was SUBSCRIBED that it never rang for: the channel is silent while it
   *  still reads as healthy, and nothing but this says so. Reported, and the channel joined again. */
  checkHeard(batch) {
    const missed = batch.filter((c) => missedByChannel(c, this.heard, this.subscribedAt, this.now()));
    if (!missed.length) return;
    this.log.error(`[rented-desk] bell deaf while SUBSCRIBED: ${missed.map((c) => `${c.id} (${c.kind})`).join(', ')} never rang; rejoining`);
    this.relisten();
  }

  async take(cmd, claimedAt = this.now()) {
    let ok = true, detail;
    try { detail = await this.run(cmd, claimedAt); } catch (e) {
      ok = false; detail = e.message;
      // A shortage is an ordinary answer: the sender takes the work to the next machine.
      if (e.shortage) this.log.log(`[rented-desk] ${cmd.id} (${cmd.kind}) not taken: ${detail}`);
      else this.log.error(`[rented-desk] ${cmd.id} (${cmd.kind}) failed: ${detail}`);
    }
    try {
      if (!(await this.db.finish(cmd.id, ok, detail))) this.log.error(`[rented-desk] ${cmd.id}: its answer was not recorded`);
    } catch (e) { this.log.error(`[rented-desk] answering ${cmd.id}: ${e.message}`); }
  }

  async run(cmd, claimedAt = this.now()) {
    const v = checkCommand(cmd, { ...(this.signers ? { signers: this.signers } : {}), now: this.now() });
    if (v.refused) throw new Error(`refused: ${v.refused}`);
    const p = cmd.payload || {};
    if (p.target !== 'rented') throw new Error('refused: it is for another machine');
    if (claimedAt - Date.parse(cmd.created) > LATE_MS) throw new Error('refused: it waited too long, and its sender has gone elsewhere');
    if (cmd.kind === 'open_session') {
      if (p.name !== REPO) throw new Error(`refused: only ${REPO} runs here`);
      if (/^\s*incident/i.test(p.label || '')) throw new Error('refused: incident work does not run here');
      if (!UUID.test(cmd.id)) throw new Error('refused: unusable id');
      await this.room();
      await this.launch(cmd.id, { model: p.model });
      if (p.prompt) this.say(cmd.id, cmd.id, p.prompt);
      await this.publish(cmd.id);
      return `launched ${rowId(cmd.id)}`;
    }
    const session = sessionOf(p.session);
    if (!session || !UUID.test(session)) throw new Error('refused: that session is not one of this machine');
    const live = this.running.get(session);
    switch (cmd.kind) {
      case 'follow_up':
      case 'resume_session': {
        if (!live) {
          const known = (await this.db.sessions()).find((s) => s.session === session);
          if (!known) throw new Error('no such session here');
          await this.room();
          await this.launch(session, { model: known.model, resume: true });
        }
        if (p.prompt) this.say(session, cmd.id, p.prompt);
        await this.publish(session);
        return `${live ? 'already running' : 'resumed'} ${rowId(session)}${p.prompt ? ', words sent' : ''}`;
      }
      case 'interrupt_session':
        if (!live) throw new Error('that session is not running');
        live.interrupted = live.working;
        live.proc.interrupt();
        return 'stopped its turn';
      case 'end_session':
        await this.close(session, 'asked to');
        return `parked ${rowId(session)}`;
      case 'rename_session':
        return 'named';     // the name is on its row, which the sender has written
      default:
        throw new Error(`refused: ${cmd.kind} does not run here`);
    }
  }

  async room() {
    const no = (why) => Object.assign(new Error(why), { shortage: true });
    const ends = this.loginExpires();
    if (!ends || Date.parse(ends) < this.now()) throw new Error(ends ? 'its Claude login has expired' : 'it has no Claude login');
    if (this.running.size >= MAX_SESSIONS) {
      const idle = [...this.running].filter(([, s]) => !s.working).sort((a, b) => a[1].at - b[1].at)[0];
      if (!idle) throw no(`${MAX_SESSIONS} sessions are working here`);
      await this.close(idle[0], 'making room');
    }
    const free = await this.freePct();
    if (free != null && free < MIN_FREE_PCT) throw no(`only ${free}% of its memory is free`);
  }

  async launch(session, { model, resume = false } = {}) {
    const dir = await this.work.prepare(session);
    const s = { sent: [], last: null, working: false, at: this.now(), stopping: false };
    s.proc = this.start({ session, dir, resume, model: MODELS.includes(model) ? model : 'opus' }, {
      took: (id) => { s.last = id; s.sent = s.sent.filter((x) => x !== id); },
      result: (text, failed) => this.turnEnded(session, s, text, failed),
      exit: (why) => this.exited(session, s, why),
    });
    this.running.set(session, s);
  }

  say(session, id, text) {
    const s = this.running.get(session);
    s.sent.push(id);
    s.working = true;
    s.at = this.now();
    s.proc.send(id, String(text));
  }

  publish(session, extra = {}) {
    const s = this.running.get(session);
    return this.db.publish(session, { resident: !!s, working: !!s?.working, ...extra });
  }

  /** A turn finished: what it committed is handed back first, so the published reply can name it. */
  async turnEnded(session, s, text, failed = false) {
    // A stopped turn ends as an error, with a diagnostic for its text.
    if (failed && s.interrupted) text = 'Stopped';
    else if (failed) this.log.error(`[rented-desk] ${session}: claude answered an error: ${String(text).slice(0, 300)}`);
    s.interrupted = false;
    const answers = s.last ?? s.sent.shift() ?? null;
    s.last = null;
    s.working = s.sent.length > 0;      // words it has not read yet start another turn
    s.at = this.now();
    let label = null;
    try { label = await this.work.handBack(session); } catch (e) { this.log.error(`[rented-desk] handing back ${session}'s commits: ${e.message}`); }
    const reply = [String(text || '').trim(), label].filter(Boolean).join('\n\n') || '(no reply)';
    try { await this.publish(session, { answers, reply }); } catch (e) { this.log.error(`[rented-desk] publishing ${session}'s reply: ${e.message}`); }
  }

  async exited(session, s, why) {
    if (this.running.get(session) !== s) return;
    this.running.delete(session);
    if (!s.stopping) this.log.error(`[rented-desk] ${session} ended by itself${s.working ? ' in the middle of a turn' : ''}: ${why}`);
    try { await this.db.publish(session, { resident: false, working: false }); } catch (e) { this.log.error(`[rented-desk] parking ${session}: ${e.message}`); }
  }

  async close(session, why) {
    const s = this.running.get(session);
    if (s) { s.stopping = true; this.running.delete(session); await s.proc.stop(); this.log.log(`[rented-desk] closed ${session}: ${why}`); }
    try { await this.work.handBack(session); } catch (e) { this.log.error(`[rented-desk] handing back ${session}'s commits: ${e.message}`); }
    await this.db.publish(session, { resident: false, working: false });
  }

  /** The loop: park what has gone quiet, say the machine is here. Returns once the beat is written. */
  async tick() {
    for (const [id, s] of [...this.running]) if (!s.working && this.now() - s.at > IDLE_MS) await this.close(id, 'idle');
    await this.db.beat(this.running.size, 100 - ((await this.freePct()) ?? 100), this.loginExpires());
  }

  /** After a start: a session cut off in the middle of a turn carries on, and an idle one is parked. */
  async recover() {
    for (const r of await this.db.sessions()) {
      if (!r.resident) continue;
      if (!r.working) { await this.db.publish(r.session, { resident: false, working: false }); continue; }
      this.log.error(`[rented-desk] ${r.session} was mid-turn when this host stopped; resuming it`);
      try {
        await this.room();
        await this.launch(r.session, { model: r.model, resume: true });
        this.say(r.session, null, RESTARTED_MARKER('the rented Mac'));
      } catch (e) {
        this.log.error(`[rented-desk] resuming ${r.session}: ${e.message}`);
        await this.db.publish(r.session, { resident: false, working: false });
      }
    }
  }
}
