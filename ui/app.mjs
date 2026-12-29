import { Room } from './room.mjs'
import { bindRoomCode } from './room-code.mjs'
import { Peer } from './peer.mjs'
import { diagnostics as net } from './diagnostics.mjs'

const $ = id => document.getElementById(id)
const config = await disk.config()
$('version').textContent = 'v' + config.version
const saved = localStorage.getItem('device') || config.platform + ' · ' + crypto.randomUUID().slice(0, 4).toUpperCase()
$('device').textContent = saved
localStorage.setItem('device', saved)
let current
let notification

function toast(message) {
  clearTimeout(notification)
  $('toast').textContent = message
  $('toast').hidden = !message
  notification = setTimeout(() => { $('toast').hidden = true }, 6500)
}

function bind(id, fn) {
  $(id).addEventListener('click', async () => {
    try { await fn() } catch (error) { toast(error.message) }
  })
}

bind('help', () => $('helpDialog').showModal())
bind('dismiss', () => $('helpDialog').close())
bind('rename', () => {
  $('alias').value = $('device').textContent
  $('nameDialog').showModal()
  $('alias').select()
})
bind('cancelName', () => $('nameDialog').close())
$('nameForm').onsubmit = event => {
  const name = $('alias').value.trim().replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
  if (!name) return event.preventDefault()
  localStorage.setItem('device', name)
  $('device').textContent = name
}

function formState() {
  $('code').disabled = Boolean(current)
  $('join').disabled = Boolean(current) || !/^\d{4} \d{4}$/.test($('code').value)
  $('create').disabled = Boolean(current)
  $('rename').disabled = Boolean(current)
  $('create').firstChild.textContent = current?.host ? '正在创建…' : '创建房间'
  $('join').firstChild.textContent = current && !current.host ? '加入中…' : '加入'
}

function joinError(message = '') {
  $('joinError').textContent = message
  $('code').setAttribute('aria-invalid', String(Boolean(message)))
}

bindRoomCode($('code'), () => {
  joinError()
  formState()
}, joinError)
$('joinForm').onsubmit = event => {
  event.preventDefault()
  if (!$('join').disabled) connect(false, $('code').value.replace(/\s/g, ''))
}
bind('create', () => connect(true))

function showRoom(session, code) {
  session.code = code
  $('roomCode').textContent = code.slice(0, 4) + ' ' + code.slice(4)
  $('role').textContent = session.host ? '接收文件' : '发送文件'
  $('room').hidden = false
  $('home').hidden = true
  $('leave').textContent = session.host ? '关闭房间' : '退出房间'
}

function stage(status, heading, hint, icon = 'link') {
  $('workspace').hidden = true
  $('steps').hidden = false
  $('approval').hidden = true
  $('folderControls').hidden = true
  $('openFolder').hidden = true
  $('status').title = ''
  $('status').className = ''
  $('status').textContent = status
  $('stage').textContent = heading
  $('hint').textContent = hint
  $('symbol').setAttribute('href', '#' + icon)
}

function waitForGuest() {
  stage('等待加入', '等待对方加入房间', '将上方的 8 位房间号发给对方，收到申请后在这里确认。')
}

function release(session) {
  session.peer?.close()
  session.room.pair = null
  net.finish()
  session.peer = session.requestId = session.folder = null
  session.active = session.awake = false
  $('history').replaceChildren()
  $('chooseFiles').hidden = true
  $('path').textContent = ''
  $('openFolder').title = ''
  void disk.clear().catch(error => toast(error.message))
}

function leave(message, voluntary = false) {
  if (!current) return
  const session = current
  current = null
  const notified = session.room.close()
  if (voluntary && !notified) session.peer?.transfer?.write('leave')
  net.signal('已断开')
  release(session)
  $('room').hidden = true
  $('home').hidden = false
  $('roomCode').textContent = ''
  formState()
  toast(message)
}

function send(session, type, fields) {
  session.room.send(type, { requestId: session.requestId, ...fields })
}

function roomExpired(session, message) {
  net.event('无法连接或恢复房间服务')
  if (!session.peer?.transfer) return leave(message)
  // A healthy, verified data channel can outlive the room service.
  session.room.close()
  net.signal('已失效')
  toast('房间已失效，当前直连仍可用。再次中断后需要重新加入')
}

window.addEventListener('pagehide', () => leave('', true))

function connect(host, code) {
  if (current) return
  joinError()
  toast('')
  net.reset()
  net.signal('连接中')
  const session = current = { host }
  formState()
  session.room = new Room({
    url: config.signal,
    hello: { type: host ? 'create' : 'join', code, name: $('device').textContent, v: 2 },
    status: (ready, delay) => {
      net.signal(ready ? '已连接' : '等待重连')
      if (ready) return
      net.event('房间服务已断开，' + delay + ' 秒后重试')
      if (!session.peer?.transfer) session.peer?.schedule()
    },
    expired: message => roomExpired(session, message),
    receive: msg => receive(session, msg)
  })
}

function receive(session, msg) {
  const { host } = session
  if (msg.type === 'error') {
    if (msg.requestId && session.requestId !== msg.requestId) return
    if (!host && !session.code) {
      // The service answered. This is a join refusal, not a network failure.
      net.event('房间服务已响应，加入申请未通过')
      leave('')
      joinError(msg.message === '房间不存在或已有人加入'
        ? '无法加入。请核对两组数字、双方版本，并请房主查看是否已有申请。'
        : msg.message)
      $('code').focus()
      $('code').select()
      return
    }
    if (!session.peer) return leave(msg.message)
    return toast(msg.message)
  }
  if (msg.type === 'created') {
    net.event('房间已创建，等待加入申请')
    showRoom(session, msg.code)
    return waitForGuest()
  }
  if (session.peer?.away && session.peer.transfer && (msg.type === 'closed' ||
      (msg.type === 'left' && msg.requestId === session.requestId))) {
    return roomExpired(session, '对方房间连接已过期')
  }
  if (msg.type === 'closed') return leave('房主已关闭房间或恢复已过期')
  if (msg.type === 'rejected') return leave('加入申请被拒绝或已过期')
  if (msg.type === 'request' || msg.type === 'waiting') {
    if (session.peer) return send(session, 'reject', { requestId: msg.requestId })
    session.requestId = msg.requestId
    session.name = msg.name
    const match = msg.requestId.slice(0, 6).toUpperCase()
    toast('')
    if (host) {
      net.event('已收到加入申请，等待确认')
      stage('收到申请', msg.name + ' 申请加入', '识别码 ' + match + ' · 请与对方核对，仅允许信任的设备加入。', 'monitor')
      $('approval').hidden = false
    } else {
      net.event('已找到房间，等待房主确认')
      showRoom(session, msg.code)
      stage('等待确认', '等待 ' + msg.name + ' 允许加入', '识别码 ' + match + ' · 请将这个识别码告诉房主。', 'monitor')
    }
    return
  }
  if (msg.requestId !== session.requestId) return
  switch (msg.type) {
    case 'left': {
      const interrupted = session.active
      net.event('对方已离开或恢复已过期')
      release(session)
      waitForGuest()
      toast(interrupted ? '对方已离开，重新加入并选择原目录和原文件即可续传' : '对方已离开房间')
      return
    }
    case 'approved':
      if (host) {
        stage('已允许加入', '选择保存位置', '确认后，' + session.name + ' 选择的文件会自动保存到这个文件夹。', 'folder')
        $('folderControls').hidden = false
        $('chooseFolder').disabled = false
        $('chooseFolder').querySelector('span').textContent = '选择文件夹'
        $('confirmFolder').disabled = true
      } else {
        // The server may confirm the directory just as this socket drops.
        // It accepts resume only after it processed the host's confirmation.
        session.room.pair = session.requestId
        stage('已加入房间', '等待房主确认保存位置', '确认后就可以选择文件，选择完成自动发送。', 'folder')
      }
      return
    case 'resumed':
    case 'ready':
      if (session.peer) break
      if (!session.room.pair || session.room.pair !== msg.requestId) return
      net.reset()
      net.signal('已连接')
      session.peer = new Peer({
        host, requestId: session.requestId, room: session.room,
        waiting: (round, hint) => {
          const restoring = hint || round > 1
          const title = session.active ? '直连恢复后将自动续传' : '正在建立加密直连'
          stage(restoring ? '正在重连' : '正在连接', title,
            hint || '第 ' + round + ' 轮连接，优先尝试局域网和公网 IPv6。', restoring ? 'resume' : 'link')
          $('chooseFiles').hidden = true
        },
        connected: types => {
          $('status').title = 'WebRTC · ' + types.join(' ↔ ')
          showTransfer(session)
        },
        update: state => updateTransfer(session, state),
        end: message => leave(message)
      })
      break
  }
  session.peer?.receive(msg)
}

bind('leave', () => leave(current?.active ? '已中断，选择原目录和原文件即可续传' : '', true))
bind('copyCode', async () => {
  await disk.copy(current.code)
  toast('已复制房间号')
})
bind('reject', () => {
  send(current, 'reject')
  current.requestId = null
  waitForGuest()
})
bind('approve', () => {
  $('approval').hidden = true
  send(current, 'approve')
})
bind('chooseFolder', async () => {
  const session = current
  const request = session.requestId
  $('chooseFolder').disabled = $('confirmFolder').disabled = true
  try {
    const folder = await disk.folder()
    if (!folder || current !== session || session.requestId !== request) return
    session.folder = folder
    $('path').textContent = folder
    $('chooseFolder').querySelector('span').textContent = '更换文件夹'
  } finally {
    if (current === session && request === session.requestId) {
      $('chooseFolder').disabled = false
      $('confirmFolder').disabled = !session.folder
    }
  }
})
bind('confirmFolder', async () => {
  const session = current
  const request = session.requestId
  if (!session.folder) return
  $('chooseFolder').disabled = $('confirmFolder').disabled = true
  try {
    await disk.confirm()
    if (current === session && request === session.requestId) {
      session.room.pair = request
      send(session, 'ready')
    }
  } catch (error) {
    if (current === session && request === session.requestId) {
      $('chooseFolder').disabled = $('confirmFolder').disabled = false
      throw error
    }
  }
})
bind('openFolder', () => disk.reveal())
bind('chooseFiles', async () => {
  const peer = current?.peer
  const transfer = peer?.transfer
  if (!transfer?.available) return
  const items = await disk.pick()
  if (peer === current?.peer) await peer.enqueue(items)
})
bind('pause', () => current?.peer?.transfer?.pause())

function format(bytes) {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  const i = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(bytes) / 10)))
  const n = bytes / 1024 ** i
  return (i === 0 ? Math.round(n) : n.toFixed(n >= 100 ? 1 : 2)) + ' ' + units[i]
}

function estimate(seconds) {
  if (!Number.isFinite(seconds) || seconds < 1) return ''
  const s = Math.ceil(seconds)
  if (s < 60) return '约剩 ' + s + ' 秒'
  return s < 3600 ? '约剩 ' + Math.ceil(s / 60) + ' 分钟' : '约剩 ' + (s / 3600).toFixed(1) + ' 小时'
}

function addHistory(entry) {
  const row = document.createElement('div')
  row.className = entry.error ? 'item error' : 'item'
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const use = document.createElementNS(icon.namespaceURI, 'use')
  use.setAttribute('href', entry.error ? '#close' : '#check')
  icon.append(use)
  const name = document.createElement('span')
  name.textContent = name.title = entry.name
  const text = document.createElement('span')
  const average = entry.average ? ' · 平均 ' + format(entry.average) + '/s' : ''
  text.textContent = entry.error || (entry.resumed ? '续传完成 · ' : '已校验 · ') + format(entry.size) + average
  row.append(icon, name, text)
  $('history').prepend(row)
}

function showTransfer(session) {
  const { host } = session
  $('steps').hidden = true
  $('workspace').hidden = false
  $('openFolder').hidden = !host
  $('openFolder').title = session.folder || ''
  $('status').className = 'live'
  $('status').textContent = '已直连 · ' + session.name
  $('emptyIcon').setAttribute('href', host ? '#download' : '#upload')
  $('emptyHeading').textContent = host ? '等待对方发送文件' : '可以发送文件了'
  $('emptyText').textContent = host ? '收到的文件将自动保存到已选文件夹。' : '可一次选择多个文件，选好后自动开始传输。'
}

function updateTransfer(session, { file, speed, paused, queue, available, history }) {
  const { host } = session
  session.active = Boolean(file)
  if (session.active !== session.awake) {
    session.awake = session.active
    void disk.awake(session.active)
  }
  $('chooseFiles').hidden = host || !available
  $('chooseFiles').querySelector('span').textContent = file ? '添加文件' : history.length ? '继续发送' : '选择文件'
  $('empty').hidden = Boolean(file || history.length)
  $('active').hidden = !file
  const count = []
  if (history.length) count.push('传输记录 ' + history.length)
  if (queue.length) count.push('排队中 ' + queue.length)
  $('count').textContent = count.join('  ·  ')
  for (let i = history.length - $('history').childElementCount - 1; i >= 0; i--) addHistory(history[i])
  if (!file) return
  $('fileName').textContent = $('fileName').title = file.name
  const moving = file.phase === 'moving'
  const phase = { prepare: '正在准备', checking: '检查续传位置', verify: '正在校验 SHA-256' }
  const state = paused ? '已暂停' : host ? '正在接收' : '正在发送'
  $('phase').textContent = moving ? state + (file.resumed ? ' · 已从 ' + format(file.resumed) + ' 续传' : '') : phase[file.phase]
  $('pause').hidden = host || !moving
  $('pause').textContent = paused ? '继续' : '暂停'
  $('progress').max = file.size || 1
  $('progress').value = file.done
  const ratio = file.size ? file.done / file.size : Number(file.phase === 'verify')
  $('percent').textContent = ratio > 0 && ratio < 0.01 ? '<1%' : Math.floor(100 * ratio) + '%'
  $('bytes').textContent = format(file.done) + ' / ' + format(file.size)
  $('speed').textContent = moving ? format(speed) + '/s' : ''
  $('eta').textContent = speed ? estimate((file.size - file.done) / speed) : ''
}
