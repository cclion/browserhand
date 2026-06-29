[English](README.md) | [中文](README.zh-CN.md)

# BrowserHand

**给任何 AI Agent 一双真正的手。**

所有浏览器自动化工具都会启动一个**全新的空白浏览器** —— 没有登录态、没有 Cookie、没有插件。你的 Agent 需要重新登录所有网站，还要面对验证码和反爬检测。

BrowserHand 不一样：它操控的是**你正在使用的浏览器**。

## 为什么选 BrowserHand

|                    | BrowserHand            | Manus AI             | Playwright / Puppeteer | Browser MCP    |
| ------------------ | ---------------------- | -------------------- | ---------------------- | -------------- |
| 浏览器             | 你的真实浏览器         | 你的真实浏览器       | 全新空白浏览器         | 全新空白       |
| 登录状态           | 保留                   | 保留                 | 无                     | 无             |
| 反爬检测           | 更难被识别             | 更难被识别           | 经常被识别             | 经常被识别     |
| 开源               | 是（MIT）              | 否                   | 是                     | 是             |
| 可自部署           | 是                     | 否（仅 SaaS）        | 是                     | 是             |
| API 接入           | HTTP + JSON + MCP      | 无                   | 库 API                 | 仅 MCP         |
| 可构建自己的 Agent | 是                     | 否                   | 是                     | 是             |
| 框架绑定           | 无 —— curl 就能用      | Manus 平台           | Playwright SDK         | MCP 客户端     |

## 两种使用方式

### 普通用户 —— 个人浏览器自动化

安装 Chrome 插件，通过 MCP 连接，让 AI 直接控制你的浏览器。无需写代码。

**你可以做什么：**

- 让 Claude 帮你发推特、回复 mention、定时发 thread
- 自动化 LinkedIn 运营 —— 发文章、发连接请求
- 监控竞品网站变化
- 填表单、抓数据、截图 —— 全部用自然语言完成

**配置：**

1. 安装 [BrowserHand Chrome 插件](#快速开始)
2. 在 Claude Desktop / Claude Code 配置中添加：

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

3. 说一句 "打开 Twitter 发一条推文：Hello World" —— 搞定。

### Agent 开发者 —— 构建你自己的 Manus AI

你正在开发一个需要操作浏览器的 AI Agent？BrowserHand 赋予你的 Agent 和 Manus AI 同样的真实浏览器操控能力 —— 开源、完全可控、部署在你自己的平台上。

**你可以构建什么：**

- 社交媒体 Agent —— 自动在 Reddit、Twitter、LinkedIn 发帖和回复
- 客服 Agent —— 导航你的内部工具系统
- 监控服务 —— 检查页面变化并发出告警
- 任何需要操作网页但没有 API 的场景

**HTTP 集成：**

```python
import requests

def cmd(action, **params):
    return requests.post("http://127.0.0.1:29981/command",
        json={"action": action, "params": params}).json()

# 你的 Agent 逻辑决定做什么
cmd("navigate", url="https://twitter.com")
cmd("extract")       # 获取所有可交互元素
cmd("click", index=5)  # 点击"发推"按钮
cmd("type", index=8, text="Hello from my agent!")
cmd("click", index=12) # 点击"发布"
```

支持**任何语言**和**任何 Agent 框架** —— Mastra、LangChain、CrewAI、OpenAI Assistants，或你自己的框架。只需要 HTTP POST。同时支持 MCP 集成。

完整接入文档见 **[开发者集成指南](docs/integration.zh-CN.md)** —— 包含本地开发、云端部署（多用户）、全部 25 个 Action 和响应格式。

## 快速开始

### 1. 加载 Chrome 插件

> `chrome://extensions` → 打开开发者模式 → 加载已解压的扩展程序 → 选择 `extension/`

### 2. 启动 Relay（使用 MCP 则无需此步）

```bash
cd relay && npm install && npx tsx index.ts
```

### 3. 控制你的浏览器

```bash
curl -X POST http://127.0.0.1:29981/command \
  -H "Content-Type: application/json" \
  -d '{"action": "navigate", "params": {"url": "https://example.com"}}'
```

## 工作原理

```text
Claude Desktop / Cursor          你的代码 / Agent 框架
    ↓  MCP (stdio)                   ↓  HTTP POST /command
    ↓                                ↓
MCP Server (browserhand-mcp)     ────┤
    ↓  HTTP POST /command            ↓
         Relay Server（localhost:29981）
              ↓  WebSocket
         Chrome Extension
              ↓  Chrome DevTools Protocol
         你的浏览器（已登录、Cookie 完整）
```

两个入口，一个内核。MCP Server 把 MCP tool call 翻译成 HTTP。Relay 把 HTTP 桥接成 WebSocket。插件通过 Chrome Debugger API 执行指令。

## 安全

- **仅监听本地** —— Relay 绑定 `127.0.0.1`，外部网络不可访问
- **Origin 校验** —— WebSocket 要求来源精确匹配 `chrome-extension://<32 位扩展 id>`（松散前缀会被拒绝），可选用 `BROWSERHAND_EXTENSION_ID` 钉死具体扩展 id
- **敏感页面黑名单** —— 统一闸门默认拦截所有页面操作类 Action；除银行、密码管理器域名外，还会拒绝命中敏感路径（/login、/signin、/password、/payment、/checkout、/billing、/account/security）的页面
- **请求级防护（默认开启，零配置仍生效）** —— `/command` 校验 `Host` 头必须为 loopback（否则 403，防 DNS-rebinding）、拒绝跨站浏览器 `Origin`（无 Origin 的 curl/MCP 调用放行）、并要求 `Content-Type: application/json`（否则 415，防 CSRF）
- **本地可选鉴权** —— 设 `BROWSERHAND_REQUIRE_AUTH=1` 可让本地模式的 `/command` 也强制 `Authorization: Bearer <手动 Token>`
- **可视化透明** —— Agent 操作的标签页会被分组高亮

## 文档

- [开发者集成指南](docs/integration.zh-CN.md) —— 本地开发、云端部署、全部 25 个 Action、响应格式

## 开源协议

[MIT](LICENSE)
