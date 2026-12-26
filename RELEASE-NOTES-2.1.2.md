手机端这次从「看会话」推进到「干活」：拍照、相册、文件直接发到电脑；任务跑着也能排队插话；
扫码即配对。同时修掉了流式输出时打字被打断的老问题，并收紧了网关与 Android 壳的安全边界。

![dsh-PEC 手机端](https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/hero.png)

## Highlights

### 📷 拍照、相册、文件，直接发到电脑

- 相机连拍、相册最多 4 张、PDF / Word / 文本最大 25MB
- 图片先在手机端压缩再上传，不会撑爆网关 2MB 的请求体上限
- 附件在电脑端生成回执，随消息一起发给当前会话

![拍照、相册、文件上传](https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/feature-upload.png)

### 💬 任务跑着，也能继续说话

- 正在执行的回合里继续发指令，按「下轮」或「本步」排队
- 可展开查看、编辑、删除，或「插话发送」插到当前步骤之后
- 停止按钮就在手边，随时打断

![排队消息](https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/feature-queue.png)

### 📱 配对和日常使用

- 扫电脑上的二维码，地址和一次性配对码一起填好；也支持同一 Wi-Fi 自动发现
- 会话按工作区分组、支持搜索、显示运行状态与草稿标记
- 深浅色跟随系统，字号可调

![扫码配对与会话列表](https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/feature-pairing.png)

## Fixed

- **设置里的「手机连接」面板不加载（2.1.1 及更早）** —— 客户端模块注册 id 写的是 `dsh-pec`，而发布包名与 `cordis.patch.yml` 是 `dsh-pec-cn`；DSH 客户端加载器按包名找注册项，会报 `loaded without registering "dsh-pec-cn"`。现在发布脚本会同步改写 `client.js` 的注册 id，npm / Release 包内均为 `dsh-pec-cn`。
- **仓库根补齐 package.json / cordis.patch.yml / client.js** —— 满足 dsh-plugin.org 收录要求（根 package.json 声明包名与版本）；README 增加授权声明与完整安装命令 `dsh plugin --profile web add dsh-pec-cn`。
- **首次配对默认需要配对码（安全默认）** —— `allowFirstPair` 默认从 `true` 改为 `false`：全新电脑也必须先输入电脑上显示的 6 位配对码或扫码，同网段陌生设备不能再在首次扫码前免码接管。需要旧行为可在插件配置中显式设 `allowFirstPair: true`（不推荐）。
- **后台 / 重连后授权提示不显示** —— 网关在 SSE 连接建立时回放当前待审批/待回答状态；手机回到前台时通过 HTTP 补拉并在会话列表页也显示审批条，后台期间产生的审批回到前台后仍可批准/拒绝。
- **APK 1.3.3** —— 配对页文案与新默认一致（不再提示可留空），其余安全加固同 1.3.2。
- **流式输出时输入被打断** —— 新任务或工具调用推来一个流帧就会重建整页，导致键盘收起、中文输入法组词被取消。现在改为原地更新，输入框不离开页面；已在真机上边看回复边打字验证。
- **图片上传回归** —— WebView 文件访问收紧后仍保留 `content://` 读取，真机发图 → 电脑端识别成功。
- **网关** —— 只读路由补上方法白名单（PUT / TRACE / PATCH 不再返回 200）；超过 2MB 的请求体统一返回 413，不再直接断开连接；`/api/debug/*` 默认关闭。
- **Android 壳安全加固（1.3.2 起）** —— JS Bridge 增加来源校验；TLS 首次连接改为指纹确认，不再静默信任；深链 host 精确匹配；跨域下载与外部链接不再外带令牌；禁止混合内容。

## Get started

第一次用？按 **[使用教程 USAGE.md](https://github.com/CG-2334/dsh-pec-cg/blob/main/USAGE.md)** 走一遍：
电脑端启用插件 → 手机扫码（或手输地址 + 6 位码）→ 日常使用与常见问题。

## Install

**npm（推荐）**

```bash
dsh plugin --profile web add dsh-pec-cn
```

**下载 Release 包**

**电脑端 · DSH 插件**

```bash
# 1. 下载 dsh-pec-cn-2.1.2.zip 或 .tgz 并解压
# 2. 放进 DSH profile 的 plugins 目录，或在 DSH 中选择「安装本地目录」
# 3. 重启桌面端 → 设置里启用 dsh-PEC → 手机打开电脑显示的地址
```

**手机端（可选）**

1. 下载下方附件 `cc-dsh-1.3.3.apk`（Android 8.0+，versionCode 15）
2. 已装官方 `cc-dsh` 的请先卸载 —— 同包名不同签名，否则装不上
3. 也可以不装 APK，直接用手机浏览器打开电脑显示的地址

## Downloads

| 文件 | 说明 |
|---|---|
| `dsh-pec-cn-2.1.2.zip` | 插件，Windows 解压即用 |
| `dsh-pec-cn-2.1.2.tgz` | 插件，macOS / Linux 或 npm 风格安装 |
| `cc-dsh-1.3.3.apk` | Android 壳，与官方包互斥 |

## Checksums

<details>
<summary>SHA-256（点击展开）</summary>

```
abec0aa31dad12755f6f5683ec23df459ebb60925c548fc9d1d86df879b71a52  dsh-pec-cn-2.1.2.zip
0b712a1b02b125e547ccf32d4cef22979b72d5a8404abd9c868886f0ab87fd7d  dsh-pec-cn-2.1.2.tgz
3c157ffe05ac9d896d52a3abcdacccb0e125755918c533ed94954c10e13574a2  cc-dsh-1.3.3.apk
```

APK 签名（SHA-256）：`3e003680256c897fe1c3c508cf5f137b792b145496607ed68a63e50ad2dff79c`

</details>

## Known limitations

- **局域网直连是明文 HTTP**：同一 Wi-Fi 下可被嗅探令牌，公共网络请用 Tailscale 或受信网络。
- **本机专有模块不随包发布**：朗读 TTS、千问 / WorkBuddy 额度面板缺失时，相关入口会自动隐藏。
- **首次配对**：默认每台手机都需要配对码或扫码；若显式设置 `allowFirstPair: true`，全新电脑在私网内首次可免码（不推荐）。
- **APK 互斥**：与官方 `cc-dsh` 同包名不同签名，升级前先卸载。

---

非官方增强版（fork），基于 [dsh-PEC](https://github.com/huajikano/dsh-PEC) v2.0.6（MIT），与上游作者无关。
问题请提到 [Issues](https://github.com/CG-2334/dsh-pec-cg/issues) ·
[LICENSE](https://github.com/CG-2334/dsh-pec-cg/blob/main/LICENSE) ·
[THIRD-PARTY-NOTICES](https://github.com/CG-2334/dsh-pec-cg/blob/main/THIRD-PARTY-NOTICES.md)