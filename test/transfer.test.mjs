import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Files } from '../desktop/files.cjs'
import { Transfer } from '../ui/transfer.mjs'

const BLOCK = 1024 * 1024

// Disk operations are real. Replace only the DataChannel to cut the connection
// at precise packet boundaries (including a lost final acknowledgment).
async function setup(t, size = 2 * BLOCK + 35) {
  const root = await fs.mkdtemp(join(tmpdir(), 'p2pfile-reconnect-'))
  const input = join(root, 'file.bin')
  const empty = join(root, 'empty.txt')
  const folder = join(root, 'out')
  const bytes = randomBytes(size)
  await fs.writeFile(input, bytes)
  await fs.writeFile(empty, '')
  await fs.mkdir(folder)
  const sender = new Files()
  const receiver = new Files()
  await receiver.selectFolder(async () => ({ filePaths: [folder] }))
  receiver.confirm()

  const transfers = []
  const failures = []
  t.after(async () => {
    for (const transfer of transfers) transfer.close()
    await Promise.all([sender.clear(), receiver.clear()])
    await fs.rm(root, { recursive: true, force: true })
  })

  function connect(resume = [], intercept = () => {}) {
    const channel = host => ({
      readyState: 'open', bufferedAmount: 0,
      send(payload) {
        if (intercept(payload, host, this)) return
        const data = typeof payload === 'string' ? payload : Uint8Array.from(payload).buffer
        queueMicrotask(() => (host ? guest : receiverChannel).onmessage({ data }))
      }
    })
    const guest = channel(false)
    const receiverChannel = channel(true)
    const clients = [guest, receiverChannel].map((channel, i) => new Transfer({
      channel, host: Boolean(i), io: i ? receiver : sender, resume: resume[i],
      update() {}, failure: (message, code) => failures.push({ host: Boolean(i), message, code })
    }))
    transfers.push(...clients)
    return {
      send: clients[0], receive: clients[1],
      ready: () => guest.onmessage({ data: 'ready' }),
      suspend: () => Promise.all(clients.map(client => client.suspend()))
    }
  }

  return {
    sender, receiver, input, empty, folder, bytes, failures, connect,
    waitFor: condition => t.waitFor(() => assert.ok(condition()), { timeout: 5_000, interval: 10 }),
    pick: (...filePaths) => sender.selectFiles(async () => ({ filePaths })),
    output: () => fs.readFile(join(folder, 'file.bin'))
  }
}

function loseFirstAck(payload, host, channel) {
  if (host) return payload.includes('"ack"')
  if (typeof payload !== 'string') {
    channel.sent = (channel.sent ?? 0) + payload.byteLength
    if (channel.sent >= BLOCK) channel.bufferedAmount = 8 * BLOCK
  }
}

test('ready resumes from disk beyond the last ACK, retaining pause, queue and both histories', async t => {
  const ctx = await setup(t)
  const first = ctx.connect([], loseFirstAck)
  const items = await ctx.pick(ctx.input, ctx.empty)
  first.ready()
  await first.send.enqueue(items)
  await ctx.waitFor(() => first.receive.file?.done === BLOCK)
  assert.equal(first.send.file.done, 0)
  first.send.pause()
  await ctx.waitFor(() => first.receive.paused)
  const state = await first.suspend()
  assert.equal(ctx.receiver.folder, await fs.realpath(ctx.folder))
  const next = ctx.connect(state)
  assert.equal(next.send.available, false)
  assert.equal(next.send.queue.length, 2)
  assert.equal(next.send.file, undefined)
  next.ready()
  await ctx.waitFor(() => next.receive.file?.phase === 'moving')
  for (const client of [next.receive, next.send]) {
    assert.ok(client.paused)
    assert.equal(client.file.done, BLOCK)
    assert.equal(client.file.resumed, BLOCK)
  }
  next.send.pause()
  await ctx.waitFor(() => next.send.history.length === 2)
  const last = ctx.connect(await next.suspend())
  for (const client of [last.send, last.receive]) {
    assert.deepEqual(client.history.map(item => item.name), ['empty.txt', 'file.bin'])
    assert.equal(client.history[1].resumed, BLOCK)
  }
  assert.deepEqual(await ctx.output(), ctx.bytes)
  assert.equal((await fs.stat(join(ctx.folder, 'empty.txt'))).size, 0)
  for (const item of items) await assert.rejects(ctx.sender.source(item.token), /重新选择/)
  assert.deepEqual(ctx.failures, [])
})

test('disconnect during publication replays one receipt and preserves intentional repeats', async t => {
  const ctx = await setup(t, 123)
  const gate = Promise.withResolvers()
  const finish = ctx.receiver.finish.bind(ctx.receiver)
  let published = false
  ctx.receiver.finish = async hash => {
    const name = await finish(hash)
    published = true
    await gate.promise
    return name
  }
  const first = ctx.connect()
  first.ready()
  await first.send.enqueue(await ctx.pick(ctx.input, ctx.input))
  await ctx.waitFor(() => published)
  const pending = first.suspend()
  gate.resolve()
  const state = await pending
  assert.equal(state[1].history.length, 1)
  let sent = 0
  const next = ctx.connect(state, data => {
    if (typeof data !== 'string') sent += data.byteLength
  })
  next.ready()
  await ctx.waitFor(() => next.send.history.length === 2)
  assert.equal(sent, ctx.bytes.length)
  assert.deepEqual(next.receive.history.map(item => item.name), ['file (1).bin', 'file.bin'])
  assert.deepEqual(await ctx.output(), ctx.bytes)
  assert.deepEqual(await fs.readFile(join(ctx.folder, 'file (1).bin')), ctx.bytes)
  assert.deepEqual(ctx.failures, [])
})

test('automatic resume verifies the partial file and restarts if bytes changed', async t => {
  const ctx = await setup(t)
  const first = ctx.connect([], loseFirstAck)
  first.ready()
  await first.send.enqueue(await ctx.pick(ctx.input))
  await ctx.waitFor(() => first.receive.file?.done === BLOCK)
  const state = await first.suspend()
  const parts = join(ctx.folder, '.p2pfile-parts')
  const part = join(parts, (await fs.readdir(parts))[0])
  await fs.writeFile(part, Buffer.alloc(BLOCK))
  const next = ctx.connect(state)
  next.ready()
  await ctx.waitFor(() => next.send.history.length === 1)
  assert.equal(next.send.history[0].resumed, 0)
  assert.deepEqual(await ctx.output(), ctx.bytes)
  assert.deepEqual(ctx.failures, [])
})

test('a changed source stops automatic resume and shares only an error enum', async t => {
  const ctx = await setup(t)
  const first = ctx.connect([], loseFirstAck)
  first.ready()
  await first.send.enqueue(await ctx.pick(ctx.input))
  await ctx.waitFor(() => first.receive.file?.done === BLOCK)
  const state = await first.suspend()
  await fs.appendFile(ctx.input, 'new')
  const wire = []
  const next = ctx.connect(state, data => { wire.push(data) })
  next.ready()
  await ctx.waitFor(() => ctx.failures.length === 2)
  assert.deepEqual(ctx.failures.map(failure => failure.code), ['source', 'source'])
  assert.deepEqual(wire, [JSON.stringify({ type: 'error', code: 'source' })])
  await assert.rejects(ctx.output(), { code: 'ENOENT' })
})

test('sender catches a synchronous data channel error without consuming the selection', async t => {
  const ctx = await setup(t, 123)
  const first = ctx.connect([], () => { throw new Error('send failed') })
  first.ready()
  await first.send.enqueue(await ctx.pick(ctx.input))
  assert.deepEqual(ctx.failures.map(failure => failure.code), ['channel'])
  const next = ctx.connect(await first.suspend())
  next.ready()
  await ctx.waitFor(() => next.send.history.length === 1)
  assert.deepEqual(await ctx.output(), ctx.bytes)
})

test('an open but stalled channel times out, allowing for pause, slow writes and hashing', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const failures = []
  const client = new Transfer({
    host: false, channel: { send() {} }, update() {},
    failure: (_, code) => failures.push(code)
  })
  t.after(() => client.close())
  client.file = { phase: 'checking' }
  for (let i = 0; i < 12; i++) {
    now += 10_000
    client.receive('busy')
    client.tick()
  }
  for (const flag of ['paused', 'busy']) {
    client[flag] = true
    for (let i = 0; i < 12; i++) {
      now += 10_000
      client.receive('alive')
      client.tick()
    }
    client[flag] = false
  }
  assert.deepEqual(failures, [])
  client.tick()
  assert.deepEqual(failures, ['channel'])
})

test('a delayed read finishing after leave cannot touch the next selection', async t => {
  const ctx = await setup(t, 123)
  const gate = Promise.withResolvers()
  const read = ctx.sender.read.bind(ctx.sender)
  let reading = false
  ctx.sender.read = async () => {
    const block = await read()
    reading = true
    await gate.promise
    return block
  }
  let bytes = 0
  const first = ctx.connect([], data => {
    if (typeof data !== 'string') bytes += data.byteLength
  })
  first.ready()
  await first.send.enqueue(await ctx.pick(ctx.input))
  await ctx.waitFor(() => reading)
  const pending = first.suspend()
  await ctx.sender.clear()
  const [current] = await ctx.pick(ctx.input)
  await ctx.sender.source(current.token)
  gate.resolve()
  const [old] = await pending
  await assert.rejects(ctx.sender.source(old.queue[0].token), /重新选择/)
  await ctx.sender.position({ offset: 0, digest: '' })
  assert.deepEqual(await read(), ctx.bytes)
  assert.equal(bytes, 0)
  assert.deepEqual(ctx.failures, [])
})

for (const code of ['disk', 'integrity']) {
  test('receiver reports ' + code + ' without exposing paths or attempting network recovery', async t => {
    const ctx = await setup(t, 123)
    const errors = []
    if (code === 'disk') ctx.receiver.write = async () => { throw new Error('磁盘空间不足 ' + ctx.folder) }
    const first = ctx.connect([], data => {
      if (typeof data === 'string') {
        if (data.includes('"error"')) errors.push(JSON.parse(data))
      } else if (code === 'integrity') data[0] ^= 0xff
    })
    first.ready()
    await first.send.enqueue(await ctx.pick(ctx.input))
    await ctx.waitFor(() => ctx.failures.length === 2)
    assert.deepEqual(errors, [{ type: 'error', code }])
    assert.deepEqual(ctx.failures.map(error => error.code), [code, code])
    assert.equal(ctx.failures[1].message.includes(ctx.folder), false)
    await assert.rejects(ctx.output(), { code: 'ENOENT' })
  })
}
