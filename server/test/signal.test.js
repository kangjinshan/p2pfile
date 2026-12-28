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
