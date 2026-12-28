// One reliable, ordered SCTP stream. Each disk operation batches up to 16
// packets, and cumulative write acknowledgments cap memory even on slow disks.
const PACKET = 64 * 1024
const BLOCK = 1024 * 1024
const WINDOW = 8 * BLOCK
const HEARTBEAT = 10_000
const TIMEOUT = 90_000
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const remoteErrors = {
  disk: '对方无法写入文件，请检查保存位置、权限和剩余空间',
  source: '对方的源文件已变化或不可读，请重新选择文件',
  integrity: '对方校验文件失败，请重新发送',
  protocol: '对方收到无效的传输数据，请检查两端版本'
}

function check(value) {
  if (!value) throw new Error('收到无效的传输数据')
}

export class Transfer {
  constructor({ host, channel, update, failure, resume, left, io = globalThis.disk }) {
    this.host = host
    this.channel = channel
    this.update = update
    this.failure = failure
    this.left = left
    this.io = io
    this.queue = resume?.queue ?? []
    this.history = resume?.history ?? []
    this.receipt = resume?.receipt
    this.paused = resume?.paused ?? false
    this.available = host
    this.waiters = new Set()
    this.pendingBytes = 0
    this.receiving = Promise.resolve()
    this.lastReceived = this.lastSent = this.lastProgress = performance.now()
    this.channel.bufferedAmountLowThreshold = 2 * BLOCK
    this.channel.onbufferedamountlow = () => this.wake()
    this.channel.onmessage = ({ data }) => this.receive(data)
    this.timer = setInterval(() => this.tick(), 350)
    this.refresh()
  }

  receive(data) {
    if (this.closed) return
    if (data === 'leave') return this.left?.()
    this.heardPeer = true
    this.lastReceived = performance.now()
    // Bypass the ordered disk queue so hashing and slow writes cannot hide
    // peer liveness. A plain heartbeat alone does not count as file progress.
    if (data === 'alive') return
    this.lastProgress = this.lastReceived
    if (data === 'busy') return
    if (data === 'ready' && !this.available) {
      this.available = true
      this.refresh()
      this.next()
      return
    }
    const length = typeof data === 'string' ? data.length : data.byteLength
    this.pendingBytes += length
    if (!length || length > PACKET || this.pendingBytes > WINDOW + BLOCK) {
      return this.fail(new Error('对方超出传输窗口'))
    }
    this.receiving = this.receiving.then(async () => {
      if (this.closed) return
      if (typeof data === 'string') {
        check(length <= 4096)
        const msg = JSON.parse(data)
        if (msg.type === 'error') {
          check(typeof msg.code === 'string' && Object.hasOwn(remoteErrors, msg.code))
          return this.fail(new Error(remoteErrors[msg.code]), msg.code, true)
        }
        if (this.host) await this.hostMessage(msg)
        else await this.guestMessage(msg)
      } else {
        await this.chunk(new Uint8Array(data))
      }
      this.pendingBytes -= length
    }).catch(error => this.fail(error))
  }

  tick(now = performance.now()) {
    if (this.closed) return
    const stalled = this.file && !this.paused && !this.busy && now - this.lastProgress > TIMEOUT
    if (stalled || now - this.lastReceived > TIMEOUT) {
      return this.fail(new Error('直连数据通道长时间无响应'), 'channel')
    }
    // The guest can still be verifying its ICE route after the host sends
    // "ready". Wait for its first message before sending anything else.
    if (this.heardPeer && now - this.lastSent > HEARTBEAT) {
      // Partial blocks on a slow connection may not yet have generated an ACK.
      this.write(this.busy || this.receivedPacket ? 'busy' : 'alive')
      this.receivedPacket = false
    }
    this.refresh()
  }

  write(data) {
    if (this.closed) return
    try {
      this.channel.send(data)
      this.lastSent = performance.now()
    } catch {
      this.fail(new Error('直连数据通道发送失败'), 'channel')
    }
  }

  send(type, fields = {}) {
    this.write(JSON.stringify({ type, ...fields }))
  }

  async disk(action, arg) {
    this.busy = true
    try {
      return await this.io[action](arg)
    } catch (error) {
      const integrity = action === 'finish' && /校验失败|接收文件已修改/.test(error.message)
      this.fail(error, integrity ? 'integrity' : this.host ? 'disk' : 'source')
      throw error
    } finally {
      this.busy = false
      this.lastProgress = performance.now()
    }
  }

  refresh() {
    if (this.closed) return
    const file = this.file
    let speed = 0
    if (file?.phase === 'moving' && !this.paused) {
      const now = performance.now()
      const points = file.samples
      while (points.length > 1 && points[1][0] < now - 1800) points.shift()
      if (now - points.at(-1)[0] >= 250) points.push([now, file.done])
      const elapsed = now - points[0][0]
      if (elapsed > 150) speed = 1000 * (file.done - points[0][1]) / elapsed
    }
    this.update({ file, speed, paused: this.paused, queue: this.queue, available: this.available, history: this.history })
  }

  async enqueue(items) {
    if (this.closed || this.host) return
    // This ID, unlike the native picker token, is safe to share with the peer.
    for (const item of items) this.queue.push({ ...item, task: crypto.randomUUID() })
    this.refresh()
    if (this.available && !this.file) await this.next()
  }

  next() {
    if (this.closed || this.file || !this.queue.length) return
    const { token, name, task } = this.item = this.queue.shift()
    const file = this.file = { name, size: 0, done: 0, phase: 'prepare' }
    this.refresh()
    this.starting = this.disk('source', token).then(meta => {
      if (this.closed) return
      Object.assign(file, meta, { phase: 'checking' })
      this.send('offer', { task, meta })
      this.refresh()
    }).catch(error => this.fail(error))
    return this.starting
  }

  move(offset, paused) {
    const now = performance.now()
    this.paused = paused
    Object.assign(this.file, {
      phase: 'moving', done: offset, sent: offset, resumed: offset, samples: [[now, offset]], since: now, pauseTime: now
    })
    this.refresh()
  }

  async guestMessage(msg) {
    const file = this.file
    check(file)
    if (msg.type === 'accept') {
      check(file.phase === 'checking' && Number.isSafeInteger(msg.offset) && msg.offset >= 0 && msg.offset <= file.size && digest(msg.digest))
      const offset = await this.disk('position', { offset: msg.offset, digest: msg.digest })
      if (this.closed) return
      this.send('start', { offset, paused: this.paused })
      if (this.closed) return
      this.move(offset, this.paused)
      this.pumping = this.pump(file).catch(error => this.fail(error))
    } else if (msg.type === 'ack') {
      check(file.phase === 'moving' && Number.isSafeInteger(msg.offset) && msg.offset > file.done && msg.offset <= file.sent)
      file.done = msg.offset
      this.wake()
    } else if (msg.type === 'complete') {
      check((file.phase === 'verify' || file.phase === 'checking') &&
        msg.task === this.item.task && digest(msg.digest) && msg.digest === this.item.digest)
      if (file.phase === 'checking') Object.assign(file, { resumed: file.size, average: this.item.average })
      const released = this.disk('release', this.item.token)
      this.complete(file.name)
      await released
      await this.next()
    } else check(false)
  }

  wake() {
    for (const resolve of this.waiters) resolve()
    this.waiters.clear()
  }

  pause() {
    if (this.closed || this.host || this.file?.phase !== 'moving') return
    this.setPaused(!this.paused)
    this.send('pause', { value: this.paused })
    this.wake()
  }

  setPaused(paused) {
    if (this.paused === paused) return
    const now = performance.now()
    if (paused) this.file.pauseTime = now
    else {
      this.file.since += now - this.file.pauseTime
      this.file.samples = [[now, this.file.done]]
    }
    this.lastProgress = now
    this.paused = paused
    this.refresh()
  }

  verifying(file) {
    file.average = 1000 * (file.size - file.resumed) / Math.max(1, performance.now() - file.since)
    file.phase = 'verify'
    this.refresh()
  }

  async pump(file) {
    const blocked = () => this.paused || this.channel.bufferedAmount > 4 * BLOCK
    const wait = () => new Promise(resolve => this.waiters.add(resolve))
    while (file.sent < file.size) {
      while (!this.closed && (blocked() || file.sent - file.done >= WINDOW)) await wait()
      if (this.closed) return
      const block = await this.disk('read')
      if (this.closed) return
      check(block.byteLength > 0)
      for (let index = 0; index < block.byteLength; index += PACKET) {
        while (!this.closed && blocked()) await wait()
        if (this.closed) return
        const packet = block.subarray(index, index + PACKET)
        this.write(packet)
        file.sent += packet.byteLength
      }
    }
    while (!this.closed && (this.paused || file.done < file.size)) await wait()
    if (this.closed) return
    this.verifying(file)
    const hash = await this.disk('seal')
    if (this.closed) return
    Object.assign(this.item, { digest: hash, average: file.average })
    this.send('finish', { digest: hash })
  }

  async hostMessage(msg) {
    const file = this.file
    if (msg.type === 'offer') {
      const { meta, task } = msg
      check(!file && typeof task === 'string' && /^[a-f0-9-]{36}$/.test(task) && digest(meta.id) &&
        typeof meta.name === 'string' && Number.isSafeInteger(meta.size) && meta.size >= 0)
      // Only one item can be outstanding. Re-send its receipt if publication
      // succeeded but the previous channel died before the ACK arrived.
      if (this.receipt?.task === task) {
        check(this.receipt.id === meta.id)
        this.send('complete', { task, digest: this.receipt.digest })
        return
      }
      this.file = { task, id: meta.id, name: meta.name, size: meta.size, done: 0, phase: 'checking' }
      this.refresh()
      const resume = await this.disk('sink', meta)
      if (this.closed) return
      this.file.offset = resume.offset
      this.send('accept', resume)
    } else if (msg.type === 'start') {
      check(file?.phase === 'checking' && (msg.offset === 0 || file.offset === msg.offset) && typeof msg.paused === 'boolean')
      await this.disk('start', msg.offset)
      if (this.closed) return
      this.move(msg.offset, msg.paused)
      this.used = 0
      this.block = new Uint8Array(Math.min(BLOCK, file.size - msg.offset))
    } else if (msg.type === 'pause') {
      check(file?.phase === 'moving' && typeof msg.value === 'boolean')
      this.setPaused(msg.value)
    } else if (msg.type === 'finish') {
      check(file?.phase === 'moving' && file.done === file.size && !this.used && digest(msg.digest))
      this.verifying(file)
      const name = await this.disk('finish', msg.digest)
      // Even if suspended mid-publication, record the result before handing
      // the session state to the next channel.
      this.receipt = { task: file.task, id: file.id, digest: msg.digest }
      this.complete(name)
      this.send('complete', { task: file.task, digest: msg.digest })
    } else check(false)
  }

  async chunk(packet) {
    const file = this.file
    check(this.host && file?.phase === 'moving' && this.used + packet.length <= this.block.length)
    this.receivedPacket = true
    this.block.set(packet, this.used)
    this.used += packet.length
    if (this.used === this.block.length) {
      file.done = await this.disk('write', this.block)
      if (this.closed) return
      this.used = 0
      const left = file.size - file.done
      if (left < BLOCK) this.block = new Uint8Array(left)
      this.send('ack', { offset: file.done })
    }
  }

  complete(name) {
    const { size, resumed, average } = this.file
    this.history.unshift({ name, size, resumed, average })
    this.file = this.item = null
    this.paused = false
    this.refresh()
  }

  fail(error, code = 'protocol', remote = false) {
    if (this.closed) return
    this.close()
    if (!remote && code !== 'channel' && this.channel.readyState === 'open') {
      try { this.channel.send(JSON.stringify({ type: 'error', code })) } catch {}
    }
    this.failure(error.message || '传输中断', code)
  }

  suspend() {
    if (this.suspending) return this.suspending
    this.close()
    // Issue abort before any await. A subsequent explicit leave may already
    // have cleared the session and opened a different file when work settles.
    this.suspending = Promise.all([this.io.abort(), this.starting, this.receiving, this.pumping]).then(() => ({
      queue: this.item ? [this.item, ...this.queue] : this.queue,
      paused: this.paused, history: this.history, receipt: this.receipt
    }))
    return this.suspending
  }

  close() {
    this.closed = true
    clearInterval(this.timer)
    this.wake()
  }
}
