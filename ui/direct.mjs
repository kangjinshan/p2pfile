// One ICE round. Neither gathering nor path changes may use a relay.
const allowed = new Set(['host', 'prflx', 'srflx'])
const relay = /\btyp\s+relay\b/i
const protocol = '对方的直连协议不匹配，请确认两端版本'
const disconnected = '设备直连已中断，未完成的文件可续传'
// Chromium wraps IPv6 in brackets on RTCIceCandidate, but not in getStats().
const publicV6 = address => /^\[?[23][a-f0-9]{3}:/i.test(address)
const ipv4 = address => /^\d+\.\d+\.\d+\.\d+$/.test(address)
const lanV4 = address => ipv4(address) && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(address)
const counts = () => ({ v6: 0, v4: 0, lan: 0, mdns: 0, srflx: 0 })

function count(total, { type, address }) {
  if (publicV6(address)) total.v6++
  else if (ipv4(address)) total.v4++
  else if (address?.endsWith('.local')) total.mdns++
  if (type === 'host' && lanV4(address)) total.lan++
  if (type === 'srflx') total.srflx++
}

function pathName(local, remote) {
  const addresses = [remote.address, local.address]
  if (addresses.some(address => ['::1', '[::1]', '127.0.0.1'].includes(address))) return '本机'
  if (lanV4(remote.address) && remote.candidateType !== 'srflx') return '局域网 IPv4'
  if (addresses.some(publicV6)) return 'IPv6'
  if (addresses.some(ipv4)) return 'IPv4'
  if (local.candidateType === 'host' && remote.candidateType === 'host') return '局域网'
  return '直连'
}

export class Direct {
  constructor({ host, stun, signal, connected, failure, ipv6, report }) {
    this.host = host
    this.ipv6 = ipv6
    this.signal = signal
    this.connected = connected
    this.failure = failure
    this.report = report
    this.pending = []
    this.fallback = ipv6 ? [] : null
    this.local = counts()
    this.remote = counts()
    this.stunErrors = new Set()
    this.requests = this.responses = 0
    this.checks = new Map()
    this.path = ''
    this.rtt = null
    const iceServers = stun.filter(({ urls }) => [urls].flat().every(url => /^stun:/i.test(url)))
    this.pc = new RTCPeerConnection({ iceServers })
    this.deadline(12000, 'timeout')
    this.poll = setInterval(() => this.sample(), 2000)
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate && allowed.has(candidate.type) && !this.closed) this.gather(candidate)
    }
    this.pc.onicecandidateerror = ({ errorCode }) => {
      if (Number.isInteger(errorCode) && errorCode >= 300 && errorCode <= 799) this.stunErrors.add(errorCode)
      this.snapshot()
    }
    this.pc.onconnectionstatechange = this.pc.oniceconnectionstatechange = () => this.stateChanged()
    this.pc.ondatachannel = ({ channel }) => {
      if (host || this.channel || channel.label !== 'p2pfile-v1') return this.fail(protocol, 'protocol')
      this.bind(channel)
    }
  }

  snapshot() {
    if (this.closed) return
    this.report?.({
      state: this.pc.connectionState, ice: this.pc.iceConnectionState,
      local: { ...this.local }, remote: { ...this.remote }, stunErrors: [...this.stunErrors],
      requests: this.requests, responses: this.responses, probes: this.probes,
      systemIPv6: this.ipv6, path: this.path, rtt: this.rtt
    })
  }

  // Try LAN and global IPv6 immediately. Do not block the original
  // candidates on mDNS, which may only work on the originating machine.
  gather(ice) {
    const candidate = ice.toJSON()
    if (relay.test(candidate.candidate)) return
    count(this.local, ice)
    this.snapshot()
    if (this.fallback && !this.releaseTimer) {
      this.releaseTimer = setTimeout(() => {
        const fallback = this.fallback
        this.fallback = null
        for (const value of fallback) this.signal({ candidate: value })
      }, 350)
    }
    const preferred = publicV6(ice.address) || (ice.type === 'host' && lanV4(ice.address))
    if (this.fallback && !preferred) this.fallback.push(candidate)
    else this.signal({ candidate })
    if (ice.type !== 'host' || ice.protocol !== 'udp' || !ice.address?.endsWith('.local') ||
        !ice.port) return
    const fields = candidate.candidate.split(/ +/)
    if (fields[4] !== ice.address || Number(fields[5]) !== ice.port) return
    disk.hostAddress(ice.address).then(address => {
      if (this.closed || !(lanV4(address) || publicV6(address))) return
      // Only replace this host socket's name. Other interfaces may have
      // different ports, even on the same machine.
      fields[4] = address
      count(this.local, { type: 'host', address })
      this.snapshot()
      this.signal({ candidate: { ...candidate, candidate: fields.join(' ') } })
    }).catch(() => {})
  }

  async start() {
    this.snapshot()
    if (!this.host) return
    this.bind(this.pc.createDataChannel('p2pfile-v1', { ordered: true }))
    await this.describe(await this.pc.createOffer())
  }

  async describe(description) {
    if (this.closed) return
    await this.pc.setLocalDescription(description)
    if (!this.closed) this.signal({ description: { type: description.type, sdp: description.sdp } })
  }

  async addCandidate(candidate) {
    // A late candidate may no longer be valid after an interface change.
    // Let the other paths and the ICE deadline decide this round.
    let ice
    try {
      ice = new RTCIceCandidate(candidate)
      await this.pc.addIceCandidate(candidate)
    } catch {
      this.rejectedCandidate = true
      return
    }
    if (this.closed || !candidate.candidate) return
    count(this.remote, ice)
    this.snapshot()
    if (ice.type !== 'host' || ice.protocol !== 'udp' || !ice.address?.endsWith('.local')) return
    // Keep same-computer loopback independent of Internet negotiation.
    disk.localRoute(ice.address).then(address => {
      if (!address || this.closed || this.open) return
      return this.pc.addIceCandidate({
        ...candidate, candidate: candidate.candidate.replace(ice.address, address)
      })
    }).catch(() => {})
  }

  async receive({ description, candidate }) {
    if (this.closed) return
    if (candidate) {
      if (relay.test(candidate.candidate)) throw new Error(protocol)
      if (!this.pc.remoteDescription) this.pending.push(candidate)
      else await this.addCandidate(candidate)
      return
    }
    if (!description || relay.test(description.sdp) || this.pc.remoteDescription ||
        description.type !== (this.host ? 'answer' : 'offer')) throw new Error(protocol)
    await this.pc.setRemoteDescription(description)
    if (this.closed) return
    if (!this.handshaking) this.deadline(16000, 'timeout')
    for (const value of this.pending.splice(0)) await this.addCandidate(value)
    if (!this.closed && !this.host) await this.describe(await this.pc.createAnswer())
  }

  deadline(ms, code) {
    clearTimeout(this.timeout)
    this.timeout = setTimeout(() => this.diagnose(code), ms)
  }

  handshake() {
    if (this.handshaking || this.closed) return
    this.handshaking = true
    this.deadline(12000, 'handshake')
  }

  stateChanged() {
    if (this.closed) return
    this.snapshot()
    const states = [this.pc.connectionState, this.pc.iceConnectionState]
    if (states.includes('failed')) return this.diagnose('ice-failed')
    if (states.includes('disconnected')) {
      this.grace ??= setTimeout(() => this.diagnose('ice-failed'), 6000)
      return
    }
    clearTimeout(this.grace)
    this.grace = null
    if (states.includes('connected') || states.includes('completed')) this.handshake()
  }

  async sample() {
    let stats
    try { stats = await this.pc.getStats() } catch { return }
    if (this.closed) return
    let pair
    for (const [key, item] of stats) {
      if (item.type === 'candidate-pair') {
        // Failed pairs can disappear between samples. Keep their final
        // counters for this round without retaining the addresses.
        const { address, candidateType } = stats.get(item.remoteCandidateId) || {}
        const family = lanV4(address) && candidateType !== 'srflx' ? 'lan' : ipv4(address) ? 'v4' :
          address?.includes(':') ? 'v6' : this.checks.get(key)?.family
        this.checks.set(key, { family, sent: item.requestsSent || 0, received: item.responsesReceived || 0 })
      }
      if (item.type === 'transport' && item.selectedCandidatePairId) pair = stats.get(item.selectedCandidatePairId)
    }
    this.requests = this.responses = 0
    this.probes = { v6: [0, 0], v4: [0, 0], lan: [0, 0], other: [0, 0] }
    for (const { family, sent, received } of this.checks.values()) {
      this.requests += sent
      this.responses += received
      const totals = this.probes[family || 'other']
      totals[0] += sent
      totals[1] += received
    }
    const local = stats.get(pair?.localCandidateId)
    const remote = stats.get(pair?.remoteCandidateId)
    if (local && remote) {
      if (!allowed.has(local.candidateType) || !allowed.has(remote.candidateType)) {
        return this.fail('已阻止未经许可的网络路径，文件仅允许直连传输', 'protocol')
      }
      this.path = pathName(local, remote)
      this.rtt = Number.isFinite(pair.currentRoundTripTime) ? Math.round(pair.currentRoundTripTime * 1000) : null
    }
    this.snapshot()
    if (!this.channelOpen || !local || !remote || this.open || this.closed || (!this.host && !this.invited)) return
    this.open = true
    clearTimeout(this.timeout)
    try {
      await this.connected(this.channel, [local.candidateType, remote.candidateType])
    } catch {
      return this.fail('本机无法初始化文件传输，请重新加入房间', 'protocol')
    }
    if (this.closed) return
    // Only invite file selection once both the path and receiver are ready.
    if (this.host) {
      try { this.channel.send('ready') } catch { this.fail(disconnected, 'channel') }
    } else this.channel.onmessage({ data: 'ready' })
  }

  bind(channel) {
    this.channel = channel
    channel.binaryType = 'arraybuffer'
    channel.onclose = channel.onerror = () => {
      if (this.open) this.fail(disconnected, 'channel')
      else this.fail('数据通道在握手期间关闭，请检查对方网络和版本', 'handshake')
    }
    channel.onopen = () => {
      this.channelOpen = true
      this.handshake()
      return this.sample()
    }
    channel.onmessage = ({ data }) => {
      if (this.host || data !== 'ready' || this.invited) return this.fail(protocol, 'protocol')
      this.invited = true
      return this.sample()
    }
  }

  diagnose(code) {
    if (this.open) return this.fail(disconnected, 'channel')
    if (this.handshaking) {
      if (!this.channelOpen) return this.fail('已找到直连路径，但加密数据通道未能建立', 'handshake')
      if (!this.path) return this.fail('数据通道已打开，但无法确认直连路径', 'handshake')
      return this.fail('未收到接收端的传输就绪通知', 'handshake')
    }
    if (!this.pc.remoteDescription) return this.fail('未收到对方的连接协商信息，请检查房间服务连接', 'timeout')
    const { local, remote } = this
    if (!local.v4 && !local.v6 && !local.mdns) return this.fail('本机未发现可用网络地址，请检查网络连接', 'no-candidates')
    if (!remote.v4 && !remote.v6 && !remote.mdns) {
      return this.fail(this.rejectedCandidate ? '对方的候选地址不可用，请检查两端网络或版本' :
        '未收到对方的网络地址，请检查对方的网络连接', 'no-candidates')
    }
    if (this.requests && this.probes?.lan[0] === this.requests && !this.responses) {
      return this.fail('内网 IPv4 探测无响应。若在同一局域网，请检查 Mac 本地网络权限、Windows 防火墙和路由器设备隔离', 'no-response')
    }
    if (this.ipv6 && !local.v6 && remote.v6 && !this.responses) {
      return this.fail('系统有公网 IPv6，但本机未能提供 IPv6 候选，请检查应用的本地网络权限或切换网络', 'no-ipv6')
    }
    if (!local.srflx && this.stunErrors.size && !(local.v6 && remote.v6)) {
      return this.fail('本机 STUN 未获取到公网映射，请检查 UDP 网络和防火墙', 'stun')
    }
    if (!local.v6 && remote.v6 && !remote.v4) return this.fail('未发现双方可用的公网 IPv6，请检查本机 IPv6 网络', 'no-ipv6')
    if (local.v6 && !remote.v6 && !local.v4) return this.fail('对方未提供公网 IPv6，本机缺少可用 IPv4 路径', 'no-ipv4')
    if (this.requests && !this.responses) return this.fail('直连探测未收到响应，请检查两端防火墙、UDP 限制或更换网络', 'no-response')
    if ((!local.v4 || !remote.v4) && !(local.v6 && remote.v6)) {
      return this.fail('未找到双方可用的公网 IPv4 映射，请检查 UDP 网络或连接同一局域网', 'no-ipv4')
    }
    this.fail(code === 'timeout' ? '直连探测超时，请检查两端网络' : 'ICE 未能建立直连，请检查两端网络或更换网络', code)
  }

  fail(message, code) {
    if (this.closed) return
    this.close()
    this.failure(message, code)
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timeout)
    clearTimeout(this.releaseTimer)
    clearTimeout(this.grace)
    clearInterval(this.poll)
    this.channel?.close()
    this.pc.close()
  }
}
