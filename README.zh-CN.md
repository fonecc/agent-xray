# agent-xray

[![CI](https://img.shields.io/github/actions/workflow/status/fonecc/agent-xray/ci.yml?branch=main&label=CI)](https://github.com/fonecc/agent-xray/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@fonecc/agent-xray)](https://www.npmjs.com/package/@fonecc/agent-xray)
[![node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/fonecc/agent-xray/blob/main/LICENSE)

[English](https://github.com/fonecc/agent-xray/blob/main/README.md) · 简体中文

**agent-xray 是一款面向 Claude Code、Codex 和 Cursor 的本地上下文分析工具。** 在终端或面板中查看规则与 Skill 元数据的 Token 估值，定位重复指令。点选树图方块，就能预览排除后的变化。

默认只读 · 零依赖 · 无遥测 · 无需 API 密钥

在你的项目目录中运行以下命令即可打开本地面板，需要 Node.js 20 或更高版本。

```sh
npx @fonecc/agent-xray
```

**示例 · 网页结账项目**　模拟排除两个移动端发布 Skill，Claude Code 的上下文估值从 **1,246 降至 815 个 Token（−34.6%）**。没有修改文件。

![完整面板显示两个已选中的 Skill、一段重复指令和两份内容不同的 code-review](https://raw.githubusercontent.com/fonecc/agent-xray/main/assets/agent-xray-hero.png)

## 从这张图能看出什么？

- **一段指令重复。** 项目 `CLAUDE.md` 的五段指令中，有一段也写在个人配置里。对照报告中的两条路径，就能判断该保留哪一份。
- **两个 Skill 同名。** 两份 `code-review` 的内容不同。估算时，个人版本优先于项目版本。
- **估值为什么下降？** `ios-release` 和 `android-release` 的元数据合计约 431 个 Token。点选这两个方块只改变预览，上面两条诊断仍然保留。点 Reset 恢复原始估值。

<details>
<summary>查看同一次扫描中选中方块前的完整面板</summary>

![原始只读扫描，Claude Code 的上下文估值为 1,246 个 Token](https://raw.githubusercontent.com/fonecc/agent-xray/main/assets/agent-xray-before.png)

两张截图来自对演示配置的同一次只读扫描。MCP 条目仅作示例，未执行。进程匹配数量和 RSS 来自截图时的运行环境，已收起列表以保护隐私。

</details>

## 检查自己的项目

面板会同时检查个人配置和当前项目。要检查其他目录，运行 `npx @fonecc/agent-xray "/path/to/project"`，把路径换成你的项目目录。

运行 `npx @fonecc/agent-xray --summary` 查看终端摘要，或用 `--json` 输出结构化报告。`--no-open` 只打印面板私密链接。按 Ctrl+C 停止服务。

### Token 估值包含哪些内容？

**Turn-0** 估算首次提问前，规则正文（如 `CLAUDE.md` 和 `AGENTS.md`）及可见的 `SKILL.md` 元数据占用的 Token。**All tools** 展示最高的单项估值。Shared、Skill 正文、MCP 静态基准和实时工具目录各自独立。

切换标签可查看其他工具。点选方块可模拟排除整份规则文件或某个 Skill 的元数据。实际用量和计费取决于客户端。

## 隐私与限制

默认扫描在本机完成，不启动 MCP 程序。面板只监听 `127.0.0.1`，所有 API 请求都需要会话令牌。**请保管好启动链接。分享前先脱敏名称、路径、Skill 描述和进程信息。**

<details>
<summary>如何看待诊断、未完成的检查和估算结果</summary>

排除个人 Skill 后，同名项目 Skill 可能接替它，让估值上升。描述相似的 Skill 需要核对实际用途，例如 `backup` 和 `restore` 也会用到相同关键词。**Scan incomplete** 表示部分检查未完成。**Showing previous scan** 表示刷新失败，当前展示上次的结果。

| 来源 | 检查范围 |
| --- | --- |
| Claude Code | 个人和项目的 `.claude/CLAUDE.md`、`.claude/skills/`、`.claude/settings.json`，项目的 `CLAUDE.md`、`.mcp.json`、`.claude/settings.local.json`，以及 `~/.claude.json` 顶层和当前项目的条目。`skillOverrides` 优先级从高到低为项目本地、项目共享、个人。 |
| Codex | `$CODEX_HOME`（默认 `~/.codex`）下的规则、`skills/` 和静态 MCP 条目。`config.toml` 中的 `[[skills.config]]` 按名称或绝对文件路径匹配，以最后一条匹配为准。从 Git 根目录到工作区，逐层优先读取非空的 `AGENTS.override.md`，否则读取 `AGENTS.md`。 |
| Cursor | 个人和项目的 `.cursorrules`、`.cursor/rules/*.mdc` 和 `.cursor/mcp.json`。仅在文件头声明 `alwaysApply: true` 的 `.mdc` 规则计入估值。 |
| Shared | `~/.agents/skills/` 和项目目录链上的 `.agents/skills/`，独立于各客户端的停用设置。 |

停用或仅限手动调用的 Skill 计零，`name-only` 只计名称。无法确认可见性时，面板标注部分估算，相关 Skill 的模拟结果显示未知。

单个文本文件上限为 2 MiB。扫描器跳过符号链接指向的 Skill 目录，只支持部分 YAML 和 TOML 语法。静态检查无法确认 MCP 连通性或完整还原各客户端的加载决策。

[Token 估算](https://github.com/fonecc/agent-xray/blob/main/src/scanners/context.mjs)按字符加权。每个 MCP 服务的静态基准为 64 个 Token 加名称估值，`enabledTools` 中每项再加 8 个 Token 和工具名称估值。

进程按命令标记弱匹配。RSS 表示驻留内存，单凭 PPID 为 1 无法判断进程闲置。目录按修改时间超过 14 天筛选，内部仍可能有近期工作。大小按文件逻辑大小统计。面板不提供终止进程或清理目录的操作。进程检查和实时探测仅支持 macOS 与 Linux。

</details>

<details>
<summary>手动修改、备份和实时 MCP 探测的权限</summary>

- **手动修改**需要加上 `--allow-changes` 启动面板，再逐项确认。停用受支持的 Skill 会把 `SKILL.md` 改名为 `SKILL.md.disabled`。停用 JSON 中的 MCP 条目会将其移至 `_agentXrayMutedMcpServers`，可能改变排版。恢复前会检查外部修改。`~/.agent-xray/backups/` 中的备份可能包含凭据。
- **实时 MCP 探测**在面板中也需要上述启动参数，或在交互式终端使用 `--summary --probe-mcp`。界面隐藏命令参数，请先核对配置文件和工作区。确认后，程序会使用你的权限和环境变量运行，可能访问网络。

</details>

在克隆好的本仓库目录中运行 `npm test` 执行完整测试。权限和限制见[本地 API 文档](https://github.com/fonecc/agent-xray/blob/main/docs/api.md)。
