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

const root = resolve(import.meta.dirname, '..')
const temp = await fs.mkdtemp(join(tmpdir(), 'p2pfile-e2e-'))
const output = join(temp, 'received')
const note = join(temp, '会议纪要.txt')
const empty = join(temp, '空文件.dat')
const large = join(temp, 'sample.bin')
const size = 128 * 1024 * 1024 + 271
const live = process.env.P2PFILE_LIVE === '1'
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
let guestSocket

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
  // Only replace the native file picker. All IPC, WebRTC, storage and protocol
  // code runs in real Electron processes, with separate user-data directories.
  await app.evaluate(({ dialog }, { output, note, empty, large }) => {
    let first = true
    dialog.showOpenDialog = async (_window, { properties }) => {
      if (properties.includes('openDirectory')) return { canceled: false, filePaths: [output] }
      const filePaths = first ? [note, empty, large] : [large]
      first = false
      return { canceled: false, filePaths }
    }
  }, { output, note, empty, large })
  pages.push(page)
  page.setDefaultTimeout(35_000)
  page.on('pageerror', error => errors.push(role + ': ' + error.message))
  page.on('websocket', socket => {
    if (live && socket.url() !== 'wss://jinshanweb.com/p2pfile/ws') errors.push('信令地址异常')
    socket.on('framesent', ({ payload }) => {
      signalBytes += Buffer.byteLength(payload)
      if (typeof payload !== 'string' || [note, empty, large].some(file => payload.includes(basename(file)))) {
        errors.push('检测到二进制数据或文件名进入信令')
      }
    })
  })
  return page
}

async function progress(page, after) {
  const result = await page.waitForFunction(({ size, after }) => {
    const progress = document.querySelector('#progress')
    const speed = document.querySelector('#speed')?.textContent.trim()
    if (progress?.max === size && progress.value > after && progress.value < size && /[1-9]/.test(speed)) {
      return { bytes: progress.value, speed }
    }
  }, { size, after })
  return result.jsonValue()
}

async function checkPause(guest) {
  await guest.locator('#pause').click()
  await guest.locator('#pause').filter({ hasText: '继续' }).waitFor()
  const read = () => guest.locator('#progress').evaluate(p => p.value)
  // Let already buffered SCTP packets and disk acknowledgements drain.
  let previous = await read()
  for (let i = 0; i < 12; i++) {
    await delay(600)
    const current = await read()
    assert.ok(current > 0 && current < size, '暂停时进度应保留在文件中间')
    if (current === previous) {
      await guest.locator('#pause').click()
      return progress(guest, current)
    }
    previous = current
  }
  assert.fail('暂停后进度仍在增加')
}

async function run() {
  if (server) {
    server.on('upgrade', (_req, socket) => { guestSocket = socket })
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

  async function request() {
    await guest.locator('#code').fill(code)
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
  const moving = await progress(guest, 0)
  if (process.env.P2PFILE_SCREENSHOTS) {
    await fs.mkdir(join(root, '.tmp'), { recursive: true })
    await guest.screenshot({ path: join(root, '.tmp/sending.png'), scale: 'css' })
  }
  const resumed = await checkPause(guest)
  console.log('多文件自动传输、实时速度、暂停后继续', moving, resumed)
  await host.locator('#history .item').filter({ hasText: basename(empty) }).waitFor()
  assert.equal(await fs.readFile(join(output, basename(note)), 'utf8'), '保留原文件')
  assert.equal(await sha256(join(output, '会议纪要 (1).txt')), await sha256(note))
  assert.equal(await sha256(join(output, basename(empty))), await sha256(empty))

  await guest.locator('#leave').click()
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
  await approveAndSend()
  if (server) {
    await progress(guest, offset)
    guestSocket.destroy()
    console.log('已切断发送方的信令连接，文件继续通过直连传输')
  }
  for (const page of [host, guest]) {
    const item = page.locator('#history .item').filter({ hasText: basename(large) }).filter({ hasText: '续传' })
    await item.waitFor({ timeout: 120_000 })
    assert.match(await item.innerText(), /平均 .*B\/s/)
  }
  console.log('含重新进房确认及校验的耗时', ((performance.now() - start) / 1000).toFixed(2), 's')
  const hash = await sha256(large)
  assert.equal(await sha256(join(output, basename(large))), hash)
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
