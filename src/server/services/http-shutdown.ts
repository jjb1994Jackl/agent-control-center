import type { Server } from 'node:http';
import type { Socket } from 'node:net';

/** Install before listen() to include idle, half-open and upgraded sockets. */
export function manageHttpServers(servers: readonly Server[], dispose: () => Promise<void>, graceMs = 2000) {
  const sockets = new Set<Socket>();
  let stopping: Promise<void> | undefined;
  const connected = (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (stopping) socket.destroy();
  };
  for (const server of servers) server.on('connection', connected);

  return function close(): Promise<void> {
    if (stopping) return stopping;
    stopping = Promise.resolve().then(async () => {
      // Refuse new connections immediately. Give active responses a short window to flush.
      const closing = servers.map(server => new Promise<void>((resolve, reject) => {
        server.close(err => {
          if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
          else resolve();
        });
        server.closeIdleConnections();
      }));
      const forceSockets = () => {
        for (const server of servers) server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
      };
      const deadline = setTimeout(forceSockets, graceMs);
      try {
        const results = await Promise.allSettled([...closing, Promise.resolve().then(dispose)]);
        const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Could not close Agent Control Center');
      } finally {
        clearTimeout(deadline);
        forceSockets();
        for (const server of servers) server.off('connection', connected);
      }
    });
    return stopping;
  };
}
