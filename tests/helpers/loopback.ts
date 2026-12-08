import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

/**
 * A test server that no other test process can take requests from, and that takes none of theirs.
 *
 * Why: most test files `listen(0)` on the wildcard address and then call `http://127.0.0.1:<port>`.
 * The kernel lets another process bind `127.0.0.1` SPECIFICALLY on that same port (a more specific
 * address beside a wildcard is allowed), and a connection to 127.0.0.1 then goes to the more
 * specific socket: the other process's server answers, with a 404 or a hang. Proven with two
 * servers in one process (wildcard on P, then 127.0.0.1 on P: a request to 127.0.0.1:P reaches the
 * second). That is what made `scope.test.ts`, `member-directory.route.test.ts` and others fail
 * intermittently under the full parallel run; several test files that bind 127.0.0.1 specifically
 * (billing, media, and until now some sandbox files) are the takers.
 *
 * So these servers bind the IPv6 loopback `::1` specifically and are called there: nothing else in
 * the suite binds `::1`, two specific binds of one address and port cannot coexist, and an IPv6
 * socket never receives a connection made to 127.0.0.1. A machine with no IPv6 loopback falls back
 * to 127.0.0.1 (bound specifically, so at least our own requests stay ours).
 */
const HOSTS = ["::1", "127.0.0.1"] as const;

/** An Express app, or anything else that listens the same way. */
interface Listenable {
  listen(port: number, hostname: string): Server;
}

const listenOn = (app: Listenable, host: string): Promise<Server> =>
  new Promise((resolve, reject) => {
    const server = app.listen(0, host);

    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });

export const listenLoopback = async (
  app: Listenable
): Promise<{ server: Server; origin: string }> => {
  let lastError: unknown;

  for (const host of HOSTS) {
    try {
      const server = await listenOn(app, host);
      const { port } = server.address() as AddressInfo;

      return { server, origin: `http://${host.includes(":") ? `[${host}]` : host}:${port}` };
    } catch (error) {
      const code = (error as { code?: string }).code;

      if (code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT") throw error;
      lastError = error;
    }
  }

  throw lastError;
};

export const closeServer = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    // Keep-alive connections would hold close() open until they time out.
    server.closeAllConnections?.();
  });
