# @zero/agent-tools — 通用工具集合 + Provider 抽象层

## 职责

提供 LLM Agent 可调用的**通用工具集合**，以及**工具来源（Provider）的抽象层**。接口与实现分离：ToolProvider 接口定义在 provider.ts，各 provider 各自实现，通过 ProviderRegistry 统一注册和查找。

包内不读项目 config / process.env，所有外部凭据通过工厂参数注入。

## 核心架构

### ToolProvider 接口（provider.ts）

| 方法 | 说明 |
|------|------|
| id: string | Provider 唯一标识 |
| list() | 列出本 provider 全部工具元信息（不构造实例） |
| build(name, ctx) | 按 name 构造 Tool 实例（不认识返回 null） |
| 
eload() | 可选热重载 |

### ProviderRegistry（
egistry.ts）

集中管理所有 ToolProvider，按注册顺序遍历查找：

| 方法 | 说明 |
|------|------|
| 
egister(provider) | 注册 provider |
| build(name, ctx) | 按 name 构造工具实例 |
| listAll() | 全部工具元信息 |
| listKnownToolNames() | 全部工具名（去重） |
| 
eloadAll() | 热重载所有支持 reload 的 provider |
| getProvider(id) | 按 id 取 provider |

## 内置 Provider

### BuiltinProvider（providers/builtin.ts）

共享包内置工具，与 Zero 业务解耦。通过 BuiltinProviderOptions 注入外部依赖。

| 工具名 | 说明 |
|--------|------|
| file_read | 读取文件 |
| file_write | 写入文件 |
| file_edit | 编辑文件 |
| list_directory | 列出目录 |
| grep | 搜索文件内容（正则） |
| glob | 按文件名模式查找 |
| 	odo_write | 任务清单管理 |
| github_search | 搜索 GitHub 仓库 |
| web_search | Web 搜索（DuckDuckGo / SearXNG） |
| shell_exec | 执行进程命令 |
| 
ead_reference | 读取 skill 引用文档 |
| browser_read | 读取网页正文 |
| browser_tabs | 浏览器标签管理 |
| browser_navigate | 浏览器导航 |
| browser_eval | 浏览器执行脚本 |
| browser_act | 浏览器操作（点击/输入） |
| browser_screenshot | 浏览器截图 |
| browser_run_batch | 浏览器批量操作 |

### CliProvider（providers/cli.ts）

扫描 config/tools/*.yaml，每 yaml 生成一个 spawn-based 工具。

- 始终走 child_process.spawn argv 形式（shell:false）
- argsTemplate 用 {{var}} 占位替换
- 支持 sandbox 审批（SandboxGate）
- 支持超时 / idle timeout

## 工具实现文件

| 目录/文件 | 说明 |
|-----------|------|
| 	ools/file.ts | 文件读写编辑工具 |
| 	ools/shell.ts | shell 执行工具 |
| 	ools/search.ts | grep/glob 搜索工具 |
| 	ools/todo.ts | 任务清单工具 |
| 	ools/github.ts | GitHub 搜索工具 |
| 	ools/web.ts | Web 搜索工具 |
| 	ools/web-search-engine.ts | Web 搜索引擎实现 |
| 	ools/reference.ts | 引用文档读取工具 |
| 	ools/browser-read.ts | 浏览器阅读工具 |
| 	ools/browser-automation.ts | 浏览器自动化工具 |
| 	ools/browser-batch.ts | 浏览器批量操作工具 |
| 	ools/descriptors.ts | 工具描述符常量 |
| 	ools/shell-routing.ts | shell 路由前缀/描述 |

## 共享模块

| 模块 | 说明 |
|------|------|
| browser/fetch-backend.ts | Fetch 后端浏览器服务 |
| browser/login-heuristic.ts | 登录页启发式识别 |
| browser/types.ts | 浏览器相关类型 |
| browser/fixtures.ts | 浏览器测试 Fixtures |
| shared/run-process.ts | 进程管理（超时/idle/输出上限） |
| shared/ripgrep-resolve.ts | ripgrep 二进制路径解析 |
| shared/url-guard.ts | URL 安全校验 |
| shared/logger.ts | 日志工具 |
| shared/metrics.ts | 工具调用指标收集 |
| shared/retry.ts | 重试工具 |
| shared/dns-cache.ts | DNS 缓存 |
| shared/token-truncate.ts | 智能截断 |
| shared/search-fallback.ts | 搜索 fallback |
| shell/bash-exec.ts | Bash 执行器 |
| shell/powershell-exec.ts | PowerShell 执行器 |
| shell/run-helpers.ts | Shell 运行辅助 |
| shell/path-augmentor.ts | 路径增强 |
| shell/types.ts | Shell 类型 |
| platform.ts | 平台检测（windows/wsl/linux） |

## 依赖

- @zero/agent-types — Tool / ToolResult / SandboxGate 等类型
- @mozilla/readability — 网页正文提取
- @octokit/rest — GitHub API
- @vscode/ripgrep — ripgrep 搜索
- linkedom — 轻量 DOM 解析
- yaml — YAML 解析

## 决策记录

- **github_search 保留独立工具**（agent-connectors-impl 已关闭决策）：无状态单次查询，无账户/增量游标/webhook 语义，token 已 keyRef 化（`tool.github.token`），不迁移为连接器后端。`@zero/agent-connectors` 的 GitHub 连接器是另一物种（repo/issue/PR 事件同步，有游标有账户），两者并存不冲突。