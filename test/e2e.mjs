import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright-core'
import { createSignalServer } from '../server/signal.js'
import { validMessage } from '../server/protocol.js'

const root = resolve(import.meta.dirname, '..')
const temp = await fs.mkdtemp(join(tmpdir(), 'p2pfile-e2e-'))
const output = join(temp, 'received')
const note = join(temp, '会议纪要.txt')
const empty = join(temp, '空文件.dat')
const large = join(temp, 'sample.bin')
const size = 128 * 1024 * 1024 + 271
const live = process.env.P2PFILE_LIVE === '1'
const lanOnly = process.env.P2PFILE_LAN_ONLY === '1'
const dropIce = process.env.P2PFILE_DROP_ICE === '1'
const dropReady = process.env.P2PFILE_DROP_READY === '1'
const hostExe = process.env.P2PFILE_EXE
const guestExe = process.env.P2PFILE_GUEST_EXE || hostExe
if ((hostExe || guestExe) && !live) throw new Error('打包版本只连接线上服务，请指定 P2PFILE_LIVE=1')
const server = live ? null : createSignalServer()
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.P2PFILE_SIGNAL
const apps = []
const pages = []
const errors = []
let signalBytes = 0

async function sha256(filename) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename)) hash.update(chunk)
  return hash.digest('hex')
}

async function launch(role) {
  const executablePath = role === 'host' ? hostExe : guestExe
  const app = await electron.launch({
    executablePath, cwd: root, args: ['--user-data-dir=' + join(temp, role), ...(executablePath ? [] : ['.'])], env
  })
  apps.push(app)
  const page = await app.firstWindow()
  console.log(role, await app.evaluate(({ app }) => ({ arch: process.arch, packaged: app.isPackaged })))
  // Real IPC, WebRTC and storage, with separate user-data directories.
  await app.evaluate(({ dialog }, { output, note, empty, large }) => {
    let selections = 0
    dialog.showOpenDialog = async (_window, { properties }) => {
      if (++selections > 2) throw new Error('自动恢复时不应再次选择文件或目录')
      if (properties.includes('openDirectory')) return { canceled: false, filePaths: [output] }
      const filePaths = selections === 1 ? [note, empty, large] : [large]
      return { canceled: false, filePaths }
    }
  }, { output, note, empty, large })
  pages.push(page)
  page.setDefaultTimeout(35_000)
  page.on('pageerror', error => errors.push(role + ': ' + error.message))
  await page.locator('#device').waitFor()
  if (lanOnly) await page.evaluate(() => {
    // Simulate two IPv4-only machines with no multicast between them and
    // no NAT hairpin. The original host sockets and UDP ports stay intact.
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (data) {
      const msg = JSON.parse(data)
      if (!msg.candidate) return send.call(this, data)
      const ice = new RTCIceCandidate(msg.candidate)
      if (ice.type !== 'host' || ice.protocol !== 'udp') return
      if (ice.address.endsWith('.local')) {
        msg.candidate.candidate = msg.candidate.candidate.replace(ice.address, crypto.randomUUID() + '.local')
      } else if (!/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ice.address)) return
      send.call(this, JSON.stringify(msg))
    }
  })
  if (dropIce) await page.evaluate(() => {
    // Suppress trickled candidates until the first ICE timeout. The real
    // connection, timers, diagnosis, retry and subsequent rounds run normally.
    let blocked = true
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (data) {
      const msg = JSON.parse(data)
      if (msg.round > 1) blocked = false
      if (!blocked || !msg.candidate) send.call(this, data)
    }
  })
  page.on('websocket', socket => {
    if (live && socket.url() !== 'wss://jinshanweb.com/p2pfile/v2/ws') errors.push('信令地址异常')
    socket.on('framesent', ({ payload }) => {
      signalBytes += Buffer.byteLength(payload)
      if (typeof payload !== 'string' || !validMessage(JSON.parse(payload)) ||
          /\b[a-f0-9]{64}\b/i.test(payload) || [note, empty, large].some(file => payload.includes(basename(file)))) {
        errors.push('信令包含无效消息、文件数据、摘要或文件名')
      }
    })
  })
  if (role === 'guest') await page.evaluate(loseReady => {
    // Observe the real transports so the test can interrupt them without
    // faking ICE events, transfer state, filesystem operations, or server replies.
    const link = window.testLink = { resumes: 0, starts: [] }
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args)
        link.socket = this
        this.addEventListener('message', event => {
          const { type } = JSON.parse(event.data)
          if (type === 'resumed') link.resumes++
          if (loseReady && type === 'ready') {
            loseReady = false
            event.stopImmediatePropagation()
            this.close()
          }
        })
      }
    }
    const send = RTCDataChannel.prototype.send
    RTCDataChannel.prototype.send = function (data) {
      send.call(this, data)
      if (typeof data !== 'string' || !data.startsWith('{')) return
      const message = JSON.parse(data)
      if (message.type === 'start') {
        link.channel = this
        link.starts.push(message.offset)
        if (link.interrupt) this.addEventListener('message', event => {
          if (!link.interrupt || typeof event.data !== 'string' || !event.data.startsWith('{')) return
          const ack = JSON.parse(event.data)
          if (ack.type !== 'ack' || ack.offset <= message.offset) return
          link.interrupt = false
          link.cut = { bytes: ack.offset, resumes: link.resumes, starts: link.starts.length, manual: message.offset }
          link.socket.close()
          this.close()
        })
      }
    }
  }, dropReady)
  return page
}

async function progress(page, after, action) {
  const result = await page.waitForFunction(({ size, after, action }) => {
    const progress = document.querySelector('#progress')
    const speed = document.querySelector('#speed')?.textContent.trim()
    if (progress?.max === size && progress.value > after && progress.value < size && /[1-9]/.test(speed)) {
      const result = { bytes: progress.value, speed }
      if (action) document.getElementById(action).click()
      return result
    }
  }, { size, after, action })
  return result.jsonValue()
}

async function checkPause(guest) {
  await guest.locator('#pause').filter({ hasText: '继续' }).waitFor()
  const read = () => guest.locator('#progress').evaluate(p => p.value)
  // Let already buffered SCTP packets and disk acknowledgements drain.
  let previous = await read()
  for (let i = 0; i < 12; i++) {
    await delay(600)
    const current = await read()
    assert.ok(current > 0 && current < size, '暂停时进度应保留在文件中间')
    if (current === previous) {
      await guest.waitForFunction(() => window.testLink.resumes > window.testLink.atCut)
      assert.ok(await guest.evaluate(() => window.testLink.channel === window.testLink.original &&
        window.testLink.channel.readyState === 'open'), '单独丢失信令不应重启数据通道')
      await guest.locator('#pause').click()
      return progress(guest, current, 'leave')
    }
    previous = current
  }
  assert.fail('暂停后进度仍在增加')
}

async function interruptTransfer(guest, offset) {
  // Trigger on a real write ACK. UI refreshes can skip the last few MiB.
  const cut = await guest.waitForFunction(() => window.testLink.cut).then(handle => handle.jsonValue())
  assert.equal(cut.manual, offset, '手动重新加入应从原断点开始')
  const auto = await guest.waitForFunction(({ starts, resumes }) => {
    const link = window.testLink
    if (link.resumes > resumes && link.starts.length > starts) return { offset: link.starts[starts] }
  }, cut, { timeout: 120_000 }).then(handle => handle.jsonValue())
  assert.ok(auto.offset >= cut.bytes && auto.offset < size, '自动重连应从已确认的非零位置继续')
  console.log('中断信令和数据通道后自动续传', { acknowledged: cut.bytes, recovered: auto.offset })
}

async function run() {
  if (server) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    env.P2PFILE_SIGNAL = 'ws://127.0.0.1:' + server.address().port + '/ws'
  }
  await fs.mkdir(output)
  await fs.writeFile(note, '文件内容只在两端传输。')
  await fs.writeFile(empty, '')
  await fs.writeFile(join(output, basename(note)), '保留原文件')
  const file = await fs.open(large, 'wx')
  try {
    for (let remaining = size; remaining > 0; remaining -= 1024 * 1024) {
      await file.writeFile(randomBytes(Math.min(1024 * 1024, remaining)))
    }
  } finally {
    await file.close()
  }

  const host = await launch('host')
  const guest = await launch('guest')
  const pick = guest.locator('#chooseFiles')
  await host.locator('#create').click()
  const code = await host.waitForFunction(() => {
    const value = document.querySelector('#roomCode')?.textContent.replace(/\s/g, '')
    return /^\d{8}$/.test(value) && value
  }).then(handle => handle.jsonValue())

  // A 1.1.0 guest is also supported in mixed-version release checks.
  const newGuest = !guestExe || await guest.locator('#version').count() > 0
  const input = guest.locator('#code')
  async function paste(text) {
    await input.evaluate((field, text) => {
      const data = new DataTransfer()
      data.setData('text/plain', text)
      field.setSelectionRange(field.value.length, field.value.length)
      field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true, bubbles: true }))
    }, text)
  }
  if (newGuest) {
    await input.fill('00000000') // never issued by the service
    await guest.locator('#join').click()
    await guest.locator('#joinError').waitFor()
    assert.match(await guest.locator('#joinError').textContent(), /核对/)
    assert.ok(await input.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length))
    await paste('12345678，87654321')
    assert.equal(await input.inputValue(), '')
    assert.ok(await guest.locator('#join').isDisabled())
    console.log('无效房号提示与多号码粘贴拦截通过')
  }
  async function request() {
    if (newGuest) {
      await input.fill('00000000')
      const grouped = code.slice(0, 4) + ' ' + code.slice(4)
      await paste('P2PFile 房间号 ' + grouped)
      assert.equal(await input.inputValue(), grouped)
      assert.equal(await guest.locator('#joinError').textContent(), '')
    } else await input.fill(code)
    await guest.locator('#join').click()
    await host.locator('#approve').waitFor()
    assert.ok(!await pick.isVisible() || !await pick.isEnabled(), '未经批准不能选文件')
  }
  async function approveAndSend() {
    await request()
    await host.locator('#approve').click()
    await host.locator('#chooseFolder').click()
    assert.ok(!await pick.isVisible() || !await pick.isEnabled(), '目录确认前不能选文件')
    await host.locator('#confirmFolder').click()
    await pick.waitFor()
    console.log('直连路径', await host.locator('#netPath').textContent(), await guest.locator('#netPath').textContent())
    if (lanOnly) {
      for (const page of [host, guest]) assert.equal(await page.locator('#netPath').textContent(), '局域网 IPv4')
    }
    const paths = await Promise.all([host, guest].map(page => page.locator('#status').getAttribute('title')))
    for (const route of paths) assert.match(route, /^WebRTC · (host|srflx|prflx) ↔ (host|srflx|prflx)$/)
    console.log('两端 ICE 路径', paths)
    await pick.click()
  }

  await request()
  await host.locator('#reject').click()
  await guest.locator('#code').waitFor()
  console.log('房主拒绝后可重新加入')
  await approveAndSend()
  if (dropReady) {
    assert.equal(await guest.evaluate(() => window.testLink.resumes), 1)
    console.log('目录确认回执丢失后原配对自动恢复')
  }
  if (dropIce) {
    for (const page of [host, guest]) {
      assert.equal(await page.locator('#netRound').textContent(), '第 2 轮')
      const events = await page.locator('#netEvents').textContent()
      assert.match(events, /未收到对方的网络地址/)
      assert.match(events, /对方报告/)
    }
    console.log('首轮无 ICE 候选，双方已显示原因并自动重试成功')
  }
  const moving = await progress(guest, 0)
  await guest.evaluate(() => {
    window.testLink.original = window.testLink.channel
    window.testLink.atCut = window.testLink.resumes
    window.testLink.socket.close()
  })
  await progress(guest, moving.bytes, 'pause')
  if (process.env.P2PFILE_SCREENSHOTS) {
    await fs.mkdir(join(root, '.tmp'), { recursive: true })
    await guest.screenshot({ path: join(root, '.tmp/sending.png'), scale: 'css' })
  }
  await host.locator('#history .item').filter({ hasText: basename(empty) }).waitFor()
  assert.equal(await fs.readFile(join(output, basename(note)), 'utf8'), '保留原文件')
  assert.equal(await sha256(join(output, '会议纪要 (1).txt')), await sha256(note))
  assert.equal(await sha256(join(output, basename(empty))), await sha256(empty))

  const resumed = await checkPause(guest)
  console.log('单独中断信令后原直连继续传输，信令自动恢复')
  console.log('多文件自动传输、实时速度、暂停后继续', moving, resumed)
  await guest.locator('#code').waitFor()
  await host.locator('#workspace').waitFor({ state: 'hidden' })
  await host.locator('#roomCode').waitFor()
  assert.equal((await host.locator('#roomCode').innerText()).replace(/\s/g, ''), code)
  await assert.rejects(fs.access(join(output, basename(large))), { code: 'ENOENT' })
  const parts = join(output, '.p2pfile-parts')
  const entries = await fs.readdir(parts)
  assert.equal(entries.length, 1)
  const offset = (await fs.stat(join(parts, entries[0]))).size
  assert.ok(offset >= resumed.bytes && offset < size, '断开时保留已写入的部分文件')

  const start = performance.now()
  await guest.evaluate(() => { window.testLink.interrupt = true })
  await approveAndSend()
  await interruptTransfer(guest, offset)
  for (const page of [host, guest]) {
    const item = page.locator('#history .item').filter({ hasText: basename(large) }).filter({ hasText: '续传' })
    await item.waitFor({ timeout: 120_000 })
    assert.match(await item.innerText(), /平均 .*B\/s/)
    await page.locator('#diagnose').click()
    await page.locator('#diagnostics').waitFor()
    const round = await page.locator('#netRound').innerText()
    assert.ok(Number(round.match(/\d+/)?.[0]) >= 2, '恢复后两端都应显示新一轮 ICE')
    const events = await page.locator('#netEvents').innerText()
    assert.ok(events.trim() && !events.includes(code) && !events.includes(basename(large)), '诊断应有记录且不含房间号或文件名')
    if (process.env.P2PFILE_SCREENSHOTS && page === guest) {
      await guest.screenshot({ path: join(root, '.tmp/diagnostics.png'), scale: 'css' })
    }
  }
  console.log('含重新进房确认及校验的耗时', ((performance.now() - start) / 1000).toFixed(2), 's')
  const hash = await sha256(large)
  assert.equal(await sha256(join(output, basename(large))), hash)
  assert.deepEqual((await fs.readdir(output)).filter(name => name.startsWith('sample')), [basename(large)])
  assert.deepEqual(await fs.readdir(parts), [])
  assert.deepEqual(errors, [])
  assert.ok(signalBytes > 0 && signalBytes < size / 100, '信令流量应远小于文件数据')
  console.log('重连续传、同名保护、空文件和 SHA-256 校验通过', { live, offset, size, hash, signalBytes })
}

try {
  await run()
} catch (error) {
  const diagnostics = await Promise.allSettled(pages.map(page => page.evaluate(() => ({
    screen: document.body.innerText.replace(/\d{4}\s*\d{4}/g, '[房间号]'),
    toast: document.querySelector('#toast')?.textContent
  }))))
  console.error(diagnostics, errors)
  throw error
} finally {
  await Promise.allSettled(apps.map(app => app.close()))
  await server?.shutdown()
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 })
}
