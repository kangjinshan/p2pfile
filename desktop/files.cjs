'use strict'

const path = require('node:path')
const fs = require('node:fs/promises')
const { randomUUID } = require('node:crypto')
const { openSource, openSink } = require('./storage.cjs')

const BLOCK = 1024 * 1024

// Only native picker results become capabilities. The renderer cannot supply an
// arbitrary path to a read, write or reveal operation.
class Files {
  #paths = new Map()
  #directory
  #active
  #generation = 0
  #confirmed = false

  async selectFolder(dialog) {
    const generation = this.#generation
    const result = await dialog()
    if (result.canceled || generation !== this.#generation) return null
    const directory = await fs.realpath(result.filePaths[0])
    await fs.access(directory, fs.constants.W_OK)
    if (generation !== this.#generation) return null
    this.#confirmed = false
    this.#directory = directory
    return directory
  }

  confirm() {
    if (!this.#directory) throw new Error('请先选择保存位置')
    this.#confirmed = true
  }

  get folder() {
    return this.#confirmed ? this.#directory : null
  }

  async selectFiles(dialog) {
    const generation = this.#generation
    const result = await dialog()
    if (result.canceled || generation !== this.#generation) return []
    return result.filePaths.map(filename => {
      const token = randomUUID()
      this.#paths.set(token, filename)
      return { token, name: path.basename(filename) }
    })
  }

  async #open(kind, create) {
    if (this.#active) throw new Error('上一个文件尚未结束')
    const record = this.#active = { kind, position: 0 }
    try {
      const handle = await create()
      if (record !== this.#active) {
        await handle.close()
        throw new Error('会话已结束')
      }
      record.handle = handle
      return record
    } catch (e) {
      if (record === this.#active) this.#active = null
      throw e
    }
  }

  #get(kind) {
    const record = this.#active
    if (!record?.handle || record.kind !== kind) throw new Error('没有正在传输的文件')
    return record
  }

  async source(token) {
    const filename = this.#paths.get(token)
    if (!filename) throw new Error('请重新选择发送文件')
    this.#paths.delete(token)
    const record = await this.#open('source', () => openSource(filename))
    return record.handle.meta
  }

  async position({ offset, digest }) {
    const record = this.#get('source')
    const hash = await record.handle.prefixHash(offset)
    if (hash.copy().digest('hex') !== digest) {
      record.hash = await record.handle.prefixHash(0)
      record.position = 0
    } else {
      record.hash = hash
      record.position = offset
    }
    return record.position
  }

  async read() {
    const record = this.#get('source')
    const data = await record.handle.read(record.position, BLOCK)
    record.hash.update(data)
    record.position += data.length
    return data
  }

  async seal() {
    const record = this.#get('source')
    if (record.position !== record.handle.meta.size) throw new Error('源文件未读完')
    const digest = record.hash.digest('hex')
    await this.abort()
    return digest
  }

  async sink(meta) {
    if (!this.folder) throw new Error('还未确认接收目录')
    const { handle } = await this.#open('sink', () => openSink(this.folder, meta))
    const offset = handle.offset
    const hash = await handle.prefixHash(offset)
    return { offset, digest: hash.digest('hex') }
  }

  async start(offset) {
    const { handle } = this.#get('sink')
    if (offset === 0 && handle.offset) await handle.reset()
    if (offset !== handle.offset) throw new Error('续传位置无效')
  }

  async write(data) {
    if (!data?.byteLength || data.byteLength > BLOCK) throw new Error('无效分片')
    const { handle } = this.#get('sink')
    await handle.write(data)
    return handle.offset
  }

  async finish(digest) {
    const record = this.#get('sink')
    const name = await record.handle.finish(digest)
    if (this.#active === record) this.#active = null
    return name
  }

  async abort() {
    const record = this.#active
    this.#active = null
    await record?.handle?.close()
  }

  async clear() {
    this.#generation++
    this.#paths.clear()
    this.#directory = null
    this.#confirmed = false
    await this.abort()
  }
}

module.exports = { Files }
