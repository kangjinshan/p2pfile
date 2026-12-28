// Only an already approved pair can resume. Keep the capability in memory
// for the lifetime of this room, never in URLs, logs or local storage.
export class Room {
  constructor({ url, hello, receive, status, expired }) {
    Object.assign(this, { url, hello, receive, status, expired })
    this.attempt = 0
    this.online = () => {
      if (!this.ws && !this.closed) this.connect()
    }
    window.addEventListener('online', this.online)
    this.connect()
  }

  connect() {
    clearTimeout(this.retry)
    const ws = this.ws = new WebSocket(this.url)
    const lost = message => {
      if (ws !== this.ws) return
      this.detach()
      if (!this.pair) return this.expired(message)
      this.expiry ??= setTimeout(() => this.expired('房间服务断开已满 5 分钟'), 300_000)
      const delay = Math.min(12, 2 ** this.attempt++)
      this.status(false, delay)
      this.retry = setTimeout(() => this.connect(), delay * 1000)
    }
    this.timeout = setTimeout(() => lost('房间服务连接超时，请检查网络后重试'), 12_000)
    ws.onopen = () => {
      if (ws !== this.ws) return
      ws.send(JSON.stringify(this.pair ? { type: 'resume', code: this.code, token: this.token } : this.hello))
    }
    ws.onclose = () => lost('房间服务连接已断开，请重新连接')
    ws.onmessage = ({ data }) => {
      if (ws !== this.ws) return
      let msg
      try { msg = JSON.parse(data) } catch { return lost('房间服务响应无效') }
      if (typeof msg?.type !== 'string') return lost('房间服务响应无效')
      if (!this.ready) {
        if (msg.type === 'error') {
          if (!this.pair) return this.receive(msg)
          if (!msg.expired) return lost(msg.message)
          return this.expired(msg.message)
        }
        if (this.pair) {
          if (msg.type !== 'resumed' || msg.requestId !== this.pair) return this.expired('原配对已失效，请重新加入')
        } else {
          if (msg.type !== (this.hello.type === 'create' ? 'created' : 'waiting') ||
              msg.v !== 2 || !/^[\w-]{43}$/.test(msg.token)) return this.expired('房间服务版本不匹配')
          this.token = msg.token
          this.code = msg.code
        }
        clearTimeout(this.timeout)
        clearTimeout(this.expiry)
        this.expiry = null
        this.attempt = 0
        this.ready = true
        this.status(true)
        this.ping = setInterval(() => {
          if (Date.now() - this.lastPong > 30_000) lost('房间服务长时间无响应')
          else this.send('ping')
        }, 12_000)
        this.lastPong = Date.now()
      }
      if (msg.type === 'pong') this.lastPong = Date.now()
      else this.receive(msg)
    }
  }

  send(type, fields) {
    if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify({ type, ...fields }))
    return true
  }

  detach() {
    clearTimeout(this.timeout)
    clearInterval(this.ping)
    this.ready = false
    const ws = this.ws
    this.ws = null
    ws?.close()
  }

  close() {
    this.closed = true
    const notified = this.send('leave')
    this.detach()
    this.token = this.pair = null
    clearTimeout(this.expiry)
    clearTimeout(this.retry)
    window.removeEventListener('online', this.online)
    return notified
  }
}
