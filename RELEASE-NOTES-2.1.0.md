手机端这次从「看会话」推进到「干活」：拍照、相册、文件直接发到电脑；任务跑着也能排队插话；
扫码即配对。同时修掉了流式输出时打字被打断的老问题，并收紧了网关与 Android 壳的安全边界。

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/gc233402-blip/dsh-pec-cg@main/work/detail/assets/market/chat.png" width="360" alt="手机端聊天页">
</p>

## Highlights

### 📷 拍照、相册、文件，直接发到电脑

- 相机连拍、相册最多 4 张、PDF / Word / 文本最大 25MB
- 图片先在手机端压缩再上传，不会撑爆网关 2MB 的请求体上限
- 附件在电脑端生成回执，随消息一起发给当前会话

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/gc233402-blip/dsh-pec-cg@main/work/detail/assets/market/attach.png" width="360" alt="添加图片或文件">
  <img src="https://cdn.jsdelivr.net/gh/gc233402-blip/dsh-pec-cg@main/work/detail/assets/market/upload.png" width="360" alt="图片已就绪">
</p>

### 💬 任务跑着，也能继续说话

- 正在执行的回合里继续发指令，按「下轮」或「本步」排队
- 可展开查看、编辑、删除，或「插话发送」插到当前步骤之后
- 停止按钮就在手边，随时打断

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/gc233402-blip/dsh-pec-cg@main/work/detail/assets/market/queue.png" width="360" alt="排队消息">
</p>

### 📱 配对和日常使用

- 扫电脑上的二维码，地址和一次性配对码一起填好；也支持同一 Wi-Fi 自动发现
- 会话按工作区分组、支持搜索、显示运行状态与草稿标记
- 深浅色跟随系统，字号可调

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/gc233402-blip/dsh-pec-cg@main/work/detail/assets/market/pairing.png" width="300" alt="扫码配对">
  <img src="https://cdn.jsdelivr.net/gh/gc233402-blip/dsh-pec-cg@main/work/detail/assets/market/sessions.png" width="300" alt="会话列表">
</p>

## Fixed

- **流式输出时输入被打断** —— 新任务或工具调用推来一个流帧就会重建整页，导致键盘收起、中文输入法组词被取消。现在改为原地更新，输入框不离开页面；已在真机上边看回复边打字验证。
- **图片上传回归** —— WebView 文件访问收紧后仍保留 `content://` 读取，真机发图 → 电脑端识别成功。
- **网关** —— 只读路由补上方法白名单（PUT / TRACE / PATCH 不再返回 200）；超过 2MB 的请求体统一返回 413，不再直接断开连接；`/api/debug/*` 默认关闭。
- **Android 壳 1.3.2** —— JS Bridge 增加来源校验；TLS 首次连接改为指纹确认，不再静默信任；深链 host 精确匹配；跨域下载与外部链接不再外带令牌；禁止混合内容。

## Install

**电脑端 · DSH 插件**

```bash
# 1. 下载 dsh-pec-cn-2.1.0.zip 或 .tgz 并解压
# 2. 放进 DSH profile 的 plugins 目录，或在 DSH 中选择「安装本地目录」
# 3. 重启桌面端 → 设置里启用 dsh-PEC → 手机打开电脑显示的地址
```

**手机端（可选）**

1. 下载下方附件 `cc-dsh-1.3.2.apk`（Android 8.0+，versionCode 15）
2. 已装官方 `cc-dsh` 的请先卸载 —— 同包名不同签名，否则装不上
3. 也可以不装 APK，直接用手机浏览器打开电脑显示的地址

## Downloads

| 文件 | 说明 |
|---|---|
| `dsh-pec-cn-2.1.0.zip` | 插件，Windows 解压即用 |
| `dsh-pec-cn-2.1.0.tgz` | 插件，macOS / Linux 或 npm 风格安装 |
| `cc-dsh-1.3.2.apk` | Android 壳，与官方包互斥 |

## Checksums

<details>
<summary>SHA-256（点击展开）</summary>

```
e70c603409c2e2bedb55c0a39dd5527e2b7e1a4a5d97fea497c87ad8a1381474  dsh-pec-cn-2.1.0.zip
ddd519f1e4bc66f7acaa091cbb18689a969cdbdf0269c07f3555eba556fbb23b  dsh-pec-cn-2.1.0.tgz
e57184077fba713a50e6c5abe6363025a338d487d9c40a50cb1d44fc00c93b69  cc-dsh-1.3.2.apk
```

APK 签名（SHA-256）：`3e003680256c897fe1c3c508cf5f137b792b145496607ed68a63e50ad2dff79c`

</details>

## Known limitations

- **局域网直连是明文 HTTP**：同一 Wi-Fi 下可被嗅探令牌，公共网络请用 Tailscale 或受信网络。
- **本机专有模块不随包发布**：朗读 TTS、千问 / WorkBuddy 额度面板缺失时，相关入口会自动隐藏。
- **首次配对**：全新电脑在私网内可免码配对，配对完成后必须使用配对码；公共环境首次打开请注意。
- **APK 互斥**：与官方 `cc-dsh` 同包名不同签名，升级前先卸载。

---

非官方增强版（fork），基于 [dsh-PEC](https://github.com/huajikano/dsh-PEC) v2.0.6（MIT），与上游作者无关。
问题请提到 [Issues](https://github.com/gc233402-blip/dsh-pec-cg/issues) ·
[LICENSE](https://github.com/gc233402-blip/dsh-pec-cg/blob/main/LICENSE) ·
[THIRD-PARTY-NOTICES](https://github.com/gc233402-blip/dsh-pec-cg/blob/main/THIRD-PARTY-NOTICES.md)