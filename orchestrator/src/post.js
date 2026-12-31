// One small POST that has to land within seconds, sent so that one bad connection does not lose it.
//
// Some new connections from the Mac to a Fly host are accepted and then carry nothing: the TLS hello goes
// unanswered for about 12 s, or for good, while other connections work. So the connection is kept open between
// posts, which leaves few handshakes to go wrong, and a post with no answer after `again` ms is sent once more
// on a connection of its own. The first answer wins. The receiver must not mind two copies.
//
// Every attempt says which step it reached, because "no answer" alone cannot tell a lookup from a handshake.
import http from 'node:http';
import https from 'node:https';

export const AGAIN_MS = 1500;

/**
 * A sender for `url`. `post(body)` resolves to { status, rescued }, where `rescued` is null, or how the first
 * attempt stood when the second one landed. It rejects with a TimeoutError after `timeout`, or with the last
 * attempt's own error; either carries `steps`, what became of each attempt.
 */
export function poster(url, { headers = {}, timeout = 5000, again = AGAIN_MS } = {}) {
  const lib = url.startsWith('https:') ? https : http;
  const agent = new lib.Agent({ keepAlive: true, maxFreeSockets: 1 });

  function attempt(body, fresh) {
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    const a = { step: 'waiting for a connection', at: 0, kept: false, error: null };
    const reach = (step) => { a.step = step; a.at = ms(); };
    a.says = () => `${a.kept ? 'kept' : 'new'} connection: ${a.error ? `${a.error.code || a.error.message} while ` : ''}`
      + `${a.step} (from ${a.at} ms to ${ms()} ms)`;
    // The second attempt never shares the first one's connection: it opens its own and closes it after.
    const req = lib.request(url, { method: 'POST', agent: fresh ? false : agent,
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } });
    a.done = new Promise((resolve, reject) => {
      req.once('socket', (s) => {
        if (req.reusedSocket) { a.kept = true; return reach('waiting for the answer'); }
        reach('looking up the name');
        s.once('lookup', () => reach('connecting'));
        s.once('connect', () => reach(lib === https ? 'waiting for the TLS handshake' : 'waiting for the answer'));
        s.once('secureConnect', () => reach('waiting for the answer'));
      });
      req.once('response', (res) => {
        res.once('error', reject);
        res.once('end', () => resolve(res.statusCode));
        res.resume();   // read to the end, or the connection cannot be used again
      });
      // `on`: a request stopped after it failed can raise a second error, which would end the process.
      req.on('error', (e) => { a.error ||= e; reject(e); });
    });
    a.stop = () => req.destroy();
    req.end(body);
    return a;
  }

  function post(body) {
    return new Promise((resolve, reject) => {
      const tries = [];
      let over = false, failed = 0;
      const end = (fn, v) => {
        over = true;
        clearTimeout(second); clearTimeout(limit);
        fn(v);
        for (const t of tries) if (!t.landed) t.stop();   // its connection is not used again
      };
      const fail = (e) => { e.steps = tries.map((t) => t.says()).join('; '); end(reject, e); };
      const start = (fresh) => {
        const t = attempt(body, fresh);
        tries.push(t);
        t.done.then((status) => {
          t.landed = true;
          if (!over) end(resolve, { status, rescued: t === tries[0] ? null : tries[0].says() });
        }, (e) => {
          if (over) return;
          failed++;
          if (tries.length === 1) { clearTimeout(second); start(true); } else if (failed === tries.length) fail(e);
        });
      };
      const second = setTimeout(() => start(true), again);
      const limit = setTimeout(() => {
        fail(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
      }, timeout);
      start(false);
    });
  }
  return { post, close: () => agent.destroy() };
}
