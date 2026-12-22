# @zero/agent-config — Agent 角色与配置定义

## 职责

提供 Agent 角色的**可序列化数据结构**及其解析/序列化工具。所有配置文件型 Markdown（AGENT.md / SKILL.md / rule.md / command.md）的 frontmatter 解析逻辑统一收敛于此包，避免跨包重复实现。

## 接口与类型

### AgentRole（gent-role.ts）

一个 Agent 的所有可序列化属性（frontmatter + persona）：

| 字段 | 类型 | 说明 |
|------|------|------|
| 
ame | string | 唯一标识，如 ceo / 
esearcher |
| displayName | string | 展示名 |
| description | string | 一句话职责（用于 CEO 决策派给谁） |
| persona | string | 人设正文（AGENT.md 的 body） |
| 	ools | string[] | 工具白名单 |
| skills | string[] | 引用的 skill 名 |
| 
ules | string[] | 引用的 rule 名 |
| commands | string[] | 可调用的 command 名 |
| canDelegate | oolean | 是否拥有 delegate/ask_agent 工具 |
| canBeDelegated | oolean | 是否允许被派活 |
| canHandoff | string[] | 允许 handoff 的目标角色列表 |
| canAskUser | oolean | 是否允许向用户弹结构化选项卡片 |
| order | 
umber | 前端 tab 排序 |
| uiltin | oolean | 内置（不可删）/ 自定义 |
| provider | "anthropic" \| "openai" | 运行该角色的内核 |
| maxRounds | 
umber | 单 agent 最大循环轮数 |
| 	imeoutMs | 
umber | 单 agent 超时 ms |
| source | string | 来源目录绝对路径 |

### Skill（skill.ts）

技能定义，包含 
ame、description、ody（工作流说明）、
eferences（引用文档列表）、iles（文件树）、source（目录路径）、uiltin 标识。

### Rule（
ule.ts）

规则定义，包含 
ame、description、lwaysApply（是否始终注入 system）、globs（路径匹配触发）、ody、uiltin、source。

### Command（command.ts）

命令定义，包含 
ame、	rigger（如 /xxx）、description、ody、uiltin、source。

### 解析工具

- **parseFile(raw)** — 解析 frontmatter + content（基于 gray-matter）
- **serializeFile(frontmatter, content)** — 序列化为 ---\n...\n---\n\n... 格式
- **parseAgentFromRaw(raw, opts)** — 从 AGENT.md 原文解析出 AgentRole
- **	oStringArray(v)** — 将各种形态的 frontmatter 字段归一化为 string[]
- **isValidAgentName(name)** — 校验 Agent 名合法性

## 依赖

- @zero/agent-types — 共享类型
- gray-matter — frontmatter 解析
- yaml — frontmatter 序列化
