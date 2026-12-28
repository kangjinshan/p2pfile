import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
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

function online(peer) {
  return peer.ws?.readyState === WebSocket.OPEN;
}

function send(peer, message) {
  if (!online(peer)) return;
  if (peer.ws.bufferedAmount > 256 * 1024) return peer.ws.terminate();
  peer.ws.send(JSON.stringify(message));
}

function fail(peer, message) {
  send(peer, { type: 'error', message });
}

function expired(peer) {
  send(peer, { type: 'error', message: '房间恢复已失效，请重新加入', expired: true });
}

function bind(peer, room) {
  peer.room = room;
  if (room.v !== 2) return {};
  peer.token = randomBytes(32).toString('base64url');
  return { v: 2, token: peer.token };
}

function unbind(peer) {
  clearTimeout(peer.recovery);
  peer.room = null;
  peer.token = null;
}

function detachGuest(room) {
  clearTimeout(room.timer);
  unbind(room.guest);
  room.guest = null;
  room.stage = null;
  room.requestId = null;
  room.round = undefined;
}

function reject(room, expired = false) {
  const { host, guest, requestId } = room;
  detachGuest(room);
  send(guest, { type: 'rejected', requestId });
  guest.ws.close();
  if (expired) send(host, { type: 'left', requestId });
}

function joinError(room, version) {
  const legacy = '房间不存在或已有人加入';
  if (!room) return version === 2
    ? '房间不存在或已关闭。请核对房间号的 8 位数字，并确认双方均使用 1.1 或更新版本'
    : legacy;
  if (version !== room.v) return '客户端版本不同，请双方升级到最新版本';
  if (!online(room.host)) return version === 2 ? '房主已掉线，请联系房主恢复连接或重新建房' : legacy;
  if (!room.guest) return;
  if (version !== 2) return legacy;
  if (room.stage === 'pending') return '已有申请正在等待房主确认，请等房主处理后再试';
  if (room.stage === 'ready' && !online(room.guest)) {
    return '连接中断，房间为原配对保留 5 分钟。请在原设备上等待自动重连或请房主另建房间';
  }
  return '房间已有人加入，请等对方退出或请房主另建房间';
}

function connectGuest(room, guest, approvalMs) {
  const requestId = randomUUID();
  room.guest = guest;
  room.stage = 'pending';
  room.requestId = requestId;
  room.timer = setTimeout(() => reject(room, true), approvalMs);
  const identity = bind(guest, room);
  send(guest, { type: 'waiting', code: room.code, requestId, name: room.host.name, ...identity });
  send(room.host, { type: 'request', requestId, name: guest.name });
}

function negotiate(room, peer, msg) {
  const { host, guest, requestId, v } = room;
  const other = peer === host ? guest : host;
  if (v === 2 ? !msg.round : msg.type !== 'signal' || msg.round !== undefined) {
    return fail(peer, '无效的信令消息');
  }
  if (msg.round !== room.round) return;
  if (msg.type === 'retry') {
    if (!online(other)) return send(peer, { type: 'away', requestId });
    if (limited(room, 'retries', 12)) return fail(peer, '重试过于频繁，请稍后再试');
    const restart = { type: 'restart', requestId, round: ++room.round };
    send(host, restart);
    send(guest, restart);
    return;
  }
  if (msg.type === 'diagnostic' && limited(peer, 'diagnostics', 24)) {
    return fail(peer, '诊断消息过于频繁');
  }
  if (msg.description && limited(peer, 'descriptions', v === 2 ? 16 : 12)) {
    return fail(peer, '连接请求过于频繁');
  }
  send(other, msg);
}

function route(peer, msg) {
  const room = peer.room;
  const { type, requestId } = msg;
  if (!room?.guest || requestId !== room.requestId) {
    return send(peer, { type: 'error', requestId, message: '此请求已失效' });
  }
  const { host, guest, stage } = room;
  if (stage === 'ready' && ['signal', 'retry', 'diagnostic'].includes(type)) {
    return negotiate(room, peer, msg);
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
    const ready = { type: 'ready', requestId };
    if (room.v === 2) ready.round = room.round = 1;
    send(host, ready);
    send(guest, ready);
  } else {
    fail(peer, '当前房间状态不允许此操作');
  }
}

function leave(rooms, peer) {
  const room = peer.room;
  if (!room) return;
  const { host, guest, requestId } = room;
  if (peer === host || !online(host)) {
    rooms.delete(room.code);
    unbind(host);
    if (guest) {
      detachGuest(room);
      if (guest !== peer) {
        send(guest, { type: 'closed' });
        guest.ws?.close();
      }
    }
  } else {
    detachGuest(room);
    send(host, { type: 'left', requestId });
  }
}

function disconnect(rooms, peer, recoveryMs) {
  const room = peer.room;
  peer.ws = null;
  if (room?.v !== 2 || room.stage !== 'ready') return leave(rooms, peer);
  peer.recovery = setTimeout(() => leave(rooms, peer), recoveryMs);
  send(peer === room.host ? room.guest : room.host, { type: 'away', requestId: room.requestId });
}

function resume(ws, room, token) {
  if (room?.v !== 2 || room.stage !== 'ready') return expired(ws.peer);
  const { host, guest, requestId, round } = room;
  const key = Buffer.from(token);
  const peer = [host, guest].find(p => timingSafeEqual(Buffer.from(p.token), key));
  if (!peer) return expired(ws.peer);
  const other = peer === host ? guest : host;
  clearTimeout(peer.recovery);
  // Replace the socket on the same identity before closing the superseded transport.
  const previous = peer.ws;
  ws.peer = peer;
  peer.ws = ws;
  previous?.close();
  send(peer, { type: 'resumed', requestId, round, online: online(other) });
  send(other, { type: 'back', requestId, round });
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

export function createSignalServer({ approvalMs = 90_000, recoveryMs = 300_000, handshakeMs = 60_000 } = {}) {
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

  function receive(ws, ipCounter, msg) {
    const { peer } = ws;
    if (!validMessage(msg)) return msg?.type === 'resume' ? expired(peer) : fail(peer, '无效的信令消息');
    if (msg.type === 'leave' || msg.type === 'ping') {
      if (peer.room?.v !== 2) return fail(peer, '无效的信令消息');
      if (msg.type === 'ping') return send(peer, { type: 'pong' });
      leave(rooms, peer);
      return ws.close();
    }
    if (!['create', 'join', 'resume'].includes(msg.type)) return route(peer, msg);
    if (peer.room) return fail(peer, '请先退出当前房间');
    if (limited(ipCounter, 'attempts', 30)) return fail(peer, '操作过于频繁，请稍后再试');
    if (msg.type === 'resume') return resume(ws, rooms.get(msg.code), msg.token);
    peer.name = msg.name.trim();
    if (msg.type === 'create') {
      if (rooms.size >= 1024) return fail(peer, '房间已满，请稍后再试');
      let code;
      do {
        code = String(randomInt(10_000_000, 100_000_000));
      } while (rooms.has(code));
      const room = { host: peer, code, v: msg.v };
      rooms.set(code, room);
      return send(peer, { type: 'created', code, ...bind(peer, room) });
    }
    const room = rooms.get(msg.code);
    const error = joinError(room, msg.v);
    if (error) return fail(peer, error);
    connectGuest(room, peer, approvalMs);
  }

  function handleConnection(ws, ipCounter) {
    ws.peer = { ws };
    const idle = setTimeout(() => ws.close(1008), handshakeMs);
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(idle);
      if (ws.peer.ws === ws) disconnect(rooms, ws.peer, recoveryMs);
    });
    ws.on('message', (data, binary) => {
      const { peer } = ws;
      if (ws.readyState !== WebSocket.OPEN || peer.ws !== ws) return;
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
      receive(ws, ipCounter, msg);
      if (ws.peer.room) clearTimeout(idle);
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
    for (const room of rooms.values()) {
      if (room.guest) detachGuest(room);
      unbind(room.host);
    }
    rooms.clear();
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
