'use strict'

const { app, BrowserWindow, Menu, ipcMain, dialog, shell, session, clipboard, powerSaveBlocker } = require('electron')
const path = require('node:path')
const { networkInterfaces } = require('node:os')
const { Files } = require('./files.cjs')
const { hasIPv6, hostAddress } = require('./ice-address.cjs')

const files = new Files()
let window
let wake
const prodURL = 'wss://jinshanweb.com/p2pfile/v2/ws'
const devURL = !app.isPackaged && process.env.P2PFILE_SIGNAL
const local = devURL && /^ws:\/\/127\.0\.0\.1:\d+\/ws$/.test(devURL)
const platform = process.platform === 'darwin' ? 'Mac' : 'Windows'

function keepAwake(active) {
  if (active && wake == null) wake = powerSaveBlocker.start('prevent-app-suspension')
  if (!active && wake != null) {
    powerSaveBlocker.stop(wake)
    wake = null
  }
}

const api = {
  config: () => ({
    platform, version: app.getVersion(), signal: local ? devURL : prodURL,
    ipv6: hasIPv6(),
    stun: local ? [] : [{ urls: 'stun:jinshanweb.com:3478' }]
  }),
  hostAddress: hostname => hostAddress(hostname, session.defaultSession),
  // Two clients on one computer can fail to reach each other via the
  // physical adapter. Only use loopback for a local ICE host address.
  localRoute: async hostname => {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.local$/i.test(hostname)) return null
    const result = await session.defaultSession.resolveHost(hostname, { source: 'mdns' }).catch(() => null)
    if (!result) return null
    const addresses = Object.values(networkInterfaces()).flat()
    const self = result.endpoints.find(e => addresses.some(a => a.address === e.address))
    return self ? (self.address.includes(':') ? '::1' : '127.0.0.1') : null
  },
  copy: code => { if (/^\d{8}$/.test(code)) clipboard.writeText(code) },
  folder: () => files.selectFolder(() => dialog.showOpenDialog(window, {
    title: '选择接收文件的保存位置', buttonLabel: '选择文件夹',
    properties: ['openDirectory', 'createDirectory']
  })),
  confirm: () => files.confirm(),
  reveal: async () => {
    if (!files.folder || await shell.openPath(files.folder)) throw new Error('无法打开接收目录')
  },
  pick: () => files.selectFiles(() => dialog.showOpenDialog(window, {
    title: '选择要发送的文件', buttonLabel: '发送', properties: ['openFile', 'multiSelections']
  })),
  awake: active => keepAwake(Boolean(active)),
  clear: () => { keepAwake(false); return files.clear() }
}
for (const key of ['source', 'position', 'read', 'seal', 'sink', 'start', 'write', 'finish', 'abort', 'release']) {
  api[key] = arg => files[key](arg)
}

const errors = {
  ENOSPC: '磁盘空间不足，请腾出空间后续传', EACCES: '没有访问权限，请更换文件或保存位置',
  EPERM: '系统拒绝访问，请检查文件权限', ENOENT: '文件或文件夹已不存在',
  EROFS: '保存位置只读，请更换文件夹', EBUSY: '文件正在被其他程序使用'
}
ipcMain.handle('file', async (event, action, arg) => {
  if (event.senderFrame !== window?.webContents.mainFrame || !Object.hasOwn(api, action)) {
    throw new Error('操作不可用')
  }
  try {
    return { value: await api[action](arg) }
  } catch (error) {
    return { error: errors[error.code] || (error.code ? '文件操作失败，请检查磁盘和权限' : error.message) }
  }
})

function createWindow() {
  window = new BrowserWindow({
    width: 980, height: 724, minWidth: 790, minHeight: 635, title: 'P2PFile',
    icon: path.join(__dirname, '../assets/icon.png'),
    backgroundColor: '#f6f9f8', show: false, autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true,
      sandbox: true, nodeIntegration: false, backgroundThrottling: false,
      devTools: !app.isPackaged
    }
  })
  const contents = window.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('render-process-gone', () => { void api.clear() })
  window.once('ready-to-show', () => window.show())
  window.on('closed', () => { window = null; void api.clear() })
  window.loadFile(path.join(__dirname, '../ui/index.html'))
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_web, _perm, answer) => answer(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
    { role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }
  ]) : null)
  createWindow()
  app.on('activate', () => { if (!window) createWindow() })
})
app.on('window-all-closed', () => app.quit())
