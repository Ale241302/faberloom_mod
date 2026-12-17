# FaberLoom para Claude Code

[English](README.md) | 中文

同一产品的另一端：一个 Claude Code **mod**，可识别 Space 文件夹并报告 FaberLoom 在其中投影的内容。

## 功能

插件带来**目录**，产品与 OpenCode 合计 145 个 agents 和 293 个 skills，并将其安装到你自己的 Claude：`~/.claude/agents` 和 `~/.claude/skills`，成为没有插件前缀的原生 agents 和 skills。首次会话会按目录版本自动安装一次；`/faberloom-install` 可随时重复安装。已有内容不会被覆盖，因此你的编辑会保留。

生成器从产品目录（`agents-shared/`、`skills-shared/`）和 OpenCode 目录（`~/.config/opencode`）转换这些定义，因此不需要第二份文本：

```bash
pnpm exec tsx scripts/build-claude-mod.ts
```

此外，FaberLoom 会将每个 Space 或 Workspace 的投影写入其自身文件夹：

| 文件 | 内容 |
|---|---|
| `CLAUDE.md` | 作用域说明及其 agents、skills、工作流和规则 |
| `.claude/agents/<slug>.md` | 目录中每个 agent 对应的一个子 agent |
| `.claude/skills/<nombre>/SKILL.md` | 目录中的 skills |
| `.faberloom/harness.json` | 清单，记录写入内容和时间 |

Claude Code 已自行加载前三项：agents 显示为子 agents，skills 显示为 skills。mod 添加文件夹本身无法展示的功能：

| 命令 | 功能 |
|---|---|
| **状态行** | 提示符下方：`FaberLoom · <Space> · N agentes · N skills · N flujos · N memoria`，每轮结束时更新 |
| `/faberloom` | 作用域报告：标题、投影日期、agents、skills、工作流、例程、记忆和上下文 |
| `/agentes` | Space 的每个 agent 及其定义路径 |
| `/faberloom-skills` | Space 的每个 skill 及其 `SKILL.md` |
| `/memoria` | 打开授权投影的本地查看器，不加载数据源，也不写入产品 |
| `/workspaces` | Space 树，每项包含对应 Workspace 的文件夹和对话，末尾列出没有 Space 对应的 Workspaces。读取 `storages/faberloom_spaces.json` 和 `storages/workspace.json` |
| `/mesa` | 从产品 storage（`<DSH_HOME>/storages/faberloom_board.json`）读取的 Mesa **实际队列**：未决项、严重性、状态、Space 和到期时间。storage 不存在时回退到投影 |
| `/mwt` | 登录控制台并保存每家公司一个 DeviceToken；`/mwt <clave>` 选择当前公司 |
| `/faberloom-install` | 将目录重新安装到 `~/.claude` |

`/skills` 已存在于 Claude Code，因此 Space 列表使用 `/faberloom-skills`。

## 本地记忆查看器

`/memoria` 执行 `viewer/open.mjs`，先验证清单和 SHA-256，再通过系统的本地机制打开 `viewer/session-index-viewer.html`。HTML 与 R4-W3 资源完全相同，只有在用户选择本地文件夹或 ZIP 后才加载投影。

发布的命令仅授权无参数的固定调用。`--open-with` 仅保留给 `/memoria` 之外的直接 QA。子进程接收经过清理的环境，移除名称包含 `KEY`、`SECRET`、`TOKEN` 或 `PASSWORD` 的变量（不区分大小写），并使用 `shell: false` 创建。

候选包在 `viewer/manifest.json` 中声明 `modVersion` `0.2.4-r4w4.0` 和 `viewerSha256` `48e3b37570b68e69c1c4b0b9326d0b85edfd2cda7d6a2d0f151fb395a0b51121`。此候选版本不会更改插件的 `0.2.4` 版本，也不表示已发布。

该命令不会写入核心、`CLAUDE.md`、storages 或旁路文件，也不会创建或激活提议。以后通过 MCP 提交的任何提议均不在此命令范围内，并需要独立约定。

## MCP 服务器

| 服务器 | 提供内容 | 凭据 |
|---|---|---|
| **SICOP**（`.mcp.json`） | 哥斯达黎加公共采购的 71 项工具：程序、报价、授标、合同、供应商、价格、制裁和序列 | 无，属于公共服务 |
| **MWT.ONE 公司级** | 控制台的 183 项工具：档案、客户、订单、形式发票、库存、付款、财务和邮件 | 控制台用户名和密码 |

SICOP 标识为 `plugin:faberloom:sicop`；工具名称为 `mcp__plugin_faberloom_sicop__<herramienta>`。首次查询前应加载 `sicop-contratacion-publica` skill，以确定每个数字的报告方式。

## MWT.ONE 公司级

mod 重复 DeepSeek Harness 插件使用的控制台流程：`POST /auth/login/` 和 `POST /onboarding/device-token`，为每家公司返回 `{key, name, token, mcp_url}`。每次调用都使用控制台指定的 endpoint，并携带 `Authorization: DeviceToken …`。

Claude Code 在插件配置对话框（`/plugin configure faberloom@faberloom`）中要求输入用户名和密码；密码标记为 `sensitive`，因此会加密保存，绝不会进入聊天或模型。

如果你更愿意使用文件，例如无界面会话，可将凭据放在只有你的账户可读取的文件中：

```json
// %USERPROFILE%\.faberloom\mwt.json
{ "usuario": "tu@correo", "password": "…", "consolaBase": "https://consola.mwt.one/api" }
```

然后执行 `/mwt` 连接，执行 `/mwt sondel-s-a` 选择公司，agent 使用 `mcp__faberloom__mwt` 并传入 `{ "name": "expediente_buscar", "input": { "proforma": "2487-2026" } }`。

令牌保存在插件 store（`~/.claude`）中，不在仓库中。

公司 endpoint 发布业务和控制台工具，而不是邮箱协议：FaberLoom 的 IMAP 邮件位于产品中，不能从这里读取。账户邮件使用控制台的 `correo_*` 工具（`correo_mensaje_listar`、`correo_mensaje_obtener`、`correo_envio_crear`）。

## 属于 FaberLoom 而非 mod 的功能

| 功能 | 操作位置 | Claude 如何查看 |
|---|---|---|
| **IMAP/SMTP 邮件** | FaberLoom → **Conexiones**，以及每封邮件上的浮动助手及其**草稿** | 产品邮箱不暴露给 mod。通过公司 MCP 的 `correo_mensaje_listar` 查询控制台邮件，通过 `correo_envio_crear` 回复 |
| **工作台** | FaberLoom → **Mesa de trabajo**：队列、严重性、审查和批准 | `/mesa` 读取实际队列 |
| **例程和工作流** | FaberLoom → **Rutinas** 和 **Flujos** | `/faberloom` 列出这些内容 |
| **记忆和上下文** | FaberLoom → **Memoria** 和 **Contexto** | `/faberloom` 统计条目，内容通过投影传递 |
| **Agents 和 skills** | FaberLoom → **Agentes** 和 **Skills** | 作为原生组件安装到 `~/.claude` |

## 要求

- Claude Code **2.1.287 或更高版本**（mods 从该版本开始提供；桌面应用从 2.1.286 开始提供）。
- 打开的文件夹必须属于 FaberLoom 的 Space 或 Workspace。不属于时，`/faberloom` 会明确说明，不会编造。
- `/memoria` 需要 `PATH` 中的 `node` 和系统的本地打开机制。QA 通过 `--open-with` 测量 Chromium；各系统的默认处理程序尚未测量。

## 安装

从 GitHub marketplace：

```bash
claude plugin marketplace add Ale241302/faberloom_mod
claude plugin install faberloom@faberloom
```

仅用于单次会话，不安装：

```bash
git clone https://github.com/Ale241302/faberloom_mod
claude --plugin-dir ./faberloom_mod/faberloom
```

检查是否加载：`claude plugin list` 应显示 `faberloom@faberloom · enabled`，或者在 `/plugin` 的 **Installed** 标签页显示 `1 mod active · faberloom`。

更新：`claude plugin update faberloom@faberloom`。

## 不执行的操作

- 不写入产品：读取 storage 和投影，并调用当前公司的 MCP。
- 不提供模型或密钥：推理由你的 Claude 账户付费。
- 不替代 FaberLoom 界面：只绘制状态行并响应命令。

## 测试

```powershell
claude plugin test claude-marketplace/faberloom
node --test claude-marketplace/faberloom/tests/memoria.test.mjs
corepack pnpm --dir apps/web exec playwright test --config=../../docs/scratch/faberloom-daily-work/memoria-unica/fixtures/claude-mod/playwright.config.mjs --reporter=line
```

测试涵盖清单读取器、Workspace 树、Mesa 队列、状态行、记忆命令和资源、Chromium 实际打开、搜索 -> 证据 -> 续接、状态、XSS、键盘以及干净的控制台和网络。测试不需要会话、凭据或外部网络。

## 版本

`0.2.4`，目录 `0.2.1`，已针对 Claude Code 2.1.287 测试。mods 的事件和方法会随版本变化：如果组件停止加载，请查看 `.claude-plugin/types/claude-code/index.d.ts`，Claude Code 会为你的版本写入该文件。
