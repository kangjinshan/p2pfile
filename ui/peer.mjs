import { Direct } from './direct.mjs'
import { Transfer } from './transfer.mjs'
import { diagnostics as net } from './diagnostics.mjs'

const fatal = {
  source: '源文件已变化或无法读取，请重新选择',
  disk: '接收端写入失败，请检查权限和剩余空间',
  integrity: '文件完整性校验失败，请重新发送',
  protocol: '传输协议异常，请检查双方版本'
}

// The peer is bound to one approval. The server assigns the next ICE round
// to both sides, so simultaneous failures still create just one new offer.
export class Peer {
  constructor({ host, requestId, room, waiting, connected, update, end }) {
    Object.assign(this, { host, requestId, room, waiting, connected, update, end })
    room.pair = requestId
    this.round = this.failures = 0
    this.picked = []
    this.online = () => {
      if (this.failed && this.room.ready && !this.away) this.schedule(1)
    }
    window.addEventListener('online', this.online)
  }

  send(type, fields) {
    if (!this.closed && !this.away) {
      return this.room.send(type, { requestId: this.requestId, round: this.round, ...fields })
    }
  }

  enqueue(items) {
    // A native file picker can still be open when the network drops.
    if (this.transfer?.available) return this.transfer.enqueue(items)
    this.picked.push(...items)
  }

  receive(msg) {
    if (this.closed || msg.requestId !== this.requestId) return
    switch (msg.type) {
      case 'ready':
      case 'restart':
        if (msg.round > this.round) this.start(msg.round)
        break
      case 'away':
        if (!this.away) net.event('对方的房间服务连接中断')
        this.away = true
        if (!this.transfer) this.schedule()
        break
      case 'resumed':
      case 'back':
        this.away = msg.online === false
        net.event(this.away ? '已恢复房间，等待对方上线' : '双方已连接房间服务')
        // A lost offer, answer or candidate cannot be replayed reliably.
        // When WebRTC is still healthy, leave the transfer alone.
        if (!this.transfer || this.round !== msg.round) {
          this.round = msg.round
          this.interrupt('等待重新建立直连')
          this.schedule(1)
        }
        break
      case 'diagnostic':
        if (msg.round === this.round) net.remote(msg.code)
        break
      case 'signal':
        if (msg.round === this.round && !this.failed) {
          this.negotiate(direct => direct.receive(msg))
        }
        break
    }
  }

  negotiate(action) {
    const round = this.round
    const valid = () => !this.closed && !this.failed && this.round === round
    this.work = this.work.then(() => {
      if (valid()) return action(this.direct, valid)
    }).catch(() => {
      if (valid()) this.fail('无法完成 WebRTC 协商，请检查两端网络或版本', 'ice-failed')
    })
  }

  start(round) {
    if (this.round) this.failures++
    this.stopRound()
    this.away = this.failed = false
    this.round = round
    net.round(round)
    net.event('第 ' + round + ' 轮直连协商开始')
    this.waiting(round, '')
    this.work = Promise.resolve()
    this.negotiate(async (_, valid) => {
      const [config, resume] = await Promise.all([disk.config(), this.saved])
      if (!valid()) return
      const direct = this.direct = new Direct({
        host: this.host, stun: config.stun, ipv6: config.ipv6,
        signal: data => { if (valid()) this.send('signal', data) },
        report: snapshot => { if (valid()) net.report(snapshot) },
        failure: (message, code) => { if (valid()) this.fail(message, code) },
        connected: (channel, types) => {
          if (!valid()) return
          clearTimeout(this.deadline)
          this.deadline = null
          this.failures = 0
          this.saved = null
          net.event(round === 1 ? '加密直连已建立' : '直连已恢复，已保留传输队列')
          this.connected(types)
          this.transfer = new Transfer({
            host: this.host, channel, resume,
            left: () => { if (valid()) this.end('对方已退出，请重新加入房间') },
            update: state => { if (valid()) this.update(state) },
            failure: (message, code) => { if (valid()) this.fail(message, code) }
          })
          if (this.picked.length) this.transfer.enqueue(this.picked.splice(0))
        }
      })
      await direct.start()
    })
  }

  fail(message, code) {
    this.send('diagnostic', { code })
    net.event(Object.hasOwn(fatal, code) ? fatal[code] : message)
    if (Object.hasOwn(fatal, code)) return this.end(message)
    this.interrupt(message)
    this.schedule()
  }

  interrupt(message) {
    if (this.closed || this.failed) return
    this.failed = true
    this.reason = message
    this.stopRound()
    if (this.room.closed) return this.end('直连已断开，原房间已失效，请重新加入后续传')
    this.deadline ??= setTimeout(() => {
      net.event('5 分钟内未能恢复直连，已停止重试')
      this.end('未能恢复直连，请查看网络诊断。重新加入并选择原目录和原文件可续传')
    }, 300_000)
  }

  schedule(delay) {
    if (this.closed || this.transfer) return
    clearTimeout(this.retry)
    if (this.away || !this.room.ready) {
      const reason = this.away ? '等待对方重新上线' : '正在恢复房间连接'
      this.waiting(this.round, reason + '，请保持应用打开')
      return
    }
    if (!this.failed) return
    const seconds = delay ?? [2, 4, 8, 12, 20][Math.min(4, this.failures)]
    this.waiting(this.round, this.reason + '。' + seconds + ' 秒后重试')
    net.event(seconds + ' 秒后重新尝试直连')
    this.retry = setTimeout(() => {
      if (this.send('retry')) {
        // A service rate limit or a lost reply should not stall recovery.
        this.retry = setTimeout(() => this.schedule(), 5000)
      } else this.schedule()
    }, seconds * 1000 + (this.host ? 0 : 500))
  }

  stopRound() {
    clearTimeout(this.retry)
    if (this.transfer) {
      // Await any final write/receipt before reusing the original selection.
      this.saved = this.transfer.suspend().catch(() => {
        if (!this.closed) this.end('无法保留传输进度，请重新加入后续传')
      })
      this.transfer = null
    }
    this.direct?.close()
    this.direct = null
  }

  close() {
    this.closed = true
    this.room.pair = null
    clearTimeout(this.retry)
    clearTimeout(this.deadline)
    window.removeEventListener('online', this.online)
    this.transfer?.close()
    this.direct?.close()
  }
}
