# P2PFile

Windows x64 和 macOS 桌面直传。[下载最新版本](https://github.com/kangjinshan/p2pfile/releases/latest)，选择 `win32-x64`（Windows 64 位）或 `darwin-arm64`（Apple 芯片 Mac）。解压对应的 ZIP，Mac 打开 P2PFile.app，Windows 保留整个目录并运行 P2PFile.exe。

1. 接收方点击「创建房间」，把 8 位房间号私下发给对方。
2. 发送方输入房间号并加入。双方核对识别码，房主允许加入，选择文件夹并确认接收。
3. 发送方选择一个或多个文件后自动开始。接收端对同名文件自动编号，整份 SHA-256 校验通过后才显示为完成。
4. 传输中可以暂停和继续。断开后重新进房，接收方选原目录，发送方重选原文件。保留接收目录下的 `.p2pfile-parts`，两端会核对已写入的内容后续传。

房间和连接协商使用 `wss://jinshanweb.com/p2pfile/ws`，STUN 使用 `jinshanweb.com:3478`。文件名、大小、哈希和内容通过 WebRTC DataChannel 在设备之间交换。若 NAT 或防火墙阻止直连，尝试更换网络或连接同一个局域网。应用没有 TURN 或文件上传后备通道。

## 开发和验证

使用 Node.js 24。在项目目录执行以下命令。开发版默认连接线上信令服务。

```sh
npm ci
npm ci --prefix server
npm start
```

- `npm test` 检查本地文件读写、校验、直连限制和房间协议。
- `npm run test:e2e` 启动临时本地房间服务和两个隔离的 Electron 客户端，模拟选文件并实测传输。设置环境变量 `P2PFILE_LIVE=1` 后会使用线上信令和 STUN。
- 如需手动联调，运行 `npm run signal`，另开终端设置 `P2PFILE_SIGNAL=ws://127.0.0.1:8787/ws` 后启动开发版。本地模式不调用外部 STUN。
- 在 Mac 上运行 `npm run package` 生成三个平台的 ZIP。仅构建 Windows 版用 `npm run package -- win32-x64`。输出在 `dist/`，Mac 使用本机临时签名，Windows 未签名。

Azure 上的 systemd 单元为 `p2pfile.service`，工作目录 `/opt/p2pfile`。Nginx 只代理 `/p2pfile/ws` 和 [健康检查](https://jinshanweb.com/p2pfile/health)。房间保存在进程内存中，重启服务会清空房间。
