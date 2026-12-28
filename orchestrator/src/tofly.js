// A command a machine cannot run in time, sent to Fly. Shared by the Mac (commands.js) and pi-desk; the
// database and the mirror are passed in.
import { flyCommandFor, handedVerdict, MACHINE_OF_WORKER, presenceReady } from './route.js';

/**
 * `from` / `worker` / `tag`: this machine, its desk worker name, its log tag.
 * readRow(session), residents(claudeId) -> every resident row of a conversation, on any machine;
 * patchIf(id, status, patch) -> the rows changed; presence(worker) -> its heartbeat row;
 * mirrorUp(row); wakeFly(); insert(kind, payload) -> id; recordDone(cmd, detail); finish(id, status, detail);
 * deadLetter(cmd, why).
 *
 * A resume or a follow-up moves its conversation. A copy of it already running somewhere else gets the
 * words instead, since a second one would write the same transcript, and the row is claimed only while it
 * still reads as it was read. A row claimed for a move that could not be asked for is put back.
 */
export async function sendToFly(cmd, why, status, io, { again = false } = {}) {
  const p = cmd.payload || {};
  const say = (m) => console.error(`[${io.tag}] ${cmd.id} (${cmd.kind}) ${why}${m}`);
  const dead = async (detail, reason) => {
    await io.finish(cmd.id, status, detail).catch((e) => console.error(`[${io.tag}] finish:`, e.message));
    await io.deadLetter(cmd, reason).catch((e) => console.error(`[${io.tag}] dead letter:`, e.message));
  };
  let claimed = null, id, target = 'fly';
  try {
    const row = ['resume_session', 'follow_up'].includes(cmd.kind) ? await io.readRow(String(p.session || '').trim()) : null;
    const fly = flyCommandFor(cmd, row, io.from);
    if (!fly) {
      say(', and it cannot move to Fly — dead-lettered');
      return await dead(why, why);
    }
    if (row && fly.kind === 'resume_mirrored') {
      for (const held of (await io.residents(row.claude_session_id)).filter((r) => r.id !== row.id)) {
        const machine = MACHINE_OF_WORKER[held.worker];
        const up = machine && (machine === io.from || machine === 'fly' || presenceReady(await io.presence(held.worker)));
        if (up) {
          const words = p.prompt || p.attachments?.length;
          if (!words) {
            await io.recordDone(cmd, `its conversation is already running as ${held.id}`);
            return;
          }
          if (machine === 'fly') await io.wakeFly();
          id = await io.insert('follow_up', { ...p, target: machine, session: held.id, msg: p.msg || cmd.id });
          target = machine;
          break;
        }
        // Its machine is away: that copy is given up like any other whose machine stopped answering.
        await io.patchIf(held.id, 'resident', { status: 'transferred', ended: new Date().toISOString(), working: false });
      }
    }
    if (!id) {
      await io.wakeFly();   // before anything is marked
      if (row && fly.kind === 'resume_mirrored') {
        if (row.worker === io.worker && row.transcript_path) {
          await io.mirrorUp(row).catch((e) => console.error(`[${io.tag}] mirroring ${row.id} up before moving it to Fly failed:`, e.message));
        }
        // The row is marked first, so the machine it was on closes its copy.
        const won = await io.patchIf(row.id, row.status, { status: 'transferred', ended: new Date().toISOString(), working: false });
        if (!won.length) {
          if (again) throw new Error(`${row.id} kept changing hands`);
          return await sendToFly(cmd, why, status, io, { again: true });   // read again: whoever took it gets the words
        }
        claimed = row;
      }
      id = await io.insert(fly.kind, fly.payload);
    }
  } catch (e) {
    if (claimed) {
      await io.patchIf(claimed.id, 'transferred', { status: claimed.status, ended: claimed.ended || null, working: claimed.working === true })
        .catch((e2) => console.error(`[${io.tag}] restoring ${claimed.id} after a failed move to Fly:`, e2.message));
    }
    say(`, and sending it to Fly failed (${e.message}) — dead-lettered`);
    return await dead(`${why}; Fly: ${e.message}`, `${why}; sending it to Fly failed: ${e.message}`);
  }
  // Past the send, a failed write is only a failed write: dead-lettered here, the work would be offered twice.
  await io.recordDone(cmd, handedVerdict(target, id, why));
  say(` — ${handedVerdict(target, id)}`);
}
