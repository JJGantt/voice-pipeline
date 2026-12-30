// How long a new connection may take before Node gives up on that address and tries the host's next one.
//
// Node allows 250 ms. A host on Fly answers with one IPv4 and one IPv6 address, and a home network with no
// IPv6 route refuses the second at once, so a single connect slower than 250 ms (a busy Wi-Fi moment) fails the
// whole request: `fetch failed`, cause an AggregateError with code ETIMEDOUT and no message, which reads
// exactly like the network being down. Under the 5 s a /live beat is given (live.js), so the second address
// still gets its turn. Imported for its effect by the long-running hosts (server.js, pi-desk).
import net from 'node:net';

export const CONNECT_ATTEMPT_MS = 2500;
net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_MS);
