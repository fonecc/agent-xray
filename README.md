# agent-xray

本地开发 Agent 环境的诊断工具。Node.js ≥20，MIT，零运行时依赖、零网络请求、零遥测。

```sh
node bin/agent-xray.mjs [workspaceDir] --summary
node bin/agent-xray.mjs [workspaceDir] --json
npm test
```

不传目录时扫描当前工作区，同时读取本机全局配置。扫描命令为只读，不执行 MCP 命令、不终止进程、不删除缓存。JSON 含本机路径、Skill 名称和描述，分享前请检查内容；不会输出 MCP 参数、凭据配置或进程完整命令行。

- **Turn-0** 是各工具的合计估算，不代表任一模型的实测上下文。Skill 正文单独计量；MCP 基线不包含实际工具 schema。YAML 只支持常用标量和块字符串；Codex TOML 仅识别常见的 `[mcp_servers.<name>]` 表。MCP 启用状态按扫描到的配置条目判断，不模拟所有客户端信任和覆盖策略。
- **触发冲突** 用词面 Jaccard 相似度筛选，不判断语义。瘦身数字是假设保留一份 Skill 或关闭高基线 MCP 后的候选估算，不执行变更，也不根据进程快照推断某个 MCP 闲置。
- **进程**通过命令行关键词匹配，可能误报。`PPID=1` 仅表示被 PID 1 收养，不等同于操作系统的 zombie 状态。RSS 之和可能重复计算共享页。Windows 跳过此扫描。
- **过期目录**按缓存根的直接子目录 mtime 判断，超过 14 天才纳入。大小为递归文件逻辑字节数，不跟随遍历中遇到的符号链接。达到时间、深度或条目预算时返回 `partial`，结果是已完成目录的统计，不保证全量。

## 本地操作 API

```sh
node src/server.mjs [workspaceDir]
```

仅监听 `127.0.0.1`，从端口 `4747` 起尝试。终端输出本次会话的 `X-Agent-Xray-Token`；请勿分享。所有 POST 都需要该请求头；如果发送 `Origin`，它必须与服务器实际地址完全一致。

| 接口 | 请求体或用途 |
| --- | --- |
| `GET /api/scan` | 扫描结果及可还原的备份状态 |
| `GET /api/disk-preview` | 过期目录清单与交互式清理命令；不会执行命令 |
| `POST /api/mute` | JSON：`{ "kind": "mcp", "path": ".mcp.json", "name": "demo", "enabled": false }`；Skill 使用 `kind: "skill"`、指向 `SKILL.md` 的 `path`，无需 `name` |
| `POST /api/reap` | JSON：`{ "pids": [12345] }`；二次核验后才发送 `SIGTERM` |
| `POST /api/restore` | 无请求体；按最近一次改动还原，可重复调用以逐次撤销 |

操作仅接受白名单内的配置文件和 Skill 路径。改动前将原始字节及 SHA-256 清单写入 `~/.agent-xray/backups/`；备份可能包含凭据，不应分享。外部修改导致哈希不符时拒绝还原。进程的启动时间和命令行须在两次 `ps` 检查中一致；这可以降低但不能消除 `ps` 与发信号之间的 PID 复用风险。返回值中的 RSS 是已发信号进程的快照估算，不代表实际释放内存。
