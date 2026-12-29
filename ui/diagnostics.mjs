const $ = id => document.getElementById(id)
const states = {
  new: '准备中', connecting: '连接中', checking: '探测中', connected: '已连接',
  completed: '已完成', disconnected: '暂时中断', failed: '失败', closed: '已关闭'
}
const peerMessages = {
  'no-candidates': '没有收集到双方的可用网络地址',
  'no-ipv4': '双方缺少可用的 IPv4 直连路径',
  'no-ipv6': '未找到双方可用的公网 IPv6 路径，请核对两端的 IPv6 候选数量',
  'no-response': '直连探测未收到响应，请检查两端防火墙和 UDP 限制',
  'ice-failed': 'ICE 协商失败，未能建立直连',
  handshake: '未能完成加密数据通道握手',
  channel: '文件传输通道已中断',
  timeout: '直连协商超时',
  stun: 'STUN 未能获取公网映射，请检查 UDP 网络',
  offline: '网络连接已断开',
  source: '源文件已变化或无法读取',
  disk: '接收端写入失败，请检查目录权限和剩余空间',
  integrity: '文件校验失败，请重新发送',
  protocol: '协议校验未通过，请检查两端版本'
}

const paths = new Set(['IPv4', 'IPv6', '本机', '局域网', '局域网 IPv4', '直连'])
const clock = new Intl.DateTimeFormat('zh-CN', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' })
const number = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : '—'

// Accept short app-authored labels only. Never render raw network events,
// user-provided paths, addresses, room codes or resume credentials.
function label(text) {
  return typeof text === 'string' && /^[\p{Script=Han} a-zA-Z0-9，。、（）…·-]{1,160}$/u.test(text) &&
    !/(?:\d *){8}|[\w-]{24}/.test(text)
}

function event(text) {
  if (!label(text)) return
  const list = $('netEvents')
  const item = document.createElement('li')
  const time = document.createElement('time')
  time.textContent = clock.format(new Date())
  item.append(time, text)
  list.prepend(item)
  if (list.childElementCount > 12) list.lastElementChild.remove()
}

function state(id, value) {
  const field = $(id)
  field.textContent = Object.hasOwn(states, value) ? states[value] : '未开始'
  field.classList.toggle('live', value === 'connected' || value === 'completed')
  field.classList.toggle('issue', value === 'failed' || value === 'disconnected')
}

function candidates(id, counts, ready) {
  const row = $(id)
  const fields = ['lan', 'v6', 'v4', 'mdns', 'srflx']
  fields.forEach((key, i) => { row.cells[i + 1].textContent = number(counts?.[key]) })
  const found = fields.some(key => counts?.[key] > 0)
  row.querySelector('small').textContent = !counts ? '' : found ? ready : '等待中'
}

function report(snapshot = {}) {
  state('netState', snapshot.state)
  state('netIce', snapshot.ice)
  $('netPath').textContent = paths.has(snapshot.path) ? snapshot.path : '—'
  candidates('netLocal', snapshot.local, '已收集')
  candidates('netRemote', snapshot.remote, '已收到')
  $('netRequests').textContent = number(snapshot.requests)
  $('netResponses').textContent = number(snapshot.responses)
  const details = []
  if (snapshot.probes) {
    const { lan, v6, v4, other } = snapshot.probes
    const counts = pair => pair.map(number).join(' / ')
    details.push('请求 / 响应　内网 IPv4 ' + counts(lan) + '　IPv6 ' + counts(v6) + '　其他 IPv4 ' + counts(v4) +
      (other[0] || other[1] ? '　 未识别 ' + counts(other) : ''))
    if (snapshot.systemIPv6 && !snapshot.local.v6 && snapshot.requests && !snapshot.path) {
      details.push('本机网卡有公网 IPv6，尚未取得可用于直连的 IPv6 候选地址。')
    }
  }
  $('netProbes').hidden = !details.length
  $('netProbes').textContent = details.join('\n')
  $('netRtt').textContent = Number.isFinite(snapshot.rtt) ? number(snapshot.rtt) + ' ms' : '—'
  const errors = snapshot.stunErrors?.filter(n => Number.isInteger(n) && n >= 300 && n <= 799)
  const usable = !!snapshot.local?.srflx || !!snapshot.path
  $('netStun').textContent = errors?.length
    ? (usable ? '部分失败 ' : '') + errors.join('、')
    : snapshot.local?.srflx ? '已映射' : '—'
  $('netStun').classList.toggle('issue', !!errors?.length && !usable)
}

function round(n) {
  $('netRound').hidden = !(Number.isSafeInteger(n) && n > 0)
  $('netRound').textContent = $('netRound').hidden ? '' : '第 ' + n + ' 轮'
  report()
}

export const diagnostics = {
  event, report, round,
  finish() {
    if ($('netRound').hidden || $('netRound').textContent.includes('结束')) return
    $('netRound').textContent += ' · 已结束'
    state('netState', 'closed')
    state('netIce', 'closed')
  },
  signal(text) {
    $('netSignal').textContent = label(text) ? text : '未连接'
  },
  remote(code) {
    if (Object.hasOwn(peerMessages, code)) event('对方报告 · ' + peerMessages[code])
  },
  reset() {
    $('netEvents').replaceChildren()
    $('netSignal').textContent = '未连接'
    round(0)
  }
}

$('diagnose').onclick = () => $('diagnostics').showModal()
$('netDismiss').onclick = () => $('diagnostics').close()
diagnostics.reset()
