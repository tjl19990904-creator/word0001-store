# 足球协会经营游戏 · 功能设计与 Kkiapay 收款集成说明

## 一、游戏玩法与成长规则

### 1.1 核心循环
玩家无需注册即可进入（浏览器匿名令牌），经营一支 11 人球队：
查看阵容 → 充值训练 → 球员能力上升 → 模拟比赛验证实力。

### 1.2 充值金额 → 球员属性提升（对应规则与成长曲线）

球员有 6 项属性：射门、传球、盘带、防守、体力、速度（0–99）。
每项属性最终值 = `min(99, round(基础值 + 位置加成 + 成长点数))`

成长点数由**累计充值美元**按分段累进计算（边际递减）：

| 累计充值区间 (USD) | 每 $1 提升每项属性 | 区间满时累计加成 |
|---|---|---|
| $0 – $50 | +0.12 | +6.0 |
| $50 – $200 | +0.06 | +15.0 |
| $200 – $500 | +0.03 | +24.0 |
| $500 – $1000 | +0.015 | +31.5 |
| $1000 以上 | +0.008 | 长尾，极缓逼近 99 |

公式：`growthPoints(A) = Σ 各区间金额 × 区间系数`

示例（球队综合评分）：
- $0 → 48
- $10 → 49
- $50 → 54
- $100 → 57
- $200 → 63
- $500 → 72
- $1000 → 80
- $5000 → 97

**关键性质**：能力是累计充值的纯函数（无状态），充值到账后自动变强；重复到账不会重复加成；换设备凭匿名令牌恢复同一累计充值。

### 1.3 比赛模拟
`strength = clamp(50 + (我方综合 − 对手综合) × 0.9, 1, 99)`，进球数由 strength 加随机波动得出。对手分本地(42)/地区(58)/国家(74)/洲际(90)四档。

---

## 二、四语言支持

`zh-CN`（简体中文）、`en`（English）、`fr`（Français）、`fon`（Fon Bénin）。
- 词条：`locales/<locale>.json` 的 `football` 段
- 切换：页面顶部语言链接 `/football`、`/zh/football`、`/fr/football`、`/fon/football`，i18n 中间件自动剥离前缀并写入 cookie 记忆

---

## 三、支付渠道：Kkiapay（默认首选）+ 预留扩展

### 3.1 三段环境配置差异

| 项 | 开发 (local) | 测试 (sandbox) | 生产 (live) |
|---|---|---|---|
| `KKIAPAY_MODE` | sandbox | sandbox | live |
| widget `sandbox` | true | true | false |
| API Key | Kkiapay 后台测试密钥 | 测试密钥 | 生产密钥 |
| 交易 | 虚拟，不触及真实资金 | 虚拟 | 真实资金 |
| 测试手机号 | — | 贝宁 MTN `22961000000` 成功 / `22961000001` 处理错误 / `22961000002` 余额不足 / `22961000003` 拒付 | 真实手机号 |
| 测试卡 | — | `4456 5300 0000 1096` 成功；`5258 5891 3014 9016` 拒付 | 真实卡 |

生产切换只需把 `KKIAPAY_MODE=live` 并替换为生产密钥，代码不变。

### 3.2 密钥安全存放

**绝不入库、绝不进前端代码、绝不写日志。**

- 前端公开密钥（public key）：可配置在支付账户表，`51ab34fd363e6c3fd543698e38b3c91d0cf81f36`
- 服务端敏感项全部走环境变量（Render Dashboard → Environment）：

| 变量 | 用途 | 是否必需 |
|---|---|---|
| `KKIAPAY_PUBLIC_KEY` | 覆盖前端公钥（可选） | 否 |
| `KKIAPAY_PRIVATE_KEY` | 服务端 `k.verify()` 复核 | 强烈建议 |
| `KKIAPAY_SECRET_KEY` | 服务端 SDK 初始化 | 强烈建议 |
| `KKIAPAY_WEBHOOK_SECRET` | 校验 `x-kkiapay-secret` 头 | 必需 |
| `KKIAPAY_MODE` | sandbox / live | 否（默认 live） |

私钥/密钥只存在于服务端进程内存；数据库只存公钥和非敏感的 webhook 路径。

### 3.3 支付流程实现

1. **发起支付**：`POST /football/recharge` 校验金额（最低 $5）→ 按 `1 USD = 600 XOF` 换算 → 创建 `pending` 订单（`order_type=recharge`，`payment_method=kkiapay`，`partnerId=订单号`）→ 返回 widget 参数。
2. **页面内支付**：前端调用官方 `openKkiapayWidget({amount, key, sandbox, data, callback})`，Kkiapay 弹窗在页面内完成密码/OTP；监听 `addSuccessListener` / `addFailedListener`。
3. **回调校验**：`POST /payment/kkiapay/webhook`
   - 比对 `x-kkiapay-secret` 头与 `KKIAPAY_WEBHOOK_SECRET`（定时比较，防时序攻击）→ 不符 401
   - `transaction.success`：若私钥齐备，用 `@kkiapay-org/nodejs-sdk` 的 `k.verify(transactionId)` 二次复核交易状态为 `SUCCESS` 才入账；未配置私钥时按已验签的 webhook 事件入账（降级但仍有 webhook secret 保护）
   - `transaction.failed` / `isPaymentSucces=false`：标记失败并记录 failureCode/Message
   - 始终返回 2xx（Kkiapay 才停止重试，最多重试 5 次）
4. **订单状态同步与到账**：成功后 `db.update` 订单为 paid → `creditRechargeOrder()` 幂等到账（以 `recharge_credited_at` 防重）→ 更新玩家 `coins` 与 `total_recharged` → 球员能力按累计充值自动重算。
5. **前端状态**：每 4 秒轮询 `/football/recharge/status`，到账即刷新阵容并提示；成功/失败/取消分别给出不同文案。

### 3.4 预留其他支付方式
页面支付区含「其他方式（预留）」按钮（默认禁用），后端支付账户表已支持 GOESPAY / ZaloPay / Stripe / PayPal / USDT 等多种类型，后续接入只需新增渠道模块与对应 webhook。

---

## 四、上线前验证清单

- [ ] Render 环境变量已配置 `KKIAPAY_WEBHOOK_SECRET`（必需）、`KKIAPAY_PRIVATE_KEY`/`KKIAPAY_SECRET_KEY`（建议）、`KKIAPAY_MODE=live`
- [ ] Kkiapay 后台 Webhook URL 设为 `https://word0001.com/payment/kkiapay/webhook`，事件勾选 `transaction.success` 与 `transaction.failed`，secret hash 与环境变量一致
- [ ] Kkiapay 后台用「测试 Webhook」按钮确认能收到 2xx
- [ ] Sandbox 全流程：$5 成功支付 → 订单 paid → 球员能力上升 → 刷新后保持；失败手机号 → 订单 failed 不到账
- [ ] 重复提交同一 requestId 只产生一笔订单；重复 webhook 不重复加属性
- [ ] 四语言切换正常，`/zh/football` 等路径 cookie 记忆生效
- [ ] 匿名令牌跨会话恢复：换标签页/重启后累计充值与球员能力不变
- [ ] 生产公钥与沙盒公钥不同，且生产 URL 用的是 live 密钥

## 五、常见问题排查

| 现象 | 原因与处理 |
|---|---|
| 支付后球员没变强 | 检查 webhook 是否收到（Kkiapay 后台日志）；签名 secret 是否一致；订单 `partnerId` 是否为 `FB-` 开头 |
| webhook 一直重试 | 必须返回 2xx；检查路由是否 404、是否被 CSRF/中间件拦截 |
| `k.verify` 失败 | 私钥/密钥错误或环境不匹配（sandbox 密钥验 live 交易）；缺 SDK 时降级为事件信任 |
| 金额对不上 | 确认换算 1 USD = 600 XOF；Kkiapay 金额单位为 XOF 整数 |
| 401 invalid signature | `x-kkiapay-secret` 头与 `KKIAPAY_WEBHOOK_SECRET` 不一致（注意后台 secret hash 与密钥是两回事） |
| 页面 widget 不弹出 | `cdn.kkiapay.me/k.js` 是否被拦截；公钥是否正确；检查浏览器控制台 |
| 语言切换后 URL 变化但内容没变 | 清 cookie 重试；确认 `locales/<locale>.json` 的 football 段存在 |
