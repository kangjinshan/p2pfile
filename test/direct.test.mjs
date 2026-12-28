import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Direct } from '../ui/direct.mjs'

function pair(local, remote) {
  return new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
    ['selected', { localCandidateId: 'a', remoteCandidateId: 'b' }],
    ['a', { candidateType: local }],
    ['b', { candidateType: remote }]
  ])
}

test('only direct, verified ICE paths unlock the file picker', async t => {
  const previous = globalThis.RTCPeerConnection
  t.after(() => { globalThis.RTCPeerConnection = previous })
  globalThis.RTCPeerConnection = class {
    close() {}
  }
  for (const [local, remote, allowed] of [
    ['host', 'host', true],
    ['srflx', 'prflx', true],
    ['host', 'relay', false],
    ['relay', 'host', false],
    ['unknown', 'host', false]
  ]) {
    const events = []
    const direct = new Direct({
      host: true,
      stun: [],
      connected: () => events.push('open'),
      failure: () => events.push('blocked'),
      signal: () => events.push('signal')
    })
    try {
      direct.pc.getStats = () => pair(local, remote)
      const channel = { send: value => events.push(value), close() {} }
      direct.bind(channel)
      direct.pc.onicecandidate({ candidate: { type: 'relay' } })
      await assert.rejects(direct.receive({ candidate: { candidate: 'candidate:1 1 udp 1 192.0.2.1 9999 typ relay' } }))
      await assert.rejects(direct.receive({ description: { type: 'answer', sdp: 'a=candidate:1 1 udp 1 192.0.2.1 9999 typ relay' } }))
      await channel.onopen()
      assert.deepEqual(events, allowed ? ['open', 'ready'] : ['blocked'])
    } finally {
      direct.close()
    }
  }
})

const hostname = '01234567-89ab-cdef-0123-456789abcdef.local'
const v6 = '2401:1234::1'
const v4 = '192.0.2.1'

function ice(address, type = 'host', port = 10000) {
  const value = {
    candidate: 'candidate:1 1 udp 100 ' + address + ' ' + port + ' typ ' + type + ' generation 0',
    sdpMid: '0', sdpMLineIndex: 0
  }
  return { type, address, port, protocol: 'udp', toJSON: () => value }
}

function setup(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const globals = ['RTCPeerConnection', 'RTCIceCandidate', 'disk']
  const original = globals.map(key => globalThis[key])
  globalThis.RTCPeerConnection = class {
    constructor(config) { this.config = config }
    connectionState = 'new'
    iceConnectionState = 'new'
    getStats() { return pair('host', 'host') }
    addIceCandidate() {}
    setRemoteDescription(value) { this.remoteDescription = value }
    close() {}
  }
  globalThis.RTCIceCandidate = class {
    constructor({ candidate }) {
      const fields = candidate.split(' ')
      this.type = fields[7]
      this.address = fields[4].includes(':') ? '[' + fields[4] + ']' : fields[4]
      this.protocol = fields[2]
    }
  }
  globalThis.disk = { publicIPv6: async () => v6, localRoute: async () => null }
  const signals = [], events = [], failures = [], diagnostics = []
  const direct = new Direct({
    host: true, stun: [], connected: channel => {
      events.push('connected')
      channel.onmessage = ({ data }) => events.push(data)
    },
    signal: data => signals.push(data),
    failure: (message, code) => failures.push({ message, code }),
    report: data => diagnostics.push(data),
    ...options
  })
  const channel = { close() {}, send: data => events.push(data) }
  direct.bind(channel)
  t.after(() => {
    direct.close()
    globals.forEach((key, i) => { globalThis[key] = original[i] })
  })
  return { direct, pc: direct.pc, channel, signals, events, failures, diagnostics }
}

test('prefer the exact IPv6 host socket, retain IPv4 and report only aggregate diagnostics', async t => {
  const { pc, direct, signals, diagnostics } = setup(t, { ipv6: true })
  const fallback = ice(v4, 'srflx', 12345)
  pc.onicecandidate({ candidate: fallback })
  pc.onicecandidate({ candidate: ice(hostname) })
  await Promise.resolve()
  assert.deepEqual(signals, [{ candidate: ice(v6).toJSON() }])
  t.mock.timers.tick(350)
  assert.deepEqual(signals.slice(1), [{ candidate: fallback.toJSON() }, { candidate: ice(hostname).toJSON() }])
  await direct.receive(signals[0])
  await direct.receive({ description: { type: 'answer', sdp: 'v=0' } })
  pc.onicecandidateerror({ errorCode: 701, errorText: hostname, address: v4 })
  const stats = pair('host', 'host')
  Object.assign(stats.get('selected'), { type: 'candidate-pair', currentRoundTripTime: 0.123, requestsSent: 3, responsesReceived: 2 })
  stats.get('b').address = v6
  pc.getStats = () => stats
  await direct.sample()
  assert.deepEqual(diagnostics.at(-1), {
    state: 'new', ice: 'new',
    local: { v4: 1, v6: 1, mdns: 1, srflx: 1 }, remote: { v4: 0, v6: 1, mdns: 0, srflx: 0 },
    requests: 3, responses: 2, stunErrors: [701], path: 'IPv6', rtt: 123,
    systemIPv6: true, probes: { v6: [3, 2], v4: [0, 0], other: [0, 0] }
  })
  for (const value of [hostname, v4, v6, 'candidate:', 'v=0']) assert.ok(!JSON.stringify(diagnostics).includes(value))
})

test('mDNS lookup cannot block fallback, mix ports, or signal after closing a round', async t => {
  const { pc, direct, signals } = setup(t, { ipv6: true })
  const pending = Promise.withResolvers()
  disk.publicIPv6 = t.mock.fn(() => pending.promise)
  pc.onicecandidate({ candidate: { ...ice(hostname), port: 10001 } })
  pc.onicecandidate({ candidate: ice(hostname, 'host', 10002) })
  pc.onicecandidate({ candidate: ice(v4, 'srflx') })
  assert.equal(disk.publicIPv6.mock.callCount(), 1)
  t.mock.timers.tick(350)
  assert.equal(signals.length, 3)
  direct.close()
  pending.resolve(v6)
  await pending.promise
  assert.equal(signals.length, 3)
})

test('IPv4 works immediately without IPv6 and relay is rejected on path changes', async t => {
  const { pc, signals, channel, direct, failures } = setup(t, {
    stun: [{ urls: 'stun:jinshanweb.com:3478' }, { urls: ['turn:example.invalid'] }]
  })
  assert.deepEqual(pc.config.iceServers, [{ urls: 'stun:jinshanweb.com:3478' }])
  pc.onicecandidate({ candidate: ice(v4, 'srflx') })
  assert.equal(signals.length, 1)
  await channel.onopen()
  pc.getStats = () => pair('host', 'relay')
  await direct.sample()
  assert.equal(failures[0].code, 'protocol')
})

for (const early of [true, false]) {
  test('guest waits for both path verification and ' + (early ? 'early' : 'late') + ' ready', async t => {
    const { channel, events, failures } = setup(t, { host: false })
    const invite = () => channel.onmessage({ data: 'ready' })
    if (early) await invite()
    else await channel.onopen()
    assert.deepEqual(events, [])
    if (early) await channel.onopen()
    else await invite()
    assert.deepEqual(events, ['connected', 'ready'])
    t.mock.timers.tick(30000)
    assert.deepEqual(failures, [])
  })
}

test('allow transient disconnects, but fail exactly once on sustained loss', async t => {
  const { pc, channel, failures } = setup(t)
  await channel.onopen()
  pc.iceConnectionState = 'disconnected'
  pc.oniceconnectionstatechange()
  t.mock.timers.tick(4500)
  pc.iceConnectionState = 'connected'
  pc.oniceconnectionstatechange()
  t.mock.timers.tick(7000)
  assert.deepEqual(failures, [])
  pc.connectionState = 'disconnected'
  pc.onconnectionstatechange()
  t.mock.timers.tick(6100)
  channel.onerror()
  channel.onclose()
  assert.deepEqual(failures.map(item => item.code), ['channel'])
})

test('report ICE requests without responses separately from SDP and handshake timeout', async t => {
  const { pc, direct, failures } = setup(t)
  t.mock.timers.tick(10000)
  await direct.receive({ description: { type: 'answer', sdp: 'v=0' } })
  pc.onicecandidate({ candidate: ice(v4, 'srflx') })
  await direct.receive({ candidate: ice('192.0.2.2', 'srflx').toJSON() })
  pc.getStats = () => new Map([['pair', { type: 'candidate-pair', requestsSent: 10, responsesReceived: 0 }]])
  await direct.sample()
  t.mock.timers.tick(3000)
  assert.deepEqual(failures, [])
  t.mock.timers.tick(14000)
  assert.equal(failures[0].code, 'no-response')
})

test('missing statistics block file selection and emit path verification timeout', async t => {
  const { pc, channel, failures, events } = setup(t)
  pc.getStats = async () => { throw new Error('stats unavailable') }
  await channel.onopen()
  t.mock.timers.tick(13000)
  assert.deepEqual(events, [])
  assert.equal(failures[0].code, 'handshake')
  assert.match(failures[0].message, /无法确认直连路径/)
})

test('do not misreport a local transfer initialization error as ICE failure', async t => {
  const { channel, failures, events } = setup(t, { connected: () => { throw new Error() } })
  await channel.onopen()
  assert.deepEqual(events, [])
  assert.equal(failures[0].code, 'protocol')
  assert.match(failures[0].message, /本机无法初始化/)
})

test('a rejected late candidate never tears down an already verified channel', async t => {
  const { direct, pc, channel, events, failures } = setup(t)
  await direct.receive({ description: { type: 'answer', sdp: 'v=0' } })
  await channel.onopen()
  assert.deepEqual(events, ['connected', 'ready'])
  pc.addIceCandidate = async () => { throw new Error('obsolete interface') }
  await direct.receive({ candidate: ice(v4).toJSON() })
  assert.deepEqual(failures, [])
  assert.ok(direct.open && !direct.closed)
})

test('retain IPv6 and IPv4 probes separately when old ICE pairs disappear', async t => {
  const { pc, direct, diagnostics, failures } = setup(t, { ipv6: true })
  await direct.receive({ description: { type: 'answer', sdp: 'v=0' } })
  disk.publicIPv6 = async () => null
  pc.onicecandidate({ candidate: ice(hostname) })
  pc.onicecandidate({ candidate: ice(v4, 'srflx') })
  await direct.receive({ candidate: ice(v6).toJSON() })
  await direct.receive({ candidate: ice(v4, 'srflx').toJSON() })
  const stats = new Map([
    ['remote6', { address: v6 }], ['remote4', { address: v4 }], ['masked', { address: hostname }],
    ['one', { type: 'candidate-pair', remoteCandidateId: 'remote6', requestsSent: 100 }],
    ['two', { type: 'candidate-pair', remoteCandidateId: 'remote4', requestsSent: 110 }],
    ['three', { type: 'candidate-pair', remoteCandidateId: 'masked', requestsSent: 2 }]
  ])
  pc.getStats = () => stats
  await direct.sample()
  stats.delete('one')
  stats.get('two').requestsSent += 7
  await direct.sample()
  assert.equal(diagnostics.at(-1).requests, 219)
  assert.equal(diagnostics.at(-1).responses, 0)
  assert.deepEqual(diagnostics.at(-1).probes, { v6: [100, 0], v4: [117, 0], other: [2, 0] })
  t.mock.timers.tick(16001)
  assert.equal(failures[0].code, 'no-ipv6')
  assert.match(failures[0].message, /系统有公网 IPv6/)
})
