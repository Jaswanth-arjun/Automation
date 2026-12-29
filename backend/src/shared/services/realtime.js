/**
 * Shared WebSocket broadcast hub.
 *
 * The HTTP/WS server is composition-owned in server.js. Feature modules call
 * configureRealtime({ wss }) once and then broadcast server-wide or per-user
 * events without depending on each other.
 */
import { WebSocket } from 'ws';

let socketServer = null;

export function configureRealtime({ wss } = {}) {
  socketServer = wss || null;
}

export function broadcast(type, data) {
  if (!socketServer) return;
  const payload = JSON.stringify({ type, data });
  socketServer.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

// Each dashboard socket carries the signed-in account, so per-account data
// (connections, analytics, campaigns, tasks) only goes to that account's sockets.
export function broadcastToUser(userId, type, data) {
  if (!socketServer) return;
  const owner = String(userId || '');
  const payload = JSON.stringify({ type, data });
  socketServer.clients.forEach((client) => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (String(client.hamzoohUserId || '') !== owner) return;
    client.send(payload);
  });
}
