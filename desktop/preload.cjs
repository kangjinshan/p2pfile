'use strict'

const { contextBridge, ipcRenderer } = require('electron')
const api = {}
for (const key of ['config', 'localRoute', 'hostAddress', 'copy', 'folder', 'confirm', 'reveal', 'pick', 'clear', 'awake',
  'source', 'position', 'read', 'seal', 'sink', 'start', 'write', 'finish', 'abort', 'release']) {
  api[key] = async arg => {
    const result = await ipcRenderer.invoke('file', key, arg)
    if (result.error) throw new Error(result.error)
    return result.value
  }
}
contextBridge.exposeInMainWorld('disk', api)
