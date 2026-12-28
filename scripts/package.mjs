import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, copyFile, rename, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { packager } from '@electron/packager'
import checksums from 'electron/checksums.json' with { type: 'json' }
import pkg from '../package.json' with { type: 'json' }

const dir = resolve(import.meta.dirname, '..')
const out = join(dir, 'dist')
const targets = ['darwin-arm64', 'darwin-x64', 'win32-x64']
const args = process.argv.slice(2)
if (args.length > 1 || (args.length && !targets.includes(args[0]))) {
  throw new Error(`用法 npm run package [-- ${targets.join('|')}]`)
}

const run = (tool, ...args) => execFileSync(tool, args, { stdio: 'inherit' })
const name = pkg.productName
await access(join(dir, pkg.main))
await access(join(dir, 'ui/index.html'))
for (const target of args.length ? args : targets) {
  const [platform, arch] = target.split('-')
  const mac = platform === 'darwin'
  if (mac && process.platform !== 'darwin') {
    throw new Error('macOS 应用需在 Mac 上签名。仅构建 Windows 版请用 npm run package -- win32-x64')
  }
  const icon = join(dir, 'assets', mac ? 'icon.icns' : 'icon.ico')
  await access(icon)
  const [folder] = await packager({
    dir, out, platform, arch, name, icon, overwrite: true,
    download: { checksums },
    appBundleId: 'com.jinshanweb.p2pfile',
    appCategoryType: 'public.app-category.utilities',
    usageDescription: { LocalNetwork: '与同一网络内的另一台电脑直连，收发文件。' },
    win32metadata: { CompanyName: name, FileDescription: pkg.description },
    asar: true,
    prune: false,
    // 从根目录白名单打包，排除信令服务、开发工具、缓存和本地配置。
    ignore: [/^\/(?!(?:desktop|ui|assets)(?:\/|$)|package\.json$)/, /\/\./]
  })

  const bundle = mac ? join(folder, `${name}.app`) : folder
  if (mac) {
    // Mac ZIP 只包含 .app，随 Electron 发布的许可也放入包内。
    for (const file of ['LICENSE', 'LICENSES.chromium.html']) {
      await copyFile(join(folder, file), join(bundle, 'Contents/Resources', file))
    }
    run('codesign', '--force', '--deep', '--sign', '-', bundle)
    run('codesign', '--verify', '--deep', '--strict', bundle)
  }
  const zip = join(out, `${name}-${pkg.version}-${target}.zip`)
  const temp = join(out, `.${target}-${process.pid}.zip`)
  try {
    if (process.platform === 'darwin') {
      run('ditto', '-c', '-k', '--norsrc', '--keepParent', bundle, temp)
    } else if (process.platform === 'win32') {
      run(join(process.env.SystemRoot, 'System32', 'tar.exe'), '-acf', temp, '-C', out, basename(bundle))
    } else {
      execFileSync('zip', ['-qr', temp, basename(bundle)], { cwd: out, stdio: 'inherit' })
    }
    await rename(temp, zip)
  } finally {
    await rm(temp, { force: true })
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(zip)) hash.update(chunk)
  console.log(`${hash.digest('hex')}  ${zip}`)
}
