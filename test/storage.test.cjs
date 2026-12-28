'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash, randomBytes } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { openSource, openSink } = require('../desktop/storage.cjs')

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const meta = { id: 'a'.repeat(64), name: 'hello.txt', size: 3 }

async function workspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p2pfile-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

test('resume after reopening both files at a non-aligned position and verify the full payload', async t => {
  const directory = await workspace(t)
  const output = path.join(directory, 'out')
  await fs.mkdir(output)
  const file = path.join(directory, '传输 🐋.bin')
  const bytes = randomBytes(12 * 1024 * 1024 + 7123)
  await fs.writeFile(file, bytes)
  const first = await openSource(file)
  const partial = await openSink(output, first.meta)
  assert.match(first.meta.id, /^[0-9a-f]{64}$/)
  const offset = 3198271
  await partial.write(await first.read(0, offset))
  await Promise.all([partial.close(), first.close()])
  await assert.rejects(fs.access(path.join(output, first.meta.name)), { code: 'ENOENT' })

  const source = await openSource(file)
  assert.deepEqual(source.meta, first.meta)
  const sink = await openSink(output, source.meta)
  assert.equal(sink.offset, offset)
  const hash = await source.prefixHash(offset)
  assert.equal(hash.copy().digest('hex'), (await sink.prefixHash(offset)).digest('hex'))
  assert.equal(hash.copy().digest('hex'), digest(bytes.subarray(0, offset)))
  while (sink.offset < bytes.length) {
    const block = await source.read(sink.offset, 64 * 1024)
    hash.update(block)
    await sink.write(block)
  }
  assert.equal(sink.offset, source.meta.size)
  const name = await sink.finish(hash.digest('hex'))
  await Promise.all([source.close(), sink.close()])
  assert.equal(name, first.meta.name)
  assert.deepEqual(await fs.readFile(path.join(output, name)), bytes)
  assert.deepEqual(await fs.readdir(path.join(output, '.p2pfile-parts')), [])
})

test('zero-byte files and repeated transfers never replace a previous file', async t => {
  const directory = await workspace(t)
  const file = path.join(directory, '空文件.txt')
  await fs.writeFile(file, '')
  const source = await openSource(file)
  assert.equal((await source.read(0, 10)).length, 0)
  const hash = (await source.prefixHash(0)).digest('hex')
  await source.close()
  await fs.writeFile(file, 'keep me')
  for (const n of [1, 2]) {
    const sink = await openSink(directory, source.meta)
    const name = await sink.finish(hash)
    assert.equal(name, '空文件 (' + n + ').txt')
    assert.equal((await fs.stat(path.join(directory, name))).size, 0)
  }
  assert.equal(await fs.readFile(file, 'utf8'), 'keep me')
})

test('exclusive copy fallback when a filesystem does not support hard links', async t => {
  const directory = await workspace(t)
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }) })
  const file = path.join(directory, meta.name)
  await fs.writeFile(file, 'old')
  const sink = await openSink(directory, meta)
  await sink.write(new Uint8Array([1, 2, 3]))
  const name = await sink.finish(digest(Buffer.from([1, 2, 3])))
  assert.equal(name, 'hello (1).txt')
  assert.equal(await fs.readFile(file, 'utf8'), 'old')
  assert.deepEqual(await fs.readFile(path.join(directory, name)), Buffer.from([1, 2, 3]))
})

test('invalid ranges are rejected and a bad full digest permits a clean retry', async t => {
  const directory = await workspace(t)
  const sink = await openSink(directory, meta)
  await assert.rejects(sink.write(Buffer.alloc(4)))
  await assert.rejects(sink.prefixHash(1))
  await assert.rejects(sink.finish(digest('abc')))
  assert.equal(sink.offset, 0)
  await sink.write(Buffer.from('xyz'))
  await assert.rejects(sink.finish(digest('abc')), /校验失败/)
  assert.equal(sink.offset, 0)
  await assert.rejects(fs.access(path.join(directory, meta.name)), { code: 'ENOENT' })
  await sink.write(Buffer.from('a'))
  await sink.reset()
  await sink.write(Buffer.from('abc'))
  await sink.finish(digest('abc'))
  assert.equal(await fs.readFile(path.join(directory, meta.name), 'utf8'), 'abc')
})

test('reject malformed metadata, path separators, Windows devices and hidden control characters', async t => {
  const directory = await workspace(t)
  for (const name of ['', '.', '..', '../a', 'a/b', 'a\\b', '/tmp/a', 'C:foo', 'x:stream',
    'nul', 'CON.txt', 'PRN .txt', 'COM1', 'LPT¹.exe', 'CONOUT$', 'bad ', 'bad.', 'a\0b',
    'a\u202eb', '.P2PFILE-PARTS', 'é'.repeat(128)]) {
    await assert.rejects(openSink(directory, { ...meta, name }), /文件名/)
  }
  for (const invalid of [{ size: 1.2 }, { size: -1 }, { size: 2 ** 53 }, { id: '..' }]) {
    await assert.rejects(openSink(directory, { ...meta, ...invalid }), /信息无效/)
  }
  assert.deepEqual(await fs.readdir(directory), [])
})

test('refuse hard links to unrelated files in the partial directory', async t => {
  const directory = await workspace(t)
  const existing = path.join(directory, 'existing')
  await fs.writeFile(existing, '123')
  const sink = await openSink(directory, meta)
  await sink.close()
  const parts = path.join(directory, '.p2pfile-parts')
  const part = path.join(parts, (await fs.readdir(parts))[0])
  await fs.unlink(part)
  await fs.link(existing, part)
  await assert.rejects(openSink(directory, meta), /文件路径/)
  assert.equal(await fs.readFile(existing, 'utf8'), '123')
})

test('refuse symlinks in staging and preserve an existing destination symlink', async t => {
  const directory = await workspace(t)
  const existing = path.join(directory, 'existing')
  const destination = path.join(directory, meta.name)
  await fs.writeFile(existing, '123')
  try {
    await fs.symlink(existing, destination, 'file')
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('symlink privilege unavailable')
    throw error
  }
  await assert.rejects(openSource(destination), /文件路径/)
  const parts = path.join(directory, '.p2pfile-parts')
  await fs.symlink(directory, parts, 'dir')
  await assert.rejects(openSink(directory, meta), /目录/)
  await fs.unlink(parts)
  const sink = await openSink(directory, meta)
  await sink.write(Buffer.from('abc'))
  assert.equal(await sink.finish(digest('abc')), 'hello (1).txt')
  const pending = await openSink(directory, meta)
  await pending.close()
  const part = path.join(parts, (await fs.readdir(parts))[0])
  await fs.unlink(part)
  await fs.symlink(existing, part, 'file')
  await assert.rejects(openSink(directory, meta), /文件路径/)
  assert.equal(await fs.readFile(destination, 'utf8'), '123')
})

test('closing while hashing cancels reads, and source changes abort a transfer', async t => {
  const directory = await workspace(t)
  const filename = path.join(directory, 'sample.bin')
  await fs.writeFile(filename, Buffer.alloc(4 * 1024 * 1024))
  const source = await openSource(filename)
  const cancelled = assert.rejects(source.prefixHash(source.meta.size), /已关闭|closed/)
  await Promise.all([source.close(), source.close(), cancelled])
  const changed = await openSource(filename)
  await assert.rejects(changed.read(-1, 10))
  await fs.appendFile(filename, 'more')
  await assert.rejects(changed.read(changed.meta.size - 1, 100), /源文件已修改/)
  await changed.close()
})
