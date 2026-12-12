<div align="center">

# dsh-PEC 增强版

**手机，就是电脑上 DeepSeek Harness 的第二块屏幕。**

扫码配对 · 拍照上传 · 排队插话 · 流式输出时打字不被打断

![Android](https://img.shields.io/badge/Android-8.0%2B-3DDC84?style=flat-square)
![Node](https://img.shields.io/badge/Node-%5E22.19%20%7C%20%E2%89%A524-339933?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)
![Upstream](https://img.shields.io/badge/upstream-dsh--PEC%20v2.0.6-8A2BE2?style=flat-square)

</div>

<table>
<tr>
<td align="center" width="50%"><img src="https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/pairing.png" width="300" alt="扫码配对"><br><sub><b>扫码配对</b> · 地址和一次性配对码一起填好</sub></td>
<td align="center" width="50%"><img src="https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/sessions.png" width="300" alt="会话列表"><br><sub><b>会话列表</b> · 按工作区分组、搜索、运行状态</sub></td>
</tr>
<tr>
<td align="center"><img src="https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/chat.png" width="300" alt="聊天"><br><sub><b>完整对话</b> · Markdown、代码、统计条、复制朗读</sub></td>
<td align="center"><img src="https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/attach.png" width="300" alt="添加图片或文件"><br><sub><b>拍照 / 相册 / 文件</b> · 单个文件最大 25MB</sub></td>
</tr>
<tr>
<td align="center"><img src="https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/upload.png" width="300" alt="图片已就绪"><br><sub><b>图片先压缩再发</b> · 不撑爆 2MB 请求体</sub></td>
<td align="center"><img src="https://raw.githubusercontent.com/gc233402-blip/dsh-pec-cg/main/work/detail/assets/queue.png" width="300" alt="排队消息"><br><sub><b>排队插话</b> · 下轮 / 本步，可编辑删除</sub></td>
</tr>
</table>

---

## ✨ 这次新增

- **拍照 / 相册 / 文件上传** —— 相机连拍、相册最多 4 张、PDF/Word/文本最大 25MB；图片在手机端先压缩再发出，附件在电脑端生成回执，不会撑爆网关的请求体上限。
- **排队消息** —— 电脑正在跑任务时继续发指令，按「下轮」或「本步」排队；可展开查看、编辑、删除，或直接「插话发送」插到当前步骤之后。
- **扫码配对** —— 扫电脑上的二维码，地址与一次性配对码自动填好；也支持同一 Wi-Fi 下自动发现。
- **手机端会话管理** —— 会话按工作区分组、支持搜索、显示运行状态与草稿标记。

## 🛠 这次修复

- **流式输出时打字被打断** —— 新任务或工具调用推来一个流帧就会重建整页，键盘收起、中文输入法组词被取消。现在改为原地更新，输入框不离开页面；真机上边看回复边打字已验证。
- **图片上传回归** —— WebView 文件访问收紧后仍保留 `content://` 读取，真机发图 → 电脑端识别成功。
- **网关加固** —— 只读路由补方法白名单（PUT/TRACE/PATCH 不再返回 200）、超过 2MB 的请求体统一回 413（不再直接断连接）、`/api/debug/*` 默认关闭。
- **Android 壳 1.3.2** —— JS Bridge 增加来源校验、TLS 首次连接改为指纹确认、深链 host 精确匹配、跨域下载/外链不再外带令牌、禁止混合内容。

---

## 📦 安装

**电脑端（插件）**

1. 下载 `dsh-pec-cn-2.1.0.zip` 或 `.tgz` 并解压
2. 放进 DSH profile 的 plugins 目录，或在 DSH 里选择「安装本地目录」
3. 重启桌面端，在设置中启用 dsh-PEC，手机端页面即可访问

**手机端（可选）**

- 下载本页附件 `cc-dsh-1.3.2.apk`（Android 8.0+，versionCode 15）
- ⚠️ 与官方 `cc-dsh` **同包名不同签名**：已装官方版请先卸载
- 也可以不装 APK，直接用手机浏览器打开电脑显示的地址

---

## ✅ 校验和

<details>
<summary>点击展开 SHA-256</summary>

| 文件 | SHA-256 |
|---|---|
| `dsh-pec-cn-2.1.0.zip` | `e70c603409c2e2bedb55c0a39dd5527e2b7e1a4a5d97fea497c87ad8a1381474` |
| `dsh-pec-cn-2.1.0.tgz` | `ddd519f1e4bc66f7acaa091cbb18689a969cdbdf0269c07f3555eba556fbb23b` |
| `cc-dsh-1.3.2.apk` | `e57184077fba713a50e6c5abe6363025a338d487d9c40a50cb1d44fc00c93b69` |

APK 签名（SHA-256）：`3e003680256c897fe1c3c508cf5f137b792b145496607ed68a63e50ad2dff79c`

</details>

## ⚠️ 已知限制

- 🔓 **局域网直连是明文 HTTP**：同一 Wi-Fi 下可被嗅探令牌；公共网络请用 Tailscale 或受信网络
- 🧩 本机专有模块（朗读 TTS、千问 / WorkBuddy 额度面板）**不随包发布**，缺失时入口自动隐藏
- 🤖 全新电脑首次配对时，私网内可免码（配对完成后必须用码）；公共环境首次打开请注意
- 📱 APK 与官方包互斥，升级前先卸载

---

<div align="center">
<sub>非官方增强版（fork），基于 <a href="https://github.com/huajikano/dsh-PEC">dsh-PEC</a> v2.0.6（MIT）· 与上游作者无关 · 问题请提 <a href="https://github.com/gc233402-blip/dsh-pec-cg/issues">Issues</a></sub><br>
<sub><a href="https://github.com/gc233402-blip/dsh-pec-cg/blob/main/LICENSE">LICENSE</a> · <a href="https://github.com/gc233402-blip/dsh-pec-cg/blob/main/THIRD-PARTY-NOTICES.md">THIRD-PARTY-NOTICES</a></sub>
</div>