// The process reading our stdout (the Claude CLI this server was started by) can exit while an answer
// or notification is still being written. That write then fails with EPIPE, and with no 'error'
// listener Node turns it into an uncaught exception. The reader is gone, so this is an exit: counted as
// an occurrence. Any other write failure is still an error.
export function watchStdout(stream, { warn, error, exit }) {
  let gone = false;
  stream.on('error', (e) => {
    if (gone) return;
    gone = true;
    const left = e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED';
    const p = left
      ? warn(`[voice-mcp] the session closed its pipe (${e.code}); shutting down`)
      : error(`[voice-mcp] writing to the session failed: ${e.message}`);
    Promise.resolve(p).finally(() => exit(left ? 0 : 1));
  });
}
