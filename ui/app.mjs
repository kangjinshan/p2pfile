import { Direct } from './direct.mjs'
import { Transfer } from './transfer.mjs'

const $ = id => document.getElementById(id)
const config = await disk.config()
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
  $('join').disabled = Boolean(current) || $('code').value.replace(/\s/g, '').length !== 8
  $('create').disabled = Boolean(current)
  $('rename').disabled = Boolean(current)
  $('create').firstChild.textContent = current?.host ? '正在创建…' : '创建房间'
  $('join').firstChild.textContent = current && !current.host ? '加入中…' : '加入'
}

$('code').oninput = () => {
  const code = $('code').value.normalize('NFKC').replace(/\D/g, '').slice(0, 8)
  $('code').value = code.replace(/^(\d{4})(\d)/, '$1 $2')
  formState()
}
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
  clearTimeout(session.failureTimer)
  session.failureTimer = null
  session.transfer?.close()
  session.direct?.close()
  session.transfer = session.direct = session.requestId = session.folder = null
  session.awake = false
  session.peerLeft = session.active = false
  $('history').replaceChildren()
  $('chooseFiles').hidden = true
  $('path').textContent = ''
  void disk.clear().catch(error => toast(error.message))
}

function guestGone(session) {
  const interrupted = session.active
  release(session)
  waitForGuest()
  toast(interrupted ? '对方已离开，重新加入并选择原目录和原文件即可续传' : '对方已离开房间')
}

function leave(message) {
  if (!current) return
  const session = current
  current = null
  clearTimeout(session.timeout)
  session.ws.close()
  release(session)
  $('room').hidden = true
  $('home').hidden = false
  $('roomCode').textContent = ''
  formState()
  toast(message)
}

function send(session, type, fields = {}) {
  if (current !== session || session.ws.readyState !== WebSocket.OPEN) return
  const requestId = session.requestId || undefined
  session.ws.send(JSON.stringify({ type, requestId, ...fields }))
}

function connect(host, code) {
  if (current) return
  toast('')
  const ws = new WebSocket(config.signal)
  const session = current = { ws, host }
  formState()
  session.timeout = setTimeout(() => {
    if (session === current) leave('房间服务连接超时，请检查网络后重试')
  }, 12000)
  ws.onopen = () => send(session, host ? 'create' : 'join', { code, name: $('device').textContent })
  let processing = Promise.resolve()
  ws.onmessage = event => {
    processing = processing.then(async () => {
      if (session !== current) return
      clearTimeout(session.timeout)
      await receive(session, JSON.parse(event.data))
    }).catch(error => {
      if (session !== current) return
      console.error('连接协商失败', error.name)
      leave('设备直连协商失败，请检查网络后重新加入')
    })
  }
  ws.onclose = () => {
    if (session !== current) return
    if (session.transfer) toast('房间服务已断开，当前直连仍可继续使用')
    else leave('房间服务连接已断开，请重新连接')
  }
}

async function receive(session, msg) {
  const { host } = session
  if (msg.type === 'error') {
    if (msg.requestId && session.requestId !== msg.requestId) return
    if (!session.transfer) leave(msg.message)
    return
  }
  if (msg.type === 'created') {
    showRoom(session, msg.code)
    return waitForGuest()
  }
  if (msg.type === 'closed') {
    if (!session.transfer) leave('房主已关闭房间')
    return
  }
  if (msg.type === 'rejected') return leave('加入申请被拒绝或已过期')
  if (msg.type === 'request' || msg.type === 'waiting') {
    if (session.transfer) return send(session, 'reject', { requestId: msg.requestId })
    session.requestId = msg.requestId
    session.name = msg.name
    const match = msg.requestId.slice(0, 6).toUpperCase()
    toast('')
    if (host) {
      stage('收到申请', msg.name + ' 申请加入', '识别码 ' + match + ' · 请与对方核对，仅允许信任的设备加入。', 'monitor')
      $('approval').hidden = false
    } else {
      showRoom(session, msg.code)
      stage('等待确认', '等待 ' + msg.name + ' 允许加入', '识别码 ' + match + ' · 请将这个识别码告诉房主。', 'monitor')
    }
    return
  }
  if (msg.requestId !== session.requestId) return
  switch (msg.type) {
    case 'left': {
      // The guest may have lost only its WebSocket. An established data
      // channel is independent of signaling and can finish on its own.
      session.peerLeft = true
      if (!session.transfer || session.failureTimer || session.direct.channel.readyState !== 'open') {
        guestGone(session)
      }
      break
    }
    case 'approved':
      if (host) {
        stage('已允许加入', '选择保存位置', '确认后，' + session.name + ' 选择的文件会自动保存到这个文件夹。', 'folder')
        $('folderControls').hidden = false
        $('chooseFolder').disabled = false
        $('chooseFolder').querySelector('span').textContent = '选择文件夹'
        $('confirmFolder').disabled = true
      } else {
        stage('已加入房间', '等待房主确认保存位置', '确认后就可以选择文件，选择完成自动发送。', 'folder')
      }
      break
    case 'ready':
      stage('正在连接', '正在建立加密直连', '正在查找两台设备之间可用的网络路径。')
      await negotiate(session)
      break
    case 'signal':
      await session.direct?.receive(msg)
      break
  }
}

async function negotiate(session) {
  const valid = () => current === session && session.direct === direct
  const direct = session.direct = new Direct({
    host: session.host,
    stun: config.stun,
    signal: data => { if (valid() && !session.peerLeft) send(session, 'signal', data) },
    connected: (channel, types) => {
      if (!valid()) return
      $('status').title = 'WebRTC · ' + types.join(' ↔ ')
      showTransfer(session, channel)
    },
    failure: message => {
      // A guest closing normally can race the room's "left" notification.
      // Give that notification precedence to keep the host's room alive.
      if (!valid() || session.failureTimer) return
      if (session.host && session.peerLeft && session.ws.readyState === WebSocket.OPEN) return guestGone(session)
      const finish = () => { if (valid()) leave(message) }
      if (session.host && session.transfer) session.failureTimer = setTimeout(finish, 1200)
      else finish()
    }
  })
  await direct.start()
}

bind('leave', () => leave(current?.active ? '已中断，选择原目录和原文件即可续传' : ''))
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
    if (current === session && request === session.requestId) send(session, 'ready')
  } catch (error) {
    if (current === session && request === session.requestId) {
      $('chooseFolder').disabled = $('confirmFolder').disabled = false
      throw error
    }
  }
})
bind('openFolder', () => disk.reveal())
bind('chooseFiles', async () => {
  const transfer = current?.transfer
  if (!transfer?.available) return
  const items = await disk.pick()
  if (transfer === current?.transfer) await transfer.enqueue(items)
})
bind('pause', () => current?.transfer?.pause())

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

function showTransfer(session, channel) {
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
  session.failureTimer = null
  session.transfer = new Transfer({
    host, channel,
    failure: message => {
      if (current === session) leave(message)
    },
    update: ({ file, speed, paused, queue, available, history }) => {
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
      if (history.length > $('history').childElementCount) addHistory(history[0])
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
  })
}
