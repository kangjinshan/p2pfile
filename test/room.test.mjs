import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Room } from '../ui/room.mjs'

const code = '12345678'
const token = 'a'.repeat(43)
const requestId = '01234567-89ab-cdef-0123-456789abcdef'
const resume = { type: 'resume', code, token }
const resumed = { type: 'resumed', requestId, round: 2, online: true }

function setup(t, { host = false, paired = true } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
  const original = { window: globalThis.window, WebSocket: globalThis.WebSocket }
  const sockets = [], received = [], statuses = [], errors = []
  const url = 'wss://example.invalid/ws'
  const hello = host ? { type: 'create', name: '房主', v: 2 } : { type: 'join', code, name: '访客', v: 2 }
  globalThis.window = new EventTarget()
  globalThis.WebSocket = class {
    static OPEN = 1
    readyState = 0
    sent = []
    constructor(address) {
      assert.equal(address, url)
      sockets.push(this)
    }
    open() { this.readyState = 1; this.onopen() }
    send(data) {
      assert.equal(this.readyState, 1)
      this.sent.push(JSON.parse(data))
    }
    message(msg) { this.onmessage({ data: JSON.stringify(msg) }) }
    close() { this.readyState = 3 }
    disconnect() { this.close(); this.onclose() }
  }
  const room = new Room({
    url, hello,
    receive(msg) {
      if (msg.type === 'ready') room.pair = msg.requestId
      if (msg.type === 'left') room.pair = null
      received.push(msg)
    },
    status: (...args) => statuses.push(args),
    expired(message) { errors.push(message); room.close() }
  })
  t.after(() => {
    room.close()
    Object.assign(globalThis, original)
  })
  const first = sockets[0]
  first.open()
  assert.deepEqual(first.sent, [hello])
  first.message(host ? { type: 'created', code, token, v: 2 } :
    { type: 'waiting', code, requestId, token, v: 2, name: '房主' })
  if (paired) first.message({ type: 'ready', requestId, round: 1 })
  return {
    room, first, sockets, received, statuses, errors,
    tick: ms => t.mock.timers.tick(ms),
    online: () => window.dispatchEvent(new Event('online'))
  }
}

test('resume only the approved pairing, ignore stale sockets and cancel expiry after recovery', t => {
  const { room, first, sockets, received, statuses, errors, tick } = setup(t)
  first.disconnect()
  assert.equal(room.send('retry', { requestId, round: 1 }), false)
  tick(999)
  assert.equal(sockets.length, 1)
  tick(1)
  const next = sockets[1]
  next.open()
  assert.deepEqual(next.sent, [resume])
  next.message({ ...resumed, online: false })
  first.message({ type: 'left', requestId })
  first.onclose()
  assert.equal(room.pair, requestId)
  assert.deepEqual(received.at(-1), { ...resumed, online: false })
  next.message({ type: 'back', requestId, round: 2 })
  assert.equal(room.send('retry', { requestId, round: 2 }), true)
  assert.deepEqual(next.sent.slice(1), [{ type: 'retry', requestId, round: 2 }])
  for (let i = 0; i < 26; i++) {
    tick(12_000)
    next.message({ type: 'pong' })
  }
  assert.equal(received.at(-1).type, 'back')
  assert.deepEqual(statuses, [[true], [false, 1], [true]])
  assert.deepEqual(errors, [])
})

test('a silent socket loses its heartbeat and an online event immediately resumes the host once', t => {
  const { first, sockets, received, statuses, tick, online } = setup(t, { host: true })
  tick(12_000)
  assert.deepEqual(first.sent.at(-1), { type: 'ping' })
  first.message({ type: 'pong' })
  assert.equal(received.at(-1).type, 'ready')
  tick(12_000)
  tick(12_000)
  assert.deepEqual(statuses, [[true]])
  tick(12_000)
  assert.equal(first.readyState, 3)
  assert.deepEqual(statuses.at(-1), [false, 1])
  online()
  online()
  sockets[1].open()
  assert.deepEqual(sockets[1].sent, [resume])
  sockets[1].message(resumed)
  tick(1_000)
  assert.equal(sockets.length, 2)
})

test('retry handshake timeout and temporary errors with capped backoff, reset after a valid resume', t => {
  const { first, sockets, statuses, errors, tick } = setup(t)
  first.disconnect()
  for (const delay of [1, 2, 4, 8, 12, 12]) {
    assert.deepEqual(statuses.at(-1), [false, delay])
    tick(delay * 1000)
    const next = sockets.at(-1)
    next.open()
    assert.deepEqual(next.sent, [resume])
    if (delay === 1) tick(12_000)
    else next.message({ type: 'error', message: '稍后重试' })
  }
  tick(12_000)
  const last = sockets.at(-1)
  last.open()
  last.message(resumed)
  last.disconnect()
  assert.deepEqual(statuses.slice(-2), [[true], [false, 1]])
  assert.deepEqual(errors, [])
})

test('the five-minute recovery deadline includes all retries and cannot be extended by reconnecting', t => {
  const { first, sockets, errors, tick, online } = setup(t)
  first.disconnect()
  for (let i = 0; i < 299; i++) tick(1000)
  assert.ok(sockets.length > 2)
  assert.deepEqual(errors, [])
  tick(1000)
  assert.match(errors[0], /5 分钟/)
  const count = sockets.length
  online()
  tick(300_000)
  assert.equal(sockets.length, count)
  assert.equal(errors.length, 1)
})

for (const msg of [
  { type: 'error', expired: true, message: '原配对已失效' },
  { ...resumed, requestId: 'fedcba98-7654-3210-fedc-ba9876543210' }
]) {
  test('terminate recovery on ' + (msg.expired ? 'server expiry' : 'a different pairing'), t => {
    const { room, first, sockets, received, errors, tick, online } = setup(t)
    first.disconnect()
    tick(1000)
    sockets[1].open()
    sockets[1].message(msg)
    assert.equal(errors.length, 1)
    assert.equal(received.at(-1).type, 'ready')
    assert.equal(room.token, null)
    online()
    tick(300_000)
    assert.equal(sockets.length, 2)
  })
}

test('explicit close sends leave once, clears credentials and never reconnects', t => {
  const { room, first, sockets, errors, tick, online } = setup(t)
  room.close()
  room.close()
  first.onclose()
  online()
  tick(300_000)
  assert.deepEqual(first.sent.slice(1), [{ type: 'leave' }])
  assert.equal(room.pair, null)
  assert.equal(room.token, null)
  assert.equal(sockets.length, 1)
  assert.deepEqual(errors, [])
})

test('closing during retry backoff cancels both the retry and the recovery deadline', t => {
  const { room, first, sockets, errors, tick, online } = setup(t)
  first.disconnect()
  tick(500)
  room.close()
  online()
  tick(300_000)
  assert.equal(room.token, null)
  assert.equal(sockets.length, 1)
  assert.deepEqual(errors, [])
})

for (const paired of [false, true]) {
  test('do not resume ' + (paired ? 'after the guest leaves' : 'before folder confirmation'), t => {
    const { first, sockets, errors, tick, online } = setup(t, { host: paired, paired })
    first.message({ type: paired ? 'left' : 'approved', requestId })
    first.disconnect()
    online()
    tick(300_000)
    assert.equal(errors.length, 1)
    assert.equal(sockets.length, 1)
  })
}
