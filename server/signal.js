import { randomInt, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { validMessage } from './protocol.js';

function clientAddress(req) {
  const remote = req.socket.remoteAddress;
  const real = req.headers['x-real-ip'];
  // The local reverse proxy must replace X-Real-IP with $remote_addr.
  if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote) && isIP(real)) return real;
  return remote;
}

function send(peer, message) {
  if (peer.ws.readyState !== WebSocket.OPEN) return;
  if (peer.ws.bufferedAmount > 256 * 1024) return peer.ws.terminate();
  peer.ws.send(JSON.stringify(message));
}

function fail(peer, message) {
  send(peer, { type: 'error', message });
}

function detachGuest(room) {
  clearTimeout(room.timer);
  room.guest.room = null;
  room.guest = null;
  room.stage = null;
  room.requestId = null;
}

function reject(room, expired = false) {
  const { host, guest, requestId } = room;
  detachGuest(room);
  send(guest, { type: 'rejected', requestId });
  guest.ws.close();
  if (expired) send(host, { type: 'left', requestId });
}

function connectGuest(room, guest, approvalMs) {
  const requestId = randomUUID();
  room.guest = guest;
  guest.room = room;
  room.stage = 'pending';
  room.requestId = requestId;
  room.timer = setTimeout(() => reject(room, true), approvalMs);
  send(guest, { type: 'waiting', code: room.code, requestId, name: room.host.name });
  send(room.host, { type: 'request', requestId, name: guest.name });
}

function route(peer, msg) {
  const room = peer.room;
  const { type, requestId } = msg;
  if (!room?.guest || requestId !== room.requestId) {
    return send(peer, { type: 'error', requestId, message: '此请求已失效' });
  }
  const { host, guest, stage } = room;
  if (type === 'signal' && stage === 'ready') {
    return send(peer === host ? guest : host, msg);
  }
  if (peer !== host) return fail(peer, '请等待房主确认');
  if (stage === 'pending' && type === 'reject') return reject(room);
  if (stage === 'pending' && type === 'approve') {
    clearTimeout(room.timer);
    room.stage = 'approved';
    send(host, { type: 'approved', requestId, name: guest.name });
    send(guest, { type: 'approved', requestId, name: host.name });
  } else if (stage === 'approved' && type === 'ready') {
    room.stage = 'ready';
    send(host, { type: 'ready', requestId });
    send(guest, { type: 'ready', requestId });
  } else {
    fail(peer, '当前房间状态不允许此操作');
  }
}

function disconnect(rooms, peer) {
  const room = peer.room;
  if (!room) return;
  const { host, guest, requestId } = room;
  if (peer === host) {
    rooms.delete(room.code);
    if (guest) {
      detachGuest(room);
      send(guest, { type: 'closed' });
      guest.ws.close();
    }
  } else {
    detachGuest(room);
    send(host, { type: 'left', requestId });
  }
}

function limited(counter, key, max) {
  const now = Date.now();
  if (!counter.expires || counter.expires <= now) {
    counter.expires = now + 60_000;
    counter.counts = {};
  }
  const count = counter.counts[key] = (counter.counts[key] || 0) + 1;
  return count > max;
}

export function createSignalServer({ approvalMs = 90_000 } = {}) {
  const rooms = new Map();
  const visitors = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end('{"ok":true}');
    } else {
      res.writeHead(404).end();
    }
  });

  function receive(peer, msg) {
    if (!validMessage(msg)) return fail(peer, '无效的信令消息');
    if (msg.type === 'signal' && msg.description && limited(peer, 'descriptions', 12)) {
      return fail(peer, '连接请求过于频繁');
    }
    if (msg.type !== 'create' && msg.type !== 'join') return route(peer, msg);
    if (peer.room) return fail(peer, '请先退出当前房间');
    if (limited(peer.ipCounter, 'attempts', 30)) return fail(peer, '操作过于频繁，请稍后再试');
    peer.name = msg.name.trim();
    if (msg.type === 'create') {
      let code;
      do {
        code = String(randomInt(10_000_000, 100_000_000));
      } while (rooms.has(code));
      peer.room = { host: peer, code };
      rooms.set(code, peer.room);
      return send(peer, { type: 'created', code });
    }
    const room = rooms.get(msg.code);
    if (!room || room.guest) return fail(peer, '房间不存在或已有人加入');
    connectGuest(room, peer, approvalMs);
  }

  function handleConnection(ws, ipCounter) {
    const peer = { ws, ipCounter };
    const idle = setTimeout(() => {
      if (!peer.room) ws.close(1008);
    }, 60_000);
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(idle);
      disconnect(rooms, peer);
    });
    ws.on('message', (data, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (binary || limited(peer, 'messages', 180)) {
        fail(peer, binary ? '不接受二进制消息' : '消息过于频繁');
        return ws.close(1008);
      }
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return fail(peer, '无效的消息格式');
      }
      receive(peer, msg);
    });
  }

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws') return socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    const ip = clientAddress(req);
    const counter = visitors.get(ip) || {};
    if (wss.clients.size >= 1024 || visitors.size >= 8192 || limited(counter, 'connections', 60)) {
      return socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    }
    visitors.set(ip, counter);
    wss.handleUpgrade(req, socket, head, ws => handleConnection(ws, counter));
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else {
        ws.alive = false;
        ws.ping();
      }
    }
    for (const [ip, counter] of visitors) {
      if (counter.expires <= Date.now()) visitors.delete(ip);
    }
  }, 20_000);
  heartbeat.unref();

  server.on('close', () => clearInterval(heartbeat));
  server.shutdown = async () => {
    for (const ws of wss.clients) ws.terminate();
    await Promise.all([
      new Promise(resolve => wss.close(resolve)),
      new Promise(resolve => {
        server.close(resolve);
        server.closeIdleConnections();
      }),
    ]);
  };
  return server;
}
