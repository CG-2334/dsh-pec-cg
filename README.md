<div align="center">

<img src="https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/market/icons/dsh-pec-cn.png" width="88" alt="dsh-PEC">

# dsh-PEC 增强版

**把手机变成电脑上 DeepSeek Harness 的第二块屏幕。**

扫码配对 · 拍照/文件直接上传 · 任务运行中排队插话 · 流式输出时打字不被打断

![Android](https://img.shields.io/badge/Android-8.0%2B-3DDC84?style=flat-square)
![Node](https://img.shields.io/badge/Node-%5E22.19%20%7C%20%E2%89%A524-339933?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)
![Upstream](https://img.shields.io/badge/upstream-dsh--PEC%20v2.0.6-8A2BE2?style=flat-square)

</div>

<img src="https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/hero.png" alt="手机端：对话、排队消息、图片上传" width="100%">

> **非官方修改版（fork）**：基于 [dsh-PEC](https://github.com/huajikano/dsh-PEC) v2.0.6（MIT）二次开发，
> 与上游作者无关。原项目版权归 dsh-PEC contributors，本仓库修改同样以 MIT 发布。

> **收录授权 / Listing statement**：This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

---

## 为什么用它

- **不用守在电脑前**：在沙发上、床上、会议室里继续电脑上的会话，模型、权限、文件都还是电脑上那一套。
- **拍一下就丢给 agent**：白板、纸质材料、屏幕截图，拍照或从相册选，图片在手机端先压缩再发，不会撑爆请求体。
- **长任务不干等**：agent 正在跑，你可以先把下一步排进「下轮 / 本步」，或直接插话，不用等它结束。
- **打字不被打断**：流式输出时工具调用不停地刷屏，输入框和中文输入法组词也不会被重置 —— 这是本版专门修的。
- **只连你自己的电脑**：令牌保存在电脑本地，无第三方中转；走局域网、Tailscale 或自建隧道都行。

## 界面

<table>
<tr>
<td align="center" width="50%"><img src="https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/pairing.png" width="280" alt="扫码配对"><br><sub><b>扫码配对</b> · 地址与一次性配对码一起填好</sub></td>
<td align="center" width="50%"><img src="https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/sessions.png" width="280" alt="会话列表"><br><sub><b>会话列表</b> · 按工作区分组、搜索、运行状态</sub></td>
</tr>
<tr>
<td align="center"><img src="https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/chat.png" width="280" alt="聊天"><br><sub><b>完整对话</b> · Markdown、代码、统计条、复制朗读</sub></td>
<td align="center"><img src="https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/attach.png" width="280" alt="添加图片或文件"><br><sub><b>拍照 / 相册 / 文件</b> · 单个文件最大 25MB</sub></td>
</tr>
<tr>
<td align="center"><img src="https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/upload.png" width="280" alt="图片已就绪"><br><sub><b>图片先压缩再发</b> · 多张一起排队</sub></td>
<td align="center"><img src="https://cdn.jsdelivr.net/gh/CG-2334/dsh-pec-cg@main/work/detail/assets/market/queue.png" width="280" alt="排队消息"><br><sub><b>排队插话</b> · 下轮 / 本步，可编辑删除</sub></td>
</tr>
</table>

## 快速开始

```bash
# 1. 电脑端：解压发布包，放进 DSH profile 的 plugins 目录（或「安装本地目录」）
# 2. 启用插件 → 打开「设置 → 手机连接」，拿到二维码 / 6 位配对码
# 3. 手机：dsh-PEC App 扫码（或浏览器打开面板上的地址）→ 确认 → 连接
```

完整图文步骤、三种配对方式、上传与排队的用法、常见问题，见 **[USAGE.md](USAGE.md)**。

## 功能

- **扫码配对**：电脑设置面板显示二维码，手机 App 内扫码，自动填地址与配对码并连接
- **手机端界面**：按 DeepSeek App 风格重做（会话分组、搜索、聊天、排队消息、动效）
- **图片与文件**：拍照、连拍（逐张）、相册多选、PDF/文档上传（图片自动压缩）
- **排队消息**：运行中可排队、查看、编辑、删除、插话发送
- **远程审批**：会话菜单开启「强制接管」后，需要批准的工具调用直接推到手机，可允许或拒绝
- **会话操作**：模型/预设/权限切换、文件浏览、终端、目标（Goal）、计划任务、插件管理
- **安全**：请求来源校验（Host/Origin/CORS/表单）、配对限速、隧道请求不授予本机主人权限

## 环境要求

- 电脑：DeepSeek Harness（DSH）桌面版，能加载第三方插件（已在 0.2.x 上验证）
- 手机：Android 8.0+（可选，用本项目的 APK；也可以直接用手机浏览器打开手机端页面）
- 可选：Tailscale（异地访问）；cloudflared（Cloudflare 隧道，需自行配置并在插件配置加入域名）

## 安装（插件）

**方式一：npm（推荐）**

```bash
dsh plugin --profile web add dsh-pec-cn
```

> 把 `web` 换成你实际使用的 profile 名（桌面端常用 `desktop`）。

**方式二：下载 Release 包**

1. 解压发布包（`dsh-pec-cn-2.1.2.zip`）得到 `dsh-pec-cn/` 目录；
2. DSH 桌面版 →「插件管理」→「安装本地目录」→ 选中该目录；
3. 启用插件，打开「设置 → 手机连接」，记下二维码（或 6 位配对码）；
4. 手机扫码配对，或在 App / 浏览器里手动输入地址 + 配对码（每台手机首次连接都需要配对码）。

**不要和官方 `dsh-pec` 同时启用**：两者都监听 7317 端口，只能二选一；本包在发布时会把插件身份改成 `dsh-pec-cn`。

## 安装（APK，可选）

`cc-dsh-1.3.3.apk`（Android 8.0+，需先卸载官方 `cc-dsh`；APK 作为独立附件发布，不在插件包里）：

- **与官方 `cc-dsh` 包名相同但签名不同**：装了官方版必须先卸载，卸载会丢失配对状态，需要重新扫码；
- 首次点「扫一扫」会申请相机权限（仅扫码时使用）；
- 扫码依赖本插件的 `/api/pairing/qr` 接口，配官方 2.0.6 时没有二维码，只能手输地址 + 6 位码。

## 隐私与数据流

- 配对令牌、恢复码、设备列表只保存在电脑本地（`DSH_HOME/dsh-pec/state.json`）；
- 手机与电脑之间是**局域网/Tailscale 明文 HTTP**，公共 Wi-Fi 下可能被同网段嗅探，建议只在可信网络使用；
- 文件上传的字节只发到你自己的电脑，落到 DSH 的附件库；
- 本发布版**不含**朗读（TTS）、千问额度、WorkBuddy 积分等依赖作者本机环境的可选功能；
- 无遥测、无外部 CDN、不向第三方上传任何内容。

## 配置（可选）

插件配置项：

| 键 | 默认 | 说明 |
|---|---|---|
| `port` | `7317` | 监听端口 |
| `host` | `0.0.0.0` | 监听地址；只想本机访问可改 `127.0.0.1` |
| `allowFirstPair` | `false` | 默认必须输入配对码/扫码；设为 `true` 才允许全新电脑在私网内首次免码配对（不推荐） |
| `allowedHosts` | `[]` | 额外允许的 Host（开隧道时填公网域名） |
| `allowedOrigins` | `[]` | 额外允许的 Origin（同上） |

## 许可

MIT，见 [LICENSE](LICENSE)。基于 dsh-PEC v2.0.6（MIT），第三方许可见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。