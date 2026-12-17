// The way to Postgres for EVERY project, from a machine that is not on the server's own network.
// Postgres itself stays closed to the internet. A machine opens a WebSocket here and:
//   1. proves it holds the private key of one of the machines below. It signs a number made for this
//      one connection, so nothing that was overheard or kept can be used again;
//   2. may connect as any project's ordinary user, with that user's password. An admin user (letta,
//      postgres, or any made later) is refused before a byte of it reaches Postgres.
// A new project needs nothing here. Only PUBLIC keys are here: to let a machine in, add its line; to
// shut one out, delete its line; then deploy.
// The machine's side: genshape3d_nvidia/src/dbPath.js, and the door every app uses, agent_skill/db/door.cjs.
import type { Server } from 'http';
import { createPublicKey, randomBytes, verify } from 'crypto';
import net from 'net';
import { WebSocket, WebSocketServer } from 'ws';

const machines: Record<string, string> = {
  'win-3090': 'MCowBQYDK2VwAyEAg967rTTySURv8ry5dOZLZZ3d5Wg2+0X/pJEKtTkBrew=',
};

const pathName = '/api/db-path';
const signedPrefix = 'genshape3d-db-path:';
const mostConnections = 60;
const proveWithinMs = 8000;
const pingEveryMs = 30000;
const startupVersion = 196608; // Postgres protocol 3.0
const mostStartupBytes = 4096;

function isProved(text: string, nonce: string): string | null {
  try {
    const { machine, signature } = JSON.parse(text);
    if (typeof machine !== 'string' || typeof signature !== 'string' || !Object.prototype.hasOwnProperty.call(machines, machine)) return null;
    const key = createPublicKey({ key: Buffer.from(machines[machine], 'base64'), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(signedPrefix + nonce), key, Buffer.from(signature, 'base64')) ? machine : null;
  } catch {
    return null;
  }
}

// The first message of a Postgres connection says which user it is. Returns that user, or null when
// the message is anything but one plain request to open one database.
function readUser(message: Buffer): string | null {
  if (message.length < 9 || message.length > mostStartupBytes) return null;
  if (message.readInt32BE(0) !== message.length || message.readInt32BE(4) !== startupVersion) return null;
  const parts = message.subarray(8).toString('utf8').split('\0');
  const users: string[] = [], databases: string[] = [];
  for (let i = 0; i + 1 < parts.length && parts[i] !== ''; i += 2) {
    if (parts[i] === 'user') users.push(parts[i + 1]);
    else if (parts[i] === 'database') databases.push(parts[i + 1]);
    else if (parts[i] === 'replication') return null;
  }
  return users.length === 1 && databases.length === 1 ? users[0] : null;
}

export interface DbPathOptions {
  host: string;
  port: number;
  /** true for a user that exists and has no admin right */
  isOrdinary(user: string): Promise<boolean>;
}

export function openDbPath(server: Server, database: DbPathOptions): void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if ((req.url || '').split('?')[0] !== pathName || sockets.clients.size >= mostConnections) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => serve(ws, database));
  });
  const beat = setInterval(() => {
    for (const ws of sockets.clients) {
      if ((ws as any).isQuiet) { ws.terminate(); continue; }
      (ws as any).isQuiet = true;
      ws.ping();
    }
  }, pingEveryMs);
  server.on('close', () => clearInterval(beat));
}

function serve(ws: WebSocket, database: DbPathOptions): void {
  const nonce = randomBytes(32).toString('base64');
  let machine: string | null = null;
  let postgres: net.Socket | null = null;
  let asked = false;
  const late = setTimeout(() => { if (!postgres) ws.terminate(); }, proveWithinMs);
  const refuse = (why: string) => {
    console.warn('[db-path] refused: ' + why);
    ws.close(1008, 'refused');
  };
  ws.on('pong', () => { (ws as any).isQuiet = false; });
  ws.on('error', () => ws.terminate());
  ws.on('close', () => { clearTimeout(late); postgres?.destroy(); });
  ws.on('message', (data, isBinary) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
    if (machine === null) {
      machine = isBinary ? null : isProved(bytes.toString('utf8'), nonce);
      if (machine === null) refuse('not a known machine'); else ws.send('ready');
      return;
    }
    if (!isBinary) { refuse('unexpected text'); return; }
    if (postgres !== null) { postgres.write(bytes); return; }
    // Nothing is sent before Postgres answers the first message, so a second one now is not a client's.
    if (asked) { refuse(machine + ' did not wait'); return; }
    asked = true;
    const user = readUser(bytes);
    if (user === null) { refuse(machine + ' sent no plain request'); return; }
    database.isOrdinary(user).then((isOrdinary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!isOrdinary) { refuse(machine + ' asked for a user it may not have'); return; }
      open(bytes);
    }, () => ws.terminate());
  });
  const open = (first: Buffer) => {
    const opened = net.connect(database.port, database.host);
    postgres = opened;
    opened.setNoDelay(true);
    opened.on('data', (part) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // Wait for a slow reader instead of keeping a large answer in memory.
      ws.send(part, () => { if (ws.bufferedAmount < 1024 * 1024) opened.resume(); });
      if (ws.bufferedAmount > 4 * 1024 * 1024) opened.pause();
    });
    opened.on('error', () => ws.terminate());
    opened.on('close', () => ws.close());
    opened.write(first);
  };
  ws.send(nonce);
}
