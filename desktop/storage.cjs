'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { isUint8Array } = require('node:util/types')

const { O_RDWR, O_RDONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, COPYFILE_EXCL } = fs.constants
const safeFlags = (O_NOFOLLOW || 0) | (O_NONBLOCK || 0)
const partsFolder = '.p2pfile-parts'
const sha256 = () => createHash('sha256')
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const isSize = value => Number.isSafeInteger(value) && value >= 0

// Apply the same filename rules on both platforms, before constructing any paths.
function checkName(name) {
  if (typeof name !== 'string' || !name || !name.isWellFormed() ||
      Buffer.byteLength(name) > 255 || name.toLowerCase() === partsFolder ||
      /[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|[ .]$/u.test(name) ||
      /^(con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(\.|$)/i.test(name)) {
    throw new Error('文件名不适用于 Windows 和 macOS，请重命名后重试')
  }
}

async function checkDirectory(directory) {
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error('请选择真实目录，不能使用符号链接')
}

async function checkPath(filename, stat, partial) {
  const current = await fs.lstat(filename, { bigint: true })
  if (!current.isFile() || (partial && current.nlink !== 1n) ||
      (stat && (stat.dev !== current.dev || stat.ino !== current.ino))) {
    throw new Error('文件路径异常，请检查链接或重新选择位置')
  }
}

async function openRegular(filename, partial = false) {
  let file
  try {
    if (partial) {
      try {
        file = await fs.open(filename, O_CREAT | O_EXCL | O_RDWR | safeFlags, 0o600)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    if (!file) {
      // O_NOFOLLOW is unavailable on Windows. Check before opening and compare
      // the actual descriptor to the directory entry afterwards on both systems.
      await checkPath(filename, null, partial)
      file = await fs.open(filename, (partial ? O_RDWR : O_RDONLY) | safeFlags)
    }
    const stat = await file.stat({ bigint: true })
    await checkPath(filename, stat, partial)
    if (!stat.isFile() || !isSize(Number(stat.size))) throw new Error('不支持此文件类型或大小')
    return { file, stat }
  } catch (error) {
    await file?.close()
    throw error
  }
}

function reader(file, getSize) {
  let closing
  function close() {
    return closing ??= file.close()
  }
  function ensureOpen() {
    if (closing) throw new Error('文件已关闭')
  }

  async function fill(buffer, offset) {
    let count = 0
    while (count < buffer.length) {
      ensureOpen()
      const { bytesRead } = await file.read(buffer, count, buffer.length - count, offset + count)
      if (!bytesRead) throw new Error('文件已被修改，请重试')
      count += bytesRead
    }
    ensureOpen()
    return buffer
  }

  async function prefixHash(length) {
    ensureOpen()
    if (!isSize(length) || length > getSize()) throw new Error('续传位置无效')
    const hash = sha256()
    const block = Buffer.allocUnsafe(Math.min(length, 1024 * 1024))
    for (let pos = 0; pos < length; pos += block.length) {
      hash.update(await fill(block.subarray(0, Math.min(block.length, length - pos)), pos))
    }
    return hash
  }
  return { close, ensureOpen, fill, prefixHash }
}

async function openSource(filename) {
  const name = path.basename(filename).normalize('NFC')
  checkName(name)
  const { file, stat } = await openRegular(filename)
  const size = Number(stat.size)
  const { close, ensureOpen, fill, prefixHash } = reader(file, () => size)
  async function checkUnchanged() {
    const current = await file.stat({ bigint: true })
    ensureOpen()
    if (current.size !== stat.size || current.mtimeNs !== stat.mtimeNs) {
      throw new Error('源文件已修改，请重新选择')
    }
  }
  async function read(offset, length) {
    if (!isSize(offset) || !isSize(length) || offset > size) throw new Error('读取范围无效')
    // Keep even a short final chunk separate from Node's shared buffer pool.
    const block = await fill(Buffer.allocUnsafeSlow(Math.min(length, size - offset)), offset)
    if (offset + block.length === size) await checkUnchanged()
    return block
  }

  try {
    // This bounded fingerprint only locates a potential partial file. Both
    // peers still verify the resumed prefix and the entire finished file.
    const fingerprint = sha256().update(JSON.stringify([name, size]))
    const width = Math.min(size, 64 * 1024)
    const last = size - width
    for (const start of new Set([0, Math.floor(last / 2), last])) {
      fingerprint.update(await read(start, width))
    }
    const id = fingerprint.digest('hex')
    return {
      meta: { id, name, size }, read, close,
      async prefixHash(length) {
        const hash = await prefixHash(length)
        await checkUnchanged()
        return hash
      }
    }
  } catch (error) {
    await close()
    throw error
  }
}

function numberedName(name, number) {
  if (!number) return name
  const suffix = ` (${number})`
  let ext = path.extname(name)
  if (Buffer.byteLength(ext) > 200) ext = ''
  const stem = Array.from(name.slice(0, name.length - ext.length))
  const budget = 255 - Buffer.byteLength(suffix + ext)
  while (Buffer.byteLength(stem.join('')) > budget) stem.pop()
  return stem.join('') + suffix + ext
}

async function publish(part, directory, name) {
  for (let n = 0; n < 10000; n++) {
    const basename = numberedName(name, n)
    const destination = path.join(directory, basename)
    try {
      // A plain rename could overwrite an existing file. A link publishes the
      // verified content in one step. FAT/exFAT need an exclusive copy instead.
      try {
        await fs.link(part, destination)
      } catch (error) {
        if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EXDEV', 'EINVAL'].includes(error.code)) throw error
        await fs.copyFile(part, destination, COPYFILE_EXCL)
      }
      return basename
    } catch (error) {
      if (!['EEXIST', 'EISDIR'].includes(error.code)) throw error
    }
  }
  throw new Error('同名文件过多，请更换保存目录')
}

async function openSink(directory, { id, name, size }) {
  checkName(name)
  if (!isDigest(id) || !isSize(size)) throw new Error('文件信息无效')
  await checkDirectory(directory)
  const root = await fs.realpath(directory)
  const parts = path.join(root, partsFolder)
  try {
    await fs.mkdir(parts, { mode: 0o700 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  await checkDirectory(parts)
  const key = sha256().update(JSON.stringify([id, name, size])).digest('hex')
  const part = path.join(parts, key + '.part')
  const { file, stat } = await openRegular(part, true)
  let offset = Number(stat.size)
  const { close, ensureOpen, prefixHash } = reader(file, () => offset)
  if (offset > size) {
    await close()
    throw new Error('续传文件大小异常，请检查保存目录')
  }

  async function reset() {
    ensureOpen()
    await file.truncate(0)
    offset = 0
  }

  async function write(block) {
    ensureOpen()
    if (!isUint8Array(block) || block.byteLength > size - offset) {
      throw new Error('分片无效或超出文件大小')
    }
    for (let pos = 0; pos < block.byteLength;) {
      ensureOpen()
      const { bytesWritten } = await file.write(block, pos, block.byteLength - pos, offset)
      if (!bytesWritten) throw new Error('写入失败，请检查磁盘空间')
      offset += bytesWritten
      pos += bytesWritten
    }
  }

  async function finish(expected) {
    ensureOpen()
    if (!isDigest(expected) || offset !== size) throw new Error('传输未完成或校验信息无效')
    await file.sync()
    const hash = await prefixHash(size)
    if (hash.digest('hex') !== expected) {
      await reset()
      throw new Error('文件校验失败，请重新发送')
    }
    await checkDirectory(parts)
    await checkPath(part, stat, true)
    if ((await file.stat()).size !== size) throw new Error('接收文件已修改，请重试')
    ensureOpen()
    const basename = await publish(part, root, name)
    await close()
    await fs.unlink(part)
    return basename
  }

  return { get offset() { return offset }, write, reset, prefixHash, finish, close }
}

module.exports = { openSource, openSink }
