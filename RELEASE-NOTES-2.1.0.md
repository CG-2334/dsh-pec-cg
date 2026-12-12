<div align="center">

# dsh-PEC 增强版 · dsh-pec-cn

**把手机接到电脑上的 DeepSeek Harness** —— 扫码配对、拍照上传、排队插话、流式输出时打字不被打断。

![platform](https://img.shields.io/badge/手机-Android%208.0%2B-3DDC84?style=flat-square&logo=android&logoColor=white)
![node](https://img.shields.io/badge/Node-%5E22.19%20%7C%20%E2%89%A524-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![license](https://img.shields.io/badge/License-MIT-blue?style=flat-square)
![upstream](https://img.shields.io/badge/upstream-dsh--PEC%20v2.0.6-8A2BE2?style=flat-square)

</div>

> 非官方增强版（fork），基于 [dsh-PEC](https://github.com/huajikano/dsh-PEC) v2.0.6（MIT）。
> 与上游作者无关，问题请提到[本仓库 Issues](https://github.com/gc233402-blip/dsh-pec-cg/issues)。

---

## 这次更新了什么

### 手机端新功能

| 功能 | 说明 | 图 |
|---|---|---|
| **拍照 / 相册 / 文件上传** | 相机连拍、相册多选（最多 4 张）、PDF/Word/文本（最大 25MB）。图片先在手机端压缩再发，附件在电脑端生成回执 | ![](https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/attach.png) |
| **排队消息** | 电脑正在跑任务时继续发指令：下轮 / 本步排队，可展开、编辑、删除、插话发送 | ![](https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/queue.png) |
| **扫码配对** | 扫电脑上的二维码，地址和一次性配对码一起填好；也支持局域网自动发现 | ![](https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/pairing.png) |
| **手机端会话管理** | 会话列表按工作区分组、搜索、运行状态、草稿标记 | ![](https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/sessions.png) |

### 本次修复（重点）

- **流式输出时输入被“打断”**：新任务/工具调用推来一个流帧就会重建整页，导致键盘收起、中文输入法组词被取消。现在改为原地更新，composer 节点不离开文档 —— 真机上边看回复边打字已验证。
- **上传图片的稳定性**：WebView 的文件访问收紧后仍保留 `content://` 读取，拍摄/相册/文件上传回归通过（真机发图 → 电脑端识别成功）。
- **网关**：只读路由补方法白名单（PUT/TRACE/PATCH 不再 200）、超 2MB 请求体统一 413（不再直接断 socket）、`/api/debug/*` 默认关闭。
- **Android 壳 1.3.2**：JS Bridge 增加来源校验、TLS 首次连接改为指纹确认（不再静默信任）、深链 host 精确匹配、跨域下载/外部链接不再外带令牌、禁止混合内容。

<div align="center">

| 聊天 | 上传图片 |
|---|---|
| ![](https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/chat.png) | ![](https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/upload.png) |

</div>

---

## 安装

**插件（电脑端）**

1. 下载 `dsh-pec-cn-2.1.0.zip`（或 `.tgz`）并解压
2. 放进 DSH profile 的 plugins 目录，或在 DSH 里「安装本地目录」
3. 重启桌面端，设置里打开 dsh-PEC，手机端页面即可访问

**手机端（可选）**

- 下载附件 `cc-dsh-1.3.2.apk`（Android 8.0+，versionCode 15）
- ⚠️ 与官方 `cc-dsh` **同包名不同签名**：装了官方版请先卸载，否则装不上
- 也可以不装 APK，直接用手机浏览器打开电脑显示的地址

---

## 校验和

| 文件 | SHA-256 |
|---|---|
| `dsh-pec-cn-2.1.0.zip` | `e70c603409c2e2bedb55c0a39dd5527e2b7e1a4a5d97fea497c87ad8a1381474` |
| `dsh-pec-cn-2.1.0.tgz` | `ddd519f1e4bc66f7acaa091cbb18689a969cdbdf0269c07f3555eba556fbb23b` |
| `cc-dsh-1.3.2.apk` | `e57184077fba713a50e6c5abe6363025a338d487d9c40a50cb1d44fc00c93b69` |

APK 签名（SHA-256）：`3e003680256c897fe1c3c508cf5f137b792b145496607ed68a63e50ad2dff79c`

---

## 已知限制

- 🔓 **局域网直连是明文 HTTP**：同一 Wi-Fi 下可被嗅探令牌；公共网络请用 Tailscale 或受信网络
- 🧩 本机专有模块（朗读 TTS、千问/WorkBuddy 额度面板）**不随包发布**，缺失时相关入口自动隐藏
- 🤖 首次在全新电脑上配对时，私网内可免码（配对完成后必须用码）；公共环境首次打开请注意
- 📱 APK 与官方包互斥，升级前先卸载

---

<div align="center">

基于 dsh-PEC v2.0.6（MIT）· 许可见 [LICENSE](https://github.com/gc233402-blip/dsh-pec-cg/blob/main/LICENSE) · 第三方许可见 [THIRD-PARTY-NOTICES.md](https://github.com/gc233402-blip/dsh-pec-cg/blob/main/THIRD-PARTY-NOTICES.md)

</div>