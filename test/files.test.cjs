'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash, randomBytes } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { Files } = require('../desktop/files.cjs')

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

async function setup(t, bytes) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p2pfile-session-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const input = path.join(directory, 'sample.bin')
  const output = path.join(directory, 'out')
  await fs.mkdir(output)
  await fs.writeFile(input, bytes)

  // Create fresh instances on every attempt. Only the disk state survives.
  async function transfer(run) {
    const sender = new Files()
    const receiver = new Files()
    try {
      await receiver.selectFolder(async () => ({ filePaths: [output] }))
      receiver.confirm()
      const [{ token }] = await sender.selectFiles(async () => ({ filePaths: [input] }))
      const meta = await sender.source(token)
      const resume = await receiver.sink(structuredClone(meta))
      const start = await sender.position(structuredClone(resume))
      await receiver.start(start)
      const next = async () => receiver.write(structuredClone(await sender.read()))
      await run({ sender, receiver, meta, resume, start, next })
    } finally {
      await Promise.all([sender.clear(), receiver.clear()])
    }
  }

  return { input, destination: path.join(output, path.basename(input)), transfer }
}

test('restart resumes at the verified position and seals the entire file, including its prefix', async t => {
  const bytes = randomBytes(5 * 1024 * 1024 + 123)
  const { destination, transfer } = await setup(t, bytes)
  let offset
  await transfer(async ({ start, next }) => {
    assert.equal(start, 0)
    offset = await next()
    assert.ok(offset > 0 && offset < bytes.length)
  })
  await assert.rejects(fs.access(destination), { code: 'ENOENT' })
  await transfer(async ({ sender, receiver, resume, start, next }) => {
    assert.equal(start, offset)
    assert.equal(resume.digest, digest(bytes.subarray(0, offset)))
    let position = start
    while (position < bytes.length) position = await next()
    const hash = await sender.seal()
    assert.equal(hash, digest(bytes))
    assert.equal(await receiver.finish(hash), path.basename(destination))
  })
  assert.deepEqual(await fs.readFile(destination), bytes)
})

test('same sampled fingerprint but changed prefix restarts at zero, corrupt payload cannot be published', async t => {
  const bytes = randomBytes(5 * 1024 * 1024 + 129)
  const { input, destination, transfer } = await setup(t, bytes)
  let previousId, offset
  await transfer(async ({ meta, next }) => {
    previousId = meta.id
    offset = await next()
  })

  // Change one byte outside the first, middle and last fingerprint samples.
  const index = 90323
  assert.ok(offset > index)
  bytes[index] ^= 0xff
  await fs.writeFile(input, bytes)
  await transfer(async ({ sender, receiver, meta, resume, start, next }) => {
    assert.equal(meta.id, previousId)
    assert.equal(resume.offset, offset)
    assert.notEqual(resume.digest, digest(bytes.subarray(0, offset)))
    assert.equal(start, 0)
    const damaged = structuredClone(await sender.read())
    damaged[11] ^= 0xff
    let position = await receiver.write(damaged)
    while (position < bytes.length) position = await next()
    const hash = await sender.seal()
    assert.equal(hash, digest(bytes))
    await assert.rejects(receiver.finish(hash), /校验失败/)
  })
  await assert.rejects(fs.access(destination), { code: 'ENOENT' })
  await transfer(async ({ sender, receiver, resume, start, next }) => {
    assert.equal(resume.offset, 0)
    let position = start
    while (position < bytes.length) position = await next()
    await receiver.finish(await sender.seal())
  })
  assert.deepEqual(await fs.readFile(destination), bytes)
})
