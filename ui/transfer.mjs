// One reliable, ordered SCTP stream. Each disk operation batches up to 16
// packets, and cumulative write acknowledgments cap memory even on slow disks.
const PACKET = 64 * 1024
const BLOCK = 1024 * 1024
const WINDOW = 8 * BLOCK

function check(value) {
  if (!value) throw new Error('收到无效的传输数据')
}

export class Transfer {
  constructor({ host, channel, update, failure }) {
    this.host = host
    this.channel = channel
    this.update = update
    this.failure = failure
    this.queue = []
    this.available = host
    this.waiters = new Set()
    this.pendingBytes = 0
    this.history = []
    this.channel.bufferedAmountLowThreshold = 2 * BLOCK
    this.channel.onbufferedamountlow = () => this.wake()
    let receiving = Promise.resolve()
    this.channel.onmessage = ({ data }) => {
      if (this.closed) return
      if (typeof data === 'string' && data === 'ready' && !this.available) {
        this.available = true
        this.refresh()
        return
      }
      const length = typeof data === 'string' ? data.length : data.byteLength
      this.pendingBytes += length
      if (!length || length > PACKET || this.pendingBytes > WINDOW + BLOCK) {
        return this.fail(new Error('对方超出传输窗口'))
      }
      receiving = receiving.then(async () => {
        if (this.closed) return
        if (typeof data === 'string') {
          check(length <= 4096)
          const msg = JSON.parse(data)
          if (msg.type === 'error') throw new Error('对方终止了传输，请检查对方的文件或磁盘空间')
          if (this.host) await this.hostMessage(msg)
          else await this.guestMessage(msg)
        } else {
          await this.chunk(new Uint8Array(data))
        }
        this.pendingBytes -= length
      }).catch(error => this.fail(error))
    }
    this.timer = setInterval(() => this.refresh(), 350)
    this.refresh()
  }

  send(type, fields = {}) {
    if (!this.closed) this.channel.send(JSON.stringify({ type, ...fields }))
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
    if (this.closed || !this.available || this.host) return
    this.queue.push(...items)
    this.refresh()
    if (!this.file) await this.next()
  }

  async next() {
    if (this.closed || !this.queue.length) return
    const { token, name } = this.queue.shift()
    const file = this.file = { name, size: 0, done: 0, phase: 'prepare' }
    this.refresh()
    try {
      const meta = await disk.source(token)
      if (this.closed) return
      Object.assign(file, meta, { phase: 'checking' })
      this.send('offer', { meta })
      this.refresh()
    } catch (error) {
      if (this.closed) return
      this.complete(null, error.message)
      await this.next()
    }
  }

  move(offset) {
    const now = performance.now()
    Object.assign(this.file, {
      phase: 'moving', done: offset, sent: offset, resumed: offset, samples: [[now, offset]], since: now
    })
    this.refresh()
  }

  async guestMessage(msg) {
    const file = this.file
    check(file)
    if (msg.type === 'accept') {
      check(file.phase === 'checking' && Number.isSafeInteger(msg.offset) && msg.offset >= 0 && msg.offset <= file.size)
      const offset = await disk.position({ offset: msg.offset, digest: msg.digest })
      if (this.closed) return
      this.send('start', { offset })
      this.move(offset)
      this.pump(file).catch(error => this.fail(error))
    } else if (msg.type === 'ack') {
      check(file.phase === 'moving' && Number.isSafeInteger(msg.offset) && msg.offset > file.done && msg.offset <= file.sent)
      file.done = msg.offset
      this.wake()
    } else if (msg.type === 'complete') {
      check(file.phase === 'verify')
      this.complete(file.name)
      await this.next()
    } else check(false)
  }

  wake() {
    for (const resolve of this.waiters) resolve()
    this.waiters.clear()
  }

  pause() {
    if (this.host || this.file?.phase !== 'moving') return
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
      const block = await disk.read()
      check(block.byteLength > 0)
      for (let index = 0; index < block.byteLength; index += PACKET) {
        while (!this.closed && blocked()) await wait()
        if (this.closed) return
        const packet = block.subarray(index, index + PACKET)
        this.channel.send(packet)
        file.sent += packet.byteLength
      }
    }
    while (!this.closed && (this.paused || file.done < file.size)) await wait()
    if (this.closed) return
    this.verifying(file)
    this.send('finish', { digest: await disk.seal() })
  }

  async hostMessage(msg) {
    const file = this.file
    if (msg.type === 'offer') {
      const meta = msg.meta
      check(!file && typeof meta.name === 'string' && Number.isSafeInteger(meta.size) && meta.size >= 0)
      this.file = { name: meta.name, size: meta.size, done: 0, phase: 'checking' }
      this.refresh()
      this.send('accept', await disk.sink(meta))
    } else if (msg.type === 'start') {
      check(file?.phase === 'checking')
      await disk.start(msg.offset)
      if (this.closed) return
      this.move(msg.offset)
      this.used = 0
      this.block = new Uint8Array(Math.min(BLOCK, file.size - msg.offset))
    } else if (msg.type === 'pause') {
      check(file?.phase === 'moving' && typeof msg.value === 'boolean')
      this.setPaused(msg.value)
    } else if (msg.type === 'finish') {
      check(file?.phase === 'moving' && file.done === file.size && !this.used)
      this.verifying(file)
      const name = await disk.finish(msg.digest)
      if (this.closed) return
      this.complete(name)
      this.send('complete')
    } else check(false)
  }

  async chunk(packet) {
    const file = this.file
    check(this.host && file?.phase === 'moving' && this.used + packet.length <= this.block.length)
    this.block.set(packet, this.used)
    this.used += packet.length
    if (this.used === this.block.length) {
      file.done = await disk.write(this.block)
      this.used = 0
      const left = file.size - file.done
      if (left < BLOCK) this.block = new Uint8Array(left)
      this.send('ack', { offset: file.done })
    }
  }

  complete(name, error) {
    const { size, resumed, average } = this.file
    this.history.unshift({ name: name || this.file.name, size, resumed, average, error })
    this.file = null
    this.paused = false
    this.refresh()
  }

  fail(error) {
    if (this.closed) return
    if (this.channel.readyState === 'open') this.send('error')
    this.failure(error.message || '传输中断，重新连接后可续传')
  }

  close() {
    this.closed = true
    clearInterval(this.timer)
    this.wake()
  }
}
