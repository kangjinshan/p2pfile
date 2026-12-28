import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import pkg from '../package.json' with { type: 'json' }

const target = process.argv[2]
assert.equal(target, process.platform + '-' + process.arch)
const mac = process.platform === 'darwin'
const zip = resolve('dist', 'P2PFile-' + pkg.version + '-' + target + '.zip')
const temp = await mkdtemp(join(tmpdir(), 'p2pfile-release-'))
let client
try {
  const app = join(temp, 'P2PFile.app')
  if (mac) {
    execFileSync('ditto', ['-xk', zip, temp])
    execFileSync('codesign', ['--verify', '--strict', '--deep', app])
  } else {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Expand-Archive -LiteralPath $env:P2P_ZIP -DestinationPath $env:P2P_DEST'],
    { env: { ...process.env, P2P_ZIP: zip, P2P_DEST: temp } })
  }
  const executablePath = mac ? join(app, 'Contents/MacOS/P2PFile') : join(temp, 'P2PFile-win32-x64/P2PFile.exe')
  client = await electron.launch({
    executablePath, args: ['--user-data-dir=' + join(temp, 'profile')], timeout: 60000
  })
  const page = await client.firstWindow({ timeout: 60000 })
  const info = await client.evaluate(({ app }) => ({
    packaged: app.isPackaged, target: process.platform + '-' + process.arch, version: app.getVersion()
  }))
  assert.deepEqual(info, { packaged: true, target, version: pkg.version })
  await page.locator('#device').waitFor()
  assert.ok(await page.locator('#create').isEnabled())
  assert.ok(await page.locator('#join').isDisabled())
  await page.locator('#code').fill('12345678')
  assert.ok(await page.locator('#join').isEnabled())
  console.log('Verified packaged app and room controls', info)
} finally {
  await client?.close()
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
}
