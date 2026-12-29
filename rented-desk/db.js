// The `rented-desk` sign-in (data-layer README § Service logins, migration 00403): five functions, a bell and a bucket it
// can add to. It has no grant on the tables behind them.
import { createClient } from '@supabase/supabase-js';
import WebSocket from 'ws';

const SIGNED_IN_FOR_MS = 45 * 60e3;   // a token lasts an hour

export function database(env, { create = createClient, log = console, now = Date.now } = {}) {
  const sb = create(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false }, realtime: { transport: WebSocket } });
  let at = 0, signing = null, channel = null;
  let upAt = 0, downAt = 0;     // when the bell last came up, and went down (0 while it is up)

  async function signIn() {
    if (now() - at < SIGNED_IN_FOR_MS) return;
    signing ??= (async () => {
      const { data, error } = await sb.auth.signInWithPassword({ email: env.SUPABASE_SVC_EMAIL, password: env.SUPABASE_SVC_PASSWORD });
      if (error) throw new Error(`signing in: ${error.message}`);
      at = now();
      await sb.realtime.setAuth(data.session.access_token);
    })().finally(() => { signing = null; });
    await signing;
  }
  async function rpc(name, args) {
    await signIn();
    const { data, error } = await sb.rpc(`rented_desk_${name}`, args);
    if (error) throw new Error(`rented_desk_${name}: ${error.message}`);
    return data;
  }

  return {
    signIn,
    claim: async () => (await rpc('claim')) || [],
    finish: (id, ok, detail) => rpc('finish', { p_id: id, p_ok: ok, p_detail: String(detail || '') }),
    publish: (session, { resident, working, answers = null, reply = null }) =>
      rpc('session', { p_session: session, p_resident: resident, p_working: working, p_answers: answers, p_reply: reply }),
    sessions: async () => (await rpc('sessions')) || [],
    beat: (n, memPct, loginExpires) => rpc('beat', { p_sessions: n, p_mem_pct: memPct, p_login_expires_at: loginExpires }),
    upload: async (name, body) => {
      await signIn();
      const { error } = await sb.storage.from('rented-desk').upload(name, body, { contentType: 'application/octet-stream' });
      // The same commit sent twice (the host restarted between) is already there.
      if (error && !/already exists|duplicate/i.test(error.message)) throw new Error(`uploading ${name}: ${error.message}`);
    },
    /** Ring `onBell` for each command left here, and `onState(healthy)` as the channel comes and goes. */
    async listen(onBell, onState) {
      await signIn();
      if (channel) await sb.removeChannel(channel);
      const mine = sb.channel(`rented-desk-bell-${now()}`)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'rented_desk_bell' }, (m) => onBell(m.new?.command_id))
        .subscribe((state, err) => {
          if (channel !== mine) return;     // one that was replaced
          const up = state === 'SUBSCRIBED';
          // Supabase drops a socket now and then and the library joins again by itself: the drop is the occurrence,
          // and the line for its return says how long nothing rang.
          if (!up) {
            log.warn(`[rented-desk] bell: ${state}${err ? ` ${err.message}` : ''}`);
            downAt ||= now();
          } else {
            if (downAt) log.log(`[rented-desk] ${new Date(now()).toISOString()} bell: back after ${((now() - downAt) / 1e3).toFixed(1)} s${upAt ? `; it had held ${Math.round((downAt - upAt) / 1e3)} s` : ''}`);
            downAt = 0;
            upAt = now();
          }
          onState(up);
        });
      channel = mine;
    },
  };
}
