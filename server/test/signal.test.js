import test from 'node:test';
import assert from 'node:assert/strict';
import { once, on } from 'node:events';
import { WebSocket } from 'ws';
import { createSignalServer } from '../signal.js';
import { validMessage } from '../protocol.js';

async function fixture(t, options) {
  const server = createSignalServer(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.shutdown());
  const address = '127.0.0.1:' + server.address().port;
  return {
    address,
    async client(ip) {
      const socket = new WebSocket('ws://' + address + '/ws', ip ? { headers: { 'X-Real-IP': ip } } : {});
      const messages = on(socket, 'message');
      await once(socket, 'open');
      return {
        socket,
        send(value) { socket.send(JSON.stringify(value)); },
        async expect(type) {
          let timer;
          const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Missing response ' + type)), 3000);
          });
          try {
            const { value: [data] } = await Promise.race([messages.next(), deadline]);
            const message = JSON.parse(data);
            assert.equal(message.type, type);
            if (type === 'error') assert.match(message.message, /\p{Script=Han}/u);
            return message;
          } finally {
            clearTimeout(timer);
          }
        },
      };
    },
  };
}

async function pair(t, options) {
  const { client } = await fixture(t, options);
  const host = await client();
  const guest = await client();
  host.send({ type: 'create', name: '房主' });
  const { code } = await host.expect('created');
  assert.match(code, /^[1-9]\d{7}$/);
  guest.send({ type: 'join', name: '访客', code });
  const { requestId, name } = await host.expect('request');
  assert.equal(name, '访客');
  assert.deepEqual(await guest.expect('waiting'), { type: 'waiting', code, requestId, name: '房主' });
  return { host, guest, client, code, requestId };
}

const ice = {
  candidate: 'candidate:6304178 1 udp 2122260223 984c4b.local 51053 typ host generation 0 ufrag BC+/ network-id 1 network-cost 10',
  sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'BC+/',
};
const sdp = [
  'v=0', 'o=- 4732603284023 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'a=group:BUNDLE 0', 'a=extmap-allow-mixed', 'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', 'a=' + ice.candidate,
  'a=ice-ufrag:BC+/', 'a=ice-pwd:abc123', 'a=ice-options:trickle',
  'a=fingerprint:sha-256 ' + Array(32).fill('AF').join(':'), 'a=setup:actpass',
  'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', '',
].join('\r\n');

test('host approval and folder confirmation precede bidirectional signaling', async t => {
  const { host, guest, client, code, requestId } = await pair(t);
  const third = await client();
  third.send({ type: 'join', name: '第三台', code });
  await third.expect('error');
  guest.send({ type: 'approve', requestId });
  await guest.expect('error');
  host.send({ type: 'ready', requestId });
  await host.expect('error');
  host.send({ type: 'approve', requestId });
  assert.deepEqual(await guest.expect('approved'), { type: 'approved', requestId, name: '房主' });
  assert.deepEqual(await host.expect('approved'), { type: 'approved', requestId, name: '访客' });
  const offer = { type: 'signal', requestId, description: { type: 'offer', sdp } };
  guest.send(offer);
  await guest.expect('error');
  guest.send({ type: 'ready', requestId });
  await guest.expect('error');
  host.send({ type: 'ready', requestId });
  await host.expect('ready');
  await guest.expect('ready');
  guest.send(offer);
  assert.deepEqual(await host.expect('signal'), offer);
  const answer = { type: 'signal', requestId, description: { type: 'answer', sdp: sdp.replace('actpass', 'active') } };
  host.send(answer);
  assert.deepEqual(await guest.expect('signal'), answer);
  const candidate = { type: 'signal', requestId, candidate: ice };
  host.send({ ...candidate, candidate: { ...ice, candidate: ice.candidate.replace('typ host', 'typ relay') } });
  await host.expect('error');
  host.send({ ...candidate, filename: 'not allowed' });
  await host.expect('error');
  host.send(candidate);
  assert.deepEqual(await guest.expect('signal'), candidate);
  guest.socket.close();
  assert.deepEqual(await host.expect('left'), { type: 'left', requestId });
  third.send({ type: 'join', name: '第三台', code });
  const next = await host.expect('request');
  await third.expect('waiting');
  assert.notEqual(next.requestId, requestId);
  host.send({ type: 'approve', requestId });
  assert.equal((await host.expect('error')).requestId, requestId);
  host.send({ type: 'reject', requestId: next.requestId });
  await third.expect('rejected');
});

test('expiry frees the room, closing the host removes the code', async t => {
  const { host, guest, client, code, requestId } = await pair(t, { approvalMs: 50 });
  assert.deepEqual(await host.expect('left'), { type: 'left', requestId });
  assert.deepEqual(await guest.expect('rejected'), { type: 'rejected', requestId });
  const another = await client();
  another.send({ type: 'join', name: '候补', code });
  await another.expect('waiting');
  const { requestId: next } = await host.expect('request');
  host.send({ type: 'approve', requestId: next });
  await another.expect('approved');
  host.socket.close();
  await another.expect('closed');
  const late = await client();
  late.send({ type: 'join', name: '晚到', code });
  await late.expect('error');
});

test('only the health endpoint and /ws are served, binary messages terminate the connection', async t => {
  const { address, client } = await fixture(t);
  const status = await fetch('http://' + address + '/health');
  assert.deepEqual(await status.json(), { ok: true });
  const response = await fetch('http://' + address + '/ws', { method: 'POST', body: 'abc' });
  assert.equal(response.status, 404);
  const wrong = new WebSocket('ws://' + address + '/other');
  const [error] = await once(wrong, 'error');
  assert.match(error.message, /404/);
  const peer = await client();
  peer.socket.send('{');
  await peer.expect('error');
  peer.send({ type: 'create', name: 'test', data: 'abc' });
  await peer.expect('error');
  const closed = once(peer.socket, 'close');
  peer.socket.send(Buffer.from('{"type":"create","name":"test"}'));
  await peer.expect('error');
  assert.equal((await closed)[0], 1008);
  const large = await client();
  const closedLarge = once(large.socket, 'close');
  large.socket.send('a'.repeat(16 * 1024 + 1));
  assert.equal((await closedLarge)[0], 1009);
});

test('join attempts are limited by client address behind the local reverse proxy', async t => {
  const { client } = await fixture(t);
  const a = await client('192.0.2.1');
  for (let i = 0; i < 30; i++) {
    a.send({ type: 'join', code: '11111111', name: 'test' });
    await a.expect('error');
  }
  const b = await client('192.0.2.1');
  b.send({ type: 'create', name: 'test' });
  assert.match((await b.expect('error')).message, /频繁/);
  const c = await client('192.0.2.2');
  c.send({ type: 'create', name: 'test' });
  await c.expect('created');
});

test('strict control fields, data-channel SDP and direct-only ICE', () => {
  const signal = { type: 'signal', requestId: 'a'.repeat(36) };
  const validSdp = value => validMessage({ ...signal, description: { type: 'offer', sdp: value } });
  assert.ok(validSdp(sdp));
  assert.ok(!validSdp(sdp.replace('typ host', 'typ relay')));
  assert.ok(!validSdp(sdp.replace('application', 'audio')));
  assert.ok(!validSdp(sdp + 'a=file:content'));
  assert.ok(!validSdp(sdp + 'a=candidate:1 1 udp 1 1.2.3.4 1 typ RELAY'));
  assert.ok(!validMessage({ ...signal, candidate: { ...ice, extra: true } }));
  assert.ok(!validMessage({ ...signal, candidate: ice, description: { type: 'offer', sdp } }));
  assert.ok(!validMessage({ type: 'create', name: '  ' }));
  assert.ok(!validMessage({ type: 'create', name: 'a'.repeat(65) }));
  assert.ok(!validMessage({ type: 'create', name: 'a\u202e' }));
  for (const candidate of [
    'candidate:1 1 udp 1686052607 203.0.113.2 3456 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag af2F network-cost 999',
    'candidate:1 1 tcp 1518280447 2001:db8::1 9 typ host tcptype active generation 0 ufrag af2F network-cost 10',
    '',
  ]) {
    assert.ok(validMessage({ ...signal, candidate: { ...ice, candidate } }));
  }
});

async function authorize(host, guest, requestId) {
  host.send({ type: 'approve', requestId });
  await host.expect('approved');
  await guest.expect('approved');
  host.send({ type: 'ready', requestId });
  const ready = { type: 'ready', requestId, round: 1 };
  assert.deepEqual(await host.expect('ready'), ready);
  assert.deepEqual(await guest.expect('ready'), ready);
}

async function recoverablePair(t, options) {
  const { client } = await fixture(t, options);
  const host = await client();
  host.send({ type: 'create', v: 2, name: '房主' });
  const { code, token: hostToken, v } = await host.expect('created');
  assert.equal(v, 2);
  const guest = await client();
  guest.send({ type: 'join', v: 2, code, name: '访客' });
  const waiting = await guest.expect('waiting');
  const { requestId, token: guestToken } = waiting;
  assert.deepEqual(waiting, { type: 'waiting', v: 2, code, name: '房主', requestId, token: guestToken });
  for (const token of [hostToken, guestToken]) assert.match(token, /^[\w-]{43}$/);
  assert.notEqual(hostToken, guestToken);
  assert.deepEqual(await host.expect('request'), { type: 'request', requestId, name: '访客' });
  await authorize(host, guest, requestId);
  return { client, host, guest, code, requestId, hostToken, guestToken };
}

async function deniedJoin(peer, code, v, message) {
  peer.send({ type: 'join', name: '另一台设备', code, v });
  assert.deepEqual(await peer.expect('error'), { type: 'error', message });
}

test('v2 join explains each unavailable state without exposing identifiers or replacing the original pair', async t => {
  const { client } = await fixture(t);
  const third = await client();
  const missing = '房间不存在或已关闭。请核对房间号的 8 位数字，并确认双方均使用 1.1 或更新版本';
  const occupied = '房间已有人加入，请等对方退出或请房主另建房间';
  await deniedJoin(third, '12345678', 2, missing);
  const host = await client();
  host.send({ type: 'create', v: 2, name: '接收设备' });
  const { code, token: hostToken } = await host.expect('created');
  const guest = await client();
  guest.send({ type: 'join', code, v: 2, name: '发送设备' });
  const { requestId, token: guestToken } = await guest.expect('waiting');
  await host.expect('request');
  await deniedJoin(third, code, 2, '已有申请正在等待房主确认，请等房主处理后再试');
  host.send({ type: 'approve', requestId });
  await host.expect('approved');
  await guest.expect('approved');
  await deniedJoin(third, code, 2, occupied);
  host.send({ type: 'ready', requestId });
  await host.expect('ready');
  await guest.expect('ready');
  await deniedJoin(third, code, 2, occupied);

  guest.socket.terminate();
  await host.expect('away');
  await deniedJoin(third, code, 2, '连接中断，房间为原配对保留 5 分钟。请在原设备上等待自动重连或请房主另建房间');
  const restoredGuest = await client();
  restoredGuest.send({ type: 'resume', code, token: guestToken });
  assert.equal((await restoredGuest.expect('resumed')).requestId, requestId);
  await host.expect('back');
  host.socket.terminate();
  await restoredGuest.expect('away');
  await deniedJoin(third, code, 2, '房主已掉线，请联系房主恢复连接或重新建房');
  const restoredHost = await client();
  restoredHost.send({ type: 'resume', code, token: hostToken });
  assert.equal((await restoredHost.expect('resumed')).requestId, requestId);
  await restoredGuest.expect('back');
  restoredHost.send({ type: 'leave' });
  await restoredGuest.expect('closed');
  await deniedJoin(third, code, 2, missing);
});

test('legacy or mismatched join attempts never reveal pending, occupied or recovery state', async t => {
  const legacy = '房间不存在或已有人加入';
  const mismatch = '客户端版本不同，请双方升级到最新版本';
  const old = await pair(t);
  const visitor = await old.client();
  await deniedJoin(visitor, '00000000', undefined, legacy);
  await deniedJoin(visitor, old.code, undefined, legacy);
  await deniedJoin(visitor, old.code, 2, mismatch);
  const current = await recoverablePair(t);
  const oldClient = await current.client();
  await deniedJoin(oldClient, current.code, undefined, mismatch);
  current.guest.socket.terminate();
  await current.host.expect('away');
  await deniedJoin(oldClient, current.code, undefined, mismatch);
});

test('versions must match and recovery cannot skip approval or folder confirmation', async t => {
  const { client } = await fixture(t);
  for (const v of [undefined, 2]) {
    const host = await client();
    host.send({ type: 'create', name: '房主', v });
    const { code, token } = await host.expect('created');
    const guest = await client();
    guest.send({ type: 'join', name: '访客', code, v: v === 2 ? undefined : 2 });
    assert.match((await guest.expect('error')).message, /双方升级/);
    if (!v) {
      host.send({ type: 'ping' });
      await host.expect('error');
      continue;
    }
    guest.send({ type: 'join', name: '访客', code, v });
    const waiting = await guest.expect('waiting');
    const { requestId } = await host.expect('request');
    const other = await client();
    other.send({ type: 'resume', code, token });
    assert.equal((await other.expect('error')).expired, true);
    host.send({ type: 'approve', requestId });
    await host.expect('approved');
    await guest.expect('approved');
    other.send({ type: 'resume', code, token: waiting.token });
    assert.equal((await other.expect('error')).expired, true);
    guest.send({ type: 'retry', requestId, round: 1 });
    await guest.expect('error');
    guest.socket.close();
    assert.deepEqual(await host.expect('left'), { type: 'left', requestId });
  }
});

test('ready guest can change networks while the room stays reserved, handshake and recovery timers clear', async t => {
  const { client, host, guest, code, requestId, guestToken } = await recoverablePair(t, {
    handshakeMs: 150, recoveryMs: 100,
  });
  guest.socket.terminate();
  const away = { type: 'away', requestId };
  assert.deepEqual(await host.expect('away'), away);
  const third = await client();
  third.send({ type: 'join', name: '其他人', code, v: 2 });
  await third.expect('error');
  host.send({ type: 'retry', requestId, round: 1 });
  assert.deepEqual(await host.expect('away'), away);
  for (const token of ['invalid', '0'.repeat(43)]) {
    third.send({ type: 'resume', code, token });
    assert.equal((await third.expect('error')).expired, true);
  }
  const next = await client('2001:db8::42');
  next.send({ type: 'resume', code, token: guestToken });
  assert.deepEqual(await next.expect('resumed'), { type: 'resumed', requestId, round: 1, online: true });
  assert.deepEqual(await host.expect('back'), { type: 'back', requestId, round: 1 });
  // Wait for an anonymous socket to time out. Paired sockets must outlive both timers.
  const anonymous = await client();
  assert.equal((await once(anonymous.socket, 'close'))[0], 1008);
  next.send({ type: 'ping' });
  assert.deepEqual(await next.expect('pong'), { type: 'pong' });
  next.send({ type: 'signal', requestId, round: 1, candidate: ice });
  assert.deepEqual((await host.expect('signal')).candidate, ice);
});

test('live socket replacement and both peers reconnecting preserve identity and round', async t => {
  const { client, host, guest, code, requestId, hostToken, guestToken } = await recoverablePair(t);
  host.send({ type: 'retry', requestId, round: 1 });
  await guest.expect('restart');
  await host.expect('restart');
  const replacement = await client();
  const oldClosed = once(host.socket, 'close');
  replacement.send({ type: 'resume', code, token: hostToken });
  const resumed = { type: 'resumed', requestId, round: 2, online: true };
  assert.deepEqual(await replacement.expect('resumed'), resumed);
  assert.deepEqual(await guest.expect('back'), { type: 'back', requestId, round: 2 });
  await oldClosed;
  const signal = { type: 'signal', requestId, round: 2, description: { type: 'answer', sdp } };
  replacement.send(signal);
  assert.deepEqual(await guest.expect('signal'), signal);
  guest.socket.terminate();
  await replacement.expect('away');
  const closed = once(replacement.socket, 'close');
  replacement.socket.close();
  await closed;
  const first = await client();
  first.send({ type: 'resume', code, token: guestToken });
  assert.deepEqual(await first.expect('resumed'), { ...resumed, online: false });
  const second = await client();
  second.send({ type: 'resume', code, token: hostToken });
  assert.deepEqual(await second.expect('resumed'), resumed);
  assert.deepEqual(await first.expect('back'), { type: 'back', requestId, round: 2 });
  first.send({ type: 'retry', requestId, round: 2 });
  for (const peer of [first, second]) assert.equal((await peer.expect('restart')).round, 3);
});

test('a valid token is bound to a single room and an attached socket cannot switch identities', async t => {
  const { client, host, guest, code, requestId, guestToken } = await recoverablePair(t);
  const otherHost = await client();
  otherHost.send({ type: 'create', v: 2, name: '第二个房间' });
  const { code: otherCode } = await otherHost.expect('created');
  const otherGuest = await client();
  otherGuest.send({ type: 'join', v: 2, code: otherCode, name: '第二个访客' });
  const waiting = await otherGuest.expect('waiting');
  await otherHost.expect('request');
  await authorize(otherHost, otherGuest, waiting.requestId);
  const outsider = await client();
  outsider.send({ type: 'resume', code, token: waiting.token });
  assert.equal((await outsider.expect('error')).expired, true);
  otherGuest.send({ type: 'resume', code, token: guestToken });
  await otherGuest.expect('error');
  for (const [from, to, id] of [[guest, host, requestId], [otherGuest, otherHost, waiting.requestId]]) {
    const message = { type: 'signal', requestId: id, round: 1, candidate: ice };
    from.send(message);
    assert.deepEqual(await to.expect('signal'), message);
  }
});

test('leaving revokes the identity, guest replacement requires a fresh approval and starts round 1', async t => {
  const { client, host, guest, code, requestId, guestToken, hostToken } = await recoverablePair(t);
  guest.send({ type: 'leave' });
  assert.deepEqual(await host.expect('left'), { type: 'left', requestId });
  const next = await client();
  next.send({ type: 'join', v: 2, name: '新访客', code });
  const waiting = await next.expect('waiting');
  assert.notEqual(waiting.requestId, requestId);
  assert.notEqual(waiting.token, guestToken);
  await host.expect('request');
  await authorize(host, next, waiting.requestId);
  const other = await client();
  other.send({ type: 'resume', code, token: guestToken });
  assert.equal((await other.expect('error')).expired, true);
  host.send({ type: 'retry', requestId, round: 1 });
  assert.equal((await host.expect('error')).requestId, requestId);
  host.send({ type: 'leave' });
  await next.expect('closed');
  for (const token of [hostToken, waiting.token]) {
    other.send({ type: 'resume', code, token });
    assert.equal((await other.expect('error')).expired, true);
  }
});

test('guest recovery timeout releases the slot, host timeout closes the room', async t => {
  const { client, host, guest, code, requestId, guestToken, hostToken } = await recoverablePair(t, { recoveryMs: 50 });
  guest.socket.close();
  await host.expect('away');
  assert.deepEqual(await host.expect('left'), { type: 'left', requestId });
  const next = await client();
  next.send({ type: 'resume', code, token: guestToken });
  assert.equal((await next.expect('error')).expired, true);
  next.send({ type: 'join', v: 2, code, name: '第二台' });
  const waiting = await next.expect('waiting');
  await host.expect('request');
  await authorize(host, next, waiting.requestId);
  host.socket.terminate();
  await next.expect('away');
  await next.expect('closed');
  const late = await client();
  late.send({ type: 'resume', code, token: hostToken });
  assert.equal((await late.expect('error')).expired, true);
  late.send({ type: 'join', code, v: 2, name: '迟到' });
  await late.expect('error');
});

test('concurrent retries advance one round only, discarding stale negotiation and diagnostics', async t => {
  const { host, guest, requestId } = await recoverablePair(t);
  const retry = { type: 'retry', requestId, round: 1 };
  host.send(retry);
  guest.send(retry);
  const restart = { type: 'restart', requestId, round: 2 };
  assert.deepEqual(await host.expect('restart'), restart);
  assert.deepEqual(await guest.expect('restart'), restart);
  const signal = { type: 'signal', requestId, candidate: ice };
  guest.send({ ...signal, round: 1 });
  guest.send({ type: 'diagnostic', requestId, round: 1, code: 'channel' });
  guest.send(signal);
  await guest.expect('error');
  guest.send({ ...signal, round: 2, candidate: { ...ice, candidate: ice.candidate.replace('typ host', 'typ relay') } });
  await guest.expect('error');
  const ipv6 = { ...signal, round: 2, candidate: { candidate: 'candidate:1 1 udp 1234 2001:db8::42 5341 typ host' } };
  guest.send(ipv6);
  assert.deepEqual(await host.expect('signal'), ipv6);
  for (let round = 2; round <= 12; round++) {
    host.send({ ...retry, round });
    for (const peer of [host, guest]) assert.equal((await peer.expect('restart')).round, round + 1);
  }
  guest.send({ ...retry, round: 13 });
  assert.match((await guest.expect('error')).message, /频繁/);
});

test('diagnostics accept only enumerated codes and preserve per-peer rate limits across resume', async t => {
  const { host, guest, requestId, client, code, guestToken } = await recoverablePair(t);
  const diagnostic = { type: 'diagnostic', requestId, round: 1, code: 'no-ipv6' };
  for (const msg of [
    { ...diagnostic, code: 'filename.txt' }, { ...diagnostic, file: 'abc' }, { ...diagnostic, round: 0 },
    { type: 'retry', requestId, round: 1.5 }, { type: 'ping', payload: 'abc' },
    { type: 'leave', data: 'abc' }, { type: 'signal', requestId, round: '1', candidate: ice },
    { type: 'signal', requestId, round: 1, candidate: ice, extra: true },
  ]) {
    guest.send(msg);
    await guest.expect('error');
  }
  for (let i = 0; i < 24; i++) {
    guest.send(diagnostic);
    assert.deepEqual(await host.expect('diagnostic'), diagnostic);
  }
  const resumed = await client();
  resumed.send({ type: 'resume', code, token: guestToken });
  await resumed.expect('resumed');
  await host.expect('back');
  resumed.send(diagnostic);
  assert.match((await resumed.expect('error')).message, /频繁/);
  host.send(diagnostic);
  assert.deepEqual(await resumed.expect('diagnostic'), diagnostic);
});
