# 测试

可复现的安全/发布测试。除特别说明外都只在本机临时实例上运行（临时 `DSH_HOME`、随机端口），
不会碰真实配对状态；产物只写仓库内 `.tmp/`（gitignored）。

```bash
node tests/attack/fuzz-http.mjs        # HTTP/API 攻击面 fuzz
node tests/attack/attack.mjs           # 攻击回归
node tests/attack/browser-poc.mjs      # 无头 Chrome 跨源/DNS rebinding PoC
node tests/attack/plaintext-relay.mjs  # 明文嗅探 + 令牌重放
node tests/attack/apk-static.mjs <apk> # APK 静态检查（需 aapt）
node tests/security/test-gateway-http.mjs
node tests/security/adv-security.mjs
node tests/portable/test-optional-modules.mjs
node tests/web/composer-input.test.mjs # 手机端输入不被打断（需 Chrome）
node tests/release/smoke-package.mjs   # 发布包冒烟
bash tests/device/p2-pair.sh           # 真机配对（需 adb + 手机）
```

# 2.1.1 新增
node tests/security/first-pair-default.mjs   # 首次配对默认必须用配对码
node tests/web/approval-resume.test.mjs      # 后台/重连后授权提示恢复（需 Chrome）

node tests/release/identity.test.mjs    # 发布身份一致性（客户端注册 id / 根 package.json / 授权声明）
