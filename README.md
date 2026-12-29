# P2PFile

Windows x64 和 macOS 桌面直传。[下载最新版本](https://github.com/kangjinshan/p2pfile/releases/latest)，选择 `win32-x64`（Windows 64 位）或 `darwin-arm64`（Apple 芯片 Mac）。解压对应的 ZIP，Mac 打开 P2PFile.app，Windows 保留整个目录并运行 P2PFile.exe。

1. 建议两端都使用 1.1.2 或更新版本，在左上角核对版本。接收方点击「创建房间」，把 8 位房间号私下发给对方。
2. 发送方输入房间号并加入。双方核对识别码，房主允许加入，选择文件夹并确认接收。
3. 发送方选择一个或多个文件后自动开始。接收端对同名文件自动编号，整份 SHA-256 校验通过后才显示为完成。
4. 传输中可以暂停和继续。网络中断时请两端保持应用打开，5 分钟内恢复直连会自动校验断点并继续原队列，手动暂停的任务保留暂停状态。主动退出或配对过期后，请重新进房，接收方选原目录，发送方重选原文件。保留接收目录下的 `.p2pfile-parts`。

两端优先尝试内网 IPv4 和公网 IPv6。若同一局域网内仍在重试，请在「网络诊断」查看双方的「内网 IPv4」候选数量及探测请求和响应。若有请求但持续无响应，请检查 Mac 的本地网络权限、Windows 防火墙是否允许应用在专用网络通信，以及路由器是否启用设备隔离。

房间和连接协商使用 `wss://jinshanweb.com/p2pfile/v2/ws`，STUN 使用 `jinshanweb.com:3478`。房间服务会处理设备名称、连接地址（含内网 IPv4 和公网 IPv6）、恢复凭证和诊断代码。文件名、大小、哈希和内容仅通过 WebRTC DataChannel 在设备之间交换。应用没有 TURN 或文件上传后备通道。

## 开发和验证

使用 Node.js 24。在项目目录执行以下命令。开发版默认连接线上信令服务。

```sh
npm ci
npm ci --prefix server
npm start
```

- `npm test` 检查本地文件读写、校验、直连限制和房间协议。
- `npm run test:e2e` 启动临时本地房间服务和两个隔离的 Electron 客户端，实测传输、断线与自动续传。设置 `P2PFILE_LIVE=1` 可使用线上信令和 STUN。单独设置 `P2PFILE_DROP_ICE=1` 或 `P2PFILE_DROP_READY=1` 可模拟首轮候选或房主确认回执丢失。
- 在有内网 IPv4 的机器上设置 `P2PFILE_LAN_ONLY=1` 运行端到端测试，模拟对方无法解析 mDNS 且没有可用公网路径，检查双方能否通过内网 IPv4 直传及续传。
- 如需手动联调，运行 `npm run signal`，另开终端设置 `P2PFILE_SIGNAL=ws://127.0.0.1:8787/ws` 后启动开发版。本地模式不调用外部 STUN。
- 在 Mac 上运行 `npm run package` 生成三个平台的 ZIP。仅构建 Windows 版用 `npm run package -- win32-x64`。输出在 `dist/`，Mac 使用本机临时签名，Windows 未签名。

Azure 信令服务为 `p2pfile-v2.service`，工作目录 `/opt/p2pfile-v2`。Nginx 将 `/p2pfile/v2/ws` 和旧入口 `/p2pfile/ws` 代理到同一个进程，便于识别不兼容的 1.0 客户端。房间保存在进程内存中，重启会清空房间。[健康检查](https://jinshanweb.com/p2pfile/v2/health)
