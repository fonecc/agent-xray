# agent-xray

[English](README.md) · 简体中文

<!-- 面板截图：![agent-xray 面板](./assets/agent-xray-hero.png) -->

**看清编码 Agent 加载了什么、留下了什么、占用了多少资源。** 本地 CLI 与 Dashboard，Node.js 20+，零第三方运行时依赖，[MIT](LICENSE)。默认扫描只读，无外部请求、无遥测。

## 30 秒上手

包发布后运行 `npx agent-xray`。首次使用 `npx` 可能从 npm 下载包；面板本身在本机运行。从源码运行，无需安装依赖：

```sh
node bin/agent-xray.mjs
node bin/agent-xray.mjs --no-open --port 4747
node bin/agent-xray.mjs --summary
node bin/agent-xray.mjs /path/to/workspace --json
```

默认启动 Dashboard，只绑定 `127.0.0.1`；不传目录则扫描当前工作区及受支持的用户级配置。操作需要启动时生成的会话 Token，请勿分享会话地址。

## 四大检查

1. **开局上下文开销**：统计规则、Skill 路由元数据和 MCP 静态基线，正文单独计量；Token 为估算。
2. **Skill 冲突**：识别跨工具重复安装及描述词面重叠，给出可审核的瘦身建议。
3. **孤儿进程**：在 macOS/Linux 上区分 `PPID=1` 与仍有父进程的匹配项。发送 `SIGTERM` 前核验父 PID、命令行、启动时间并排除自身；这降低但不能消除 PID 复用风险。`PPID=1` 不等于系统僵尸状态，RSS 不等于实际释放的内存。
4. **过期工作树与缓存**：列出超过 14 天的目录及逻辑大小；清理仅提供 Dry Run 和交互式命令，不执行删除。

禁用 MCP 或切换 Skill 前，会将原始字节和 SHA-256 清单写入 `~/.agent-xray/backups/`。可逐次还原；如果发现文件已被外部修改，则拒绝覆盖。备份可能含凭据，不要分享。JSON 报告也可能含本地路径和 Skill 元数据。

## 可选：实时 MCP Schema 探测

在面板点击 **Probe Exact MCP Schemas**，或运行 `node bin/agent-xray.mjs --summary --probe-mcp`。仅对信任的配置和工作区使用：它会以当前用户权限启动配置中的程序，这些程序可能自行联网。支持 macOS/Linux 上 JSON 配置里的本地 stdio；不启动远程、仅静态解析的 Codex TOML 条目或 Windows 条目。

每个服务限时 1,500 ms，最多四个并发。完成或超时后清理探测进程组；自行切换进程组的程序不在此保证内。工具目录、数量和序列化字节数来自真实 `tools/list`，但缺少对应模型的 tokenizer 和客户端注入格式，因此 Token 仍标记为估算。失败时保留静态基线。

运行 `npm test` 验证。API 细节见 [英文文档](README.md#local-http-api)。
