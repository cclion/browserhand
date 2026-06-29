# 开发者集成指南

使用 BrowserHand 构建你自己的浏览器自动化 Agent。本文档涵盖本地开发和云端部署。

## 架构概览

```text
你的 Agent / 平台
    ↓  HTTP POST /command（云端模式需要 API Key）
BrowserHand Relay
    ↓  WebSocket（多用户模式按 userId 路由）
Chrome Extension（在用户浏览器中）
    ↓  Chrome DevTools Protocol
用户的真实浏览器（已登录、Cookie 完整）
```

## 本地开发

在你自己的机器上构建和测试 Agent。

### 1. 启动 Relay

```bash
cd relay && npm install && npx tsx index.ts
```

Relay 启动在 `127.0.0.1:29981`，单用户模式，无需鉴权。

### 2. 加载 Chrome 插件

> `chrome://extensions` → 打开开发者模式 → 加载已解压的扩展程序 → 选择 `extension/`

### 3. 发送指令

所有指令通过 `POST /command` 发送，格式为 `{"action": "<名称>", "params": {...}}`。

```bash
curl -X POST http://127.0.0.1:29981/command \
  -H "Content-Type: application/json" \
  -d '{"action": "navigate", "params": {"url": "https://example.com"}}'
```

响应：

```json
{
  "v": "1.1",
  "id": "cmd-1711700000-abc123",
  "success": true,
  "data": {
    "pageTitle": "Example Domain",
    "pageUrl": "https://example.com",
    "tabId": 42
  }
}
```

### 4. 典型 Agent 流程

```python
import requests

RELAY = "http://127.0.0.1:29981/command"

def cmd(action, **params):
    r = requests.post(RELAY, json={"action": action, "params": params})
    return r.json()

# 1. 导航到目标页面
cmd("navigate", url="https://twitter.com")

# 2. 提取所有可交互元素
result = cmd("extract")
elements = result["data"]["elements"]
# 每个元素: {"index": 0, "tag": "a", "text": "Home", "type": "link", "rect": {...}}

# 3. 找到目标元素并点击
for el in elements:
    if "compose" in el["text"].lower():
        cmd("click", index=el["index"])
        break

# 4. 输入内容
result = cmd("extract")  # 页面变化后重新提取
for el in result["data"]["elements"]:
    if el["type"] == "textarea":
        cmd("type", index=el["index"], text="Hello from my agent!")
        break

# 5. 截图验证
cmd("screenshot")
```

## 云端部署

将 BrowserHand 作为平台的一部分部署到云端，服务多个用户。

### 环境变量

| 变量                   | 默认值        | 说明                                          |
| ---------------------- | ------------- | --------------------------------------------- |
| `BROWSERHAND_HOST`     | `127.0.0.1`   | 监听地址，云端用 `0.0.0.0`                    |
| `BROWSERHAND_PORT`     | `29981`        | 监听端口                                      |
| `BROWSERHAND_MODE`     | 空（单用户）   | 设为 `multi` 开启多用户连接池                  |
| `BROWSERHAND_API_KEY`  | 空（不校验）   | 设置后 `/command` 需要 `Authorization: Bearer` |
| `BROWSERHAND_TOKEN`    | 随机生成       | 手动 token，用于 WebSocket 连接和 `/debug`     |
| `BROWSERHAND_REQUIRE_AUTH` | 空（关闭） | 设为 `1` 时，即使本地模式 `/command` 也要求 `Authorization: Bearer <手动 Token>` |
| `BROWSERHAND_EXTENSION_ID` | 空（不限） | 钉死允许通过 WebSocket 连接的扩展 id（Origin 精确匹配 `chrome-extension://<32 位 id>`） |

### 以云端模式启动

```bash
BROWSERHAND_HOST=0.0.0.0 \
BROWSERHAND_API_KEY=your-secret-api-key \
BROWSERHAND_MODE=multi \
BROWSERHAND_TOKEN=your-extension-token \
npx tsx index.ts
```

### 用户插件连接

每个用户安装 BrowserHand Chrome 插件。有两种认证方式：

#### 方式 A：自动从 Cookie 读取 Token（推荐）

用户登录你的平台后，插件自动从 Cookie 中读取认证 Token。用户零配置。

你的平台在登录时设置 Cookie：

```javascript
// 你的平台登录处理
res.cookie("auth_token", jwt, { domain: "your-platform.com", httpOnly: false });
```

插件预配置（或用户配置一次）：

- **Relay URL**: `ws://your-server.com:29981`
- **Token Cookie URL**: `https://your-platform.com`
- **Token Cookie Name**: `auth_token`
- **User ID**: `user_123`（或在 Relay 侧从 token 中自动解析）

插件读取 Cookie，提取 Token，自动连接：`ws://your-server.com:29981?token=<jwt>&userId=user_123`

用户只需要登录平台就能用，不需要复制粘贴任何 Token。

#### 方式 B：手动输入 Token

对于简单场景，用户直接在插件弹窗中粘贴 Token：

- **Relay URL**: `ws://your-server.com:29981`
- **Token**: `your-extension-token`

云端配置在插件弹窗中默认折叠在"Cloud / Platform Settings"下。

#### 方式 C：自定义插件

插件源码完全开放，你可以 fork 后按自己平台的需求修改：

- 写死 Relay URL 和 Cookie 配置，用户无需任何设置
- 替换品牌（图标、弹窗 UI）
- 从你的平台登录态中自动填入 `userId`
- 以你自己的品牌发布到 Chrome Web Store

参考 `extension/background.js` —— `resolveToken()` 和 `connect()` 是鉴权自定义的入口。

### Agent 发送指令

你的 Agent 发送指令时带上 `userId`，指定控制哪个用户的浏览器：

```python
import requests

RELAY = "https://your-server.com:29981/command"
API_KEY = "your-secret-api-key"

def cmd(user_id, action, **params):
    r = requests.post(RELAY,
        headers={"Authorization": f"Bearer {API_KEY}"},
        json={"action": action, "params": params, "userId": user_id})
    return r.json()

# 控制 user_123 的浏览器
cmd("user_123", "navigate", url="https://twitter.com")
cmd("user_123", "extract")
cmd("user_123", "click", index=5)
```

### 多用户架构

```text
用户 A 的浏览器                     你的服务器
  Extension ──WebSocket──→  Relay (userId: user_a)
                               ↑
用户 B 的浏览器               │  POST /command {"userId":"user_a"}
  Extension ──WebSocket──→  Relay (userId: user_b)
                               ↑
                            你的 Agent
                               │  POST /command {"userId":"user_b"}
```

### 查看连接状态

```bash
# 单用户模式
curl http://localhost:29981/status
# {"connected": true}

# 多用户模式
curl http://your-server.com:29981/status
# {"connected": true, "users": ["user_a", "user_b"]}
```

### 调试端点（Debug）

Relay 保留最近 100 条命令的滚动日志，可通过 token 鉴权的 `/debug` 端点获取（使用启动时打印的 Manual Token，或 `BROWSERHAND_TOKEN`）：

```bash
curl "http://127.0.0.1:29981/debug?token=<手动 Token>"
# 或：curl -H "Authorization: Bearer <手动 Token>" http://127.0.0.1:29981/debug
```

返回最近命令日志、当前模式、pending 请求数与连接状态（多用户模式含 users 列表）。未携带有效 token 返回 `401 Unauthorized`。

## MCP 集成

如果你的 Agent 框架支持 MCP（Model Context Protocol），可以使用 BrowserHand MCP Server 代替 HTTP。

```json
{
  "mcpServers": {
    "browserhand": {
      "command": "npx",
      "args": ["browserhand-mcp"]
    }
  }
}
```

MCP Server 会自动启动 Relay，并将全部 25 个 Action 注册为 MCP Tool。你的 LLM Agent 可以自动发现并调用。

## 全部 25 个 Action

### 核心

| Action       | 功能                             | 参数                    |
| ------------ | -------------------------------- | ----------------------- |
| `navigate`   | 打开 URL                         | `url`, `groupLabel?`    |
| `extract`    | 获取页面所有可交互元素           | —                       |
| `click`      | 按编号点击元素                   | `index`                 |
| `type`       | 在元素中输入文字                 | `index`, `text`         |
| `scroll`     | 滚动页面                         | `direction` (up/down)   |
| `screenshot` | 截取可视区域（返回 base64 JPEG） | —                       |
| `wait`       | 等待 N 秒                       | `seconds?`              |

### 导航

| Action      | 功能       | 参数                                             |
| ----------- | ---------- | ------------------------------------------------ |
| `goback`    | 浏览器后退 | —                                                |
| `goforward` | 浏览器前进 | —                                                |
| `refresh`   | 刷新页面   | —                                                |
| `tab`       | 标签页管理 | `tabAction` (list/switch/close/create), `tabId?`, `url?` |

### 交互

| Action     | 功能           | 参数                                     |
| ---------- | -------------- | ---------------------------------------- |
| `select`   | 选择下拉框选项 | `index`, `value`                         |
| `hover`    | 鼠标悬停       | `index`                                  |
| `keypress` | 按键组合       | `key`, `modifiers?` (alt/ctrl/meta/shift)|
| `clear`    | 清空输入框     | `index`                                  |
| `upload`   | 上传文件       | `index`, `filePath`                      |
| `dialog`   | 处理弹窗       | `dialogAction` (accept/dismiss), `dialogText?` |

### 数据

| Action    | 功能                       | 参数                                              |
| --------- | -------------------------- | ------------------------------------------------- |
| `gettext` | 提取页面文本（最多 10k 字）| —                                                 |
| `exec`    | 执行 JavaScript            | `script`                                          |
| `cookie`  | 读写删除 Cookie            | `cookieAction` (get/set/delete), `cookieName`, `cookieValue?` |
| `network` | 监控网络请求               | `networkAction` (start/stop/get)                  |

### 截图

| Action           | 功能                     | 参数                  |
| ---------------- | ------------------------ | --------------------- |
| `fullscreenshot` | 整页截图                 | `format?` (png/jpeg)  |
| `pdf`            | 导出 PDF（返回 base64）  | —                     |

### 滚动与等待

| Action     | 功能                 | 参数                                   |
| ---------- | -------------------- | -------------------------------------- |
| `scrollto` | 滚动到指定元素       | `index`                                |
| `waitfor`  | 等待 CSS 选择器出现  | `selector`, `timeout?`（毫秒，默认 10000） |

## 响应格式

所有响应遵循统一结构：

```json
{
  "v": "1.1",
  "id": "cmd-...",
  "success": true,
  "data": {
    "pageTitle": "...",
    "pageUrl": "...",
    "tabId": 42,
    "elements": [],
    "screenshot": "data:image/jpeg;base64,...",
    "error": "..."
  }
}
```

- `success: true` — 指令执行成功，查看 `data` 获取结果
- `success: false` — 指令执行失败，查看 `data.error` 获取原因
- `data.error: "sensitive_page"` — 操作被安全策略拦截

## 安全注意事项

- **敏感页面** 通过统一的单一拦截门对每个操作页面的 Action 默认拦截：银行网站（PayPal、Chase、HSBC...）、密码管理器（1Password、Bitwarden、LastPass...）、敏感路径（/login、/signin、/password、/payment、/checkout、/billing、/account/security）；仅 navigate、wait、tab 例外
- **Tab 分组**：在 navigate/tab 的参数中传 `groupLabel` 可将 Agent 操作的标签页可视化分组
- **云端模式**：务必设置 `BROWSERHAND_API_KEY` 防止未授权访问
- **TLS**：生产环境中，在 Relay 前面加反向代理（nginx / Caddy）做 TLS 终结
- **本地请求守卫**（即使本地模式也对 `/command` 生效）：`Host` 头必须是 loopback 名（127.0.0.1 / localhost / ::1），否则返回 403（防 DNS rebinding）；跨站浏览器 `Origin` 返回 403；请求体必须是 `Content-Type: application/json`，否则返回 415（防 CORS 简单请求 CSRF 绕过）。curl、MCP server 等非浏览器客户端只要带 `application/json` 即不受影响。
- **本地可选鉴权**：设置 `BROWSERHAND_REQUIRE_AUTH=1`，即使本地模式 `/command` 也要求 `Authorization: Bearer <手动 Token>`（使用启动时打印的 Manual Token）。
