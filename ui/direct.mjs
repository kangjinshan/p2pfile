// Only host / peer-reflexive / server-reflexive ICE paths are permitted.
// STUN discovers addresses. There is no TURN URL, TCP file server or upload fallback.
const allowed = new Set(['host', 'prflx', 'srflx'])
const noRoute = '无法建立直连。请检查防火墙或更换网络后重试，文件不会通过服务器转发。'
const relay = /\btyp\s+relay\b/i

export class Direct {
  constructor({ host, stun, signal, connected, failure }) {
    this.host = host
    this.signal = signal
    this.connected = connected
    this.failure = failure
    this.pending = []
    this.pc = new RTCPeerConnection({ iceServers: stun })
    this.timeout = setTimeout(() => this.fail(noRoute), 25000)
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate && allowed.has(candidate.type)) this.signal({ candidate: candidate.toJSON() })
    }
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === 'failed') this.fail(this.open ? '直连已断开，未完成的文件可续传' : noRoute)
    }
    this.pc.ondatachannel = ({ channel }) => {
      if (host || this.channel || channel.label !== 'p2pfile-v1') return this.fail('对方协议不匹配')
      this.bind(channel)
    }
  }

  async start() {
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
    await this.pc.addIceCandidate(candidate)
    const ice = new RTCIceCandidate(candidate)
    if (ice.type !== 'host' || ice.protocol !== 'udp' || !ice.address?.endsWith('.local')) return
    // Keep normal LAN and Internet negotiation independent of mDNS lookup.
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
      if (relay.test(candidate.candidate)) throw new Error(noRoute)
      if (!this.pc.remoteDescription) this.pending.push(candidate)
      else await this.addCandidate(candidate)
      return
    }
    if (!description || relay.test(description.sdp) || this.pc.remoteDescription ||
        description.type !== (this.host ? 'answer' : 'offer')) throw new Error(noRoute)
    await this.pc.setRemoteDescription(description)
    for (const value of this.pending.splice(0)) await this.addCandidate(value)
    if (!this.host) await this.describe(await this.pc.createAnswer())
  }

  bind(channel) {
    this.channel = channel
    channel.binaryType = 'arraybuffer'
    channel.onclose = channel.onerror = () => this.fail('设备连接已断开，重新连接后可续传')
    channel.onopen = async () => {
      try {
        for (let i = 0; i < 20 && !this.closed; i++) {
          const stats = await this.pc.getStats()
          const transport = Array.from(stats.values()).find(item => item.type === 'transport' && item.selectedCandidatePairId)
          const pair = stats.get(transport?.selectedCandidatePairId)
          const local = stats.get(pair?.localCandidateId)
          const remote = stats.get(pair?.remoteCandidateId)
          if (local && remote) {
            if (!allowed.has(local.candidateType) || !allowed.has(remote.candidateType)) break
            if (this.closed) return
            this.open = true
            clearTimeout(this.timeout)
            this.connected(channel, [local.candidateType, remote.candidateType])
            // The receiver only invites file selection once it has verified its path.
            if (this.host) channel.send('ready')
            else if (this.invited) channel.onmessage({ data: 'ready' })
            return
          }
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        this.fail(noRoute)
      } catch {
        this.fail(noRoute)
      }
    }
    channel.onmessage = ({ data }) => {
      if (this.host || data !== 'ready' || this.invited) return this.fail('对方协议不匹配')
      this.invited = true
    }
  }

  fail(message) {
    if (!this.closed) this.failure(message)
  }

  close() {
    this.closed = true
    clearTimeout(this.timeout)
    this.channel?.close()
    this.pc.close()
  }
}
