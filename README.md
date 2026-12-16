**中文** · [English](./README.en.md)

# `dsh-remote-claude`

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的轻量级插件，用于将部署在远端 SSH 主机上的 Claude Code 接入本机 DSH。它通过在 SSH 连接上建立回环反向隧道并挂载本地 MCP 工具桥，让远端 Claude 既能直接操作本机工作区，也能协同操作同机或跨主机的远程工作区，同时将所有工具调用、审批卡片、沙箱与 diff 完整保留在 DSH 侧。

---

## 路由模式（A / B / C / D）

插件根据当前会话工作区位置与目标 SSH 主机的关系自动选路；当工作区归属不确定或跨机桥接不可用时严格 **fail-closed**（直接报错中止，绝不往错误主机写文件）：

| 路由 | 适用场景 | 工具执行位置 | 工作方式 |
|---|---|---|---|
| **路由 A（本地桥接）** | **本机工作区** + 远端主机 `Y` 上的 Claude | 本机 DSH 工具 | 在驱动远端 Claude 的 SSH 连接上建立 `-R` 回环反向隧道，关闭远端内置工具，所有文件读写与命令经本机 DSH 审批、沙箱与 diff 卡片执行 |
| **路由 B（同机直连）** | **远程工作区（主机 `X`）** + 同主机 `X` 上的 Claude | 远端 `X` 原生工具 | 自动将本地镜像路径（含子目录）映射为远端真实路径，直接使用远端原生工具，免开隧道 |
| **路由 C（跨机桥接）** | **远程工作区（主机 `X`）** + 主机 `Y` 上的 Claude（`Y ≠ X`） | 主机 `X`（经远程工具集） | 通过 `-R` 隧道连回本机 MCP 桥，按白名单只暴露远端 `rw_*` 工具（由本机转发至主机 `X` 执行）和少数不接触本机文件与命令的工具（提问、待办、目标、网页搜索与抓取）；其他工具一律隐藏，缺少 `rw_*` 工具时 **fail-closed** |
| **路由 D（远端回退）** | 本机工作区 + 显式关闭隧道桥（`bridge: false` 或 `route: "direct"`） | 远端 `Y`（`$HOME`）原生工具 | 保守回退，不建立反向隧道 |

---

## 安全与可靠性设计

1. **单次启动会话绑定临时令牌**：每次隧道启动均签发独立的随机 UUID 令牌，严格绑定 `(sessionId, host, route)`，进程退出立即吊销；跨会话访问直接返回 `403`。
2. **凭据不进命令行、不落远端磁盘**：可选 OAuth 令牌与 MCP 桥接令牌均通过两行 POSIX `IFS= read -r` 协议经 stdin 注入远端进程环境变量，双端 `ps` 不可见。
3. **干净的 `-R` 隧道生命周期**：SSH 调用强制前置 `-o ControlMaster=no -o ControlPath=none -o ControlPersist=no -o ExitOnForwardFailure=yes`，进程退出即释放远端监听口；遇远端端口冲突自动冷却并换口重试（最多 5 次），同时保持 `--resume` 会话上下文。
4. **并发写锁与只读/Plan 模式保护**：远端 `rw_*` 工具采用严格的 8 个纯只读工具白名单决定 `readOnlyHint` 与 Plan 模式放行权限，其余 20 个含写/副作用工具一律串行并在只读模式下拦截。本机工具在 Plan 模式下只放行只读工具，以及提问、待办、技能、退出 Plan 等不改动工作区的工具。
5. **启动异步探测最新模型 + 简化列表**：每次启动后台向远端 Claude CLI 发送只读 `list_models` 控制请求，拉取远端实时支持的最新模型列表并自动刷新选择器；默认开启「简化模型列表」，对话窗每族仅展示最新代次（如 Opus 最新版），历史会话已固定的旧型号仍可正常解析运行。
6. **避免打断远端登录刷新**：远端登录已到期或 10 分钟内到期时跳过模型探测；同一主机上的远端 Claude 依次启动，前一个收到 API 响应后才启动下一个（最多等 20 秒）。配置了 `oauthToken` 的主机不需要刷新，因此不排队。详见[常见问题](#常见问题)。

---

## 与其他插件的关系

- **与 `dsh-oh-my-claude` 的区别与联系**：
  - 两者定位互补、**100% 独立零冲突共存**（独立的插件 ID `dsh-remote-claude`、Provider 前缀 `remote-claude-<slug>`、路由路径 `/dsh-remote-claude/*` 与状态文件 `~/.dsh/remote-claude/settings.json`），无需卸载或替换 `dsh-oh-my-claude`。
  - `dsh-oh-my-claude` 侧重本机 Claude Code 全家桶（多账号、完整面板、rewind、steers 等）；`dsh-remote-claude` 聚焦轻量化远端 SSH Claude 驱动，重点补齐「远端 Claude 通过 SSH 反向隧道操作本机或跨机工作区」的能力。
- **与 `dsh-remote` 的适配**：
  - 自动读取 `dsh-remote` 服务接口与镜像元数据（`.dsh-remote-meta.json`），识别远程工作区归属。
  - 同主机场景自动命中**路由 B**（目录映射免隧道）；跨主机场景自动命中**路由 C**，直接复用 `dsh-remote` 已注册的 `rw_*` 工具与连接池，绝不误写本机镜像目录。

---

## 配置方式

安装并重启 DSH Desktop 后，可直接在 **设置 → Remote Claude**（或 **设置 → 插件 → dsh-remote-claude**）图形界面中配置并实时生效：

- 开启/关闭「简化模型列表（每族仅保留最新型号）」或点击「立即探测最新模型」；
- 添加/移除 SSH 主机、按单台主机切换 MCP 隧道桥开关；
- 调整默认路由策略（`auto` / `bridge` / `direct`）、同机目录映射、权限模式与并发上限。

也支持在 `~/.dsh/profiles/desktop/cordis.patch.yml` 中声明初始配置：

```yaml
- id: dsh-remote-claude
  name: dsh-remote-claude
  config:
    route: auto                # auto | bridge | direct（默认 auto）
    dshRemoteCwdMapping: true  # 路由 B 同机镜像目录映射（默认 true）
    simplifyModels: true       # 简化模型列表：每族仅保留最新型号（默认 true）
    command: claude            # 远端 Claude Code 命令或绝对路径
    permissionMode: dsh        # dsh | acceptEdits | bypassPermissions | plan | dontAsk | auto
    maxProcesses: 2            # 单主机最大并发进程数（建议 1-2）
    debug: false               # 调试日志（脱敏，绝不打印令牌）
    boxes:
      - name: dev-server       # 模型选择器显示名 -> remote-claude-dev-server
        host: user@<host>      # SSH 目标或 ~/.ssh/config 别名
        bridge: true           # 默认 true；非完全信任主机请设为 false
        # command: ''          # 可选：覆盖该主机的 claude 路径
        # oauthToken: ''       # 可选：留空则使用远端主机自身的 ~/.claude 登录
        # models: []           # 可选：自定义模型 ID 列表（留空自动探测）
```

---

## 常见问题

### 新建会话报「API 密钥无效 / AUTH」

这表示**远端主机上的 Claude Code 没有有效登录**，与 DSH 的 API 密钥无关。在远端主机上确认：

```bash
claude auth status
claude auth login     # 重新登录
```

**原因**：`claude auth login` 的 access token 约 8 小时到期，到期后由 Claude Code 自动刷新。刷新被拒绝时，Claude Code 会清空 `~/.claude/.credentials.json` 中的令牌，之后每一轮都会报 AUTH，直到重新登录。

**0.3.5 的改动**：实测（Claude Code 2.1.346）发现，模型探测也会触发刷新，且 CLI 会在刷新完成前先返回模型列表。0.3.4 及更早版本拿到列表后立即结束探测进程，可能打断刷新、丢失新令牌。现在登录临近到期时不再探测，由正常对话完成刷新。如果「立即探测最新模型」提示 `model probe skipped`，先发一条消息再探测即可。

**插件无法避免的情况**：刷新时远端网络或代理中断、出口位于 Claude 不支持的地区、在刷新过程中取消对话或退出 DSH，以及远端主机上另外运行的 `claude` 同时刷新。

### 是否必须填写 `oauthToken`

不是。两种方式任选其一：

| | 留空（默认） | 填写长期令牌 |
|---|---|---|
| 使用的登录 | 远端主机的 `~/.claude` | `claude setup-token` 生成的令牌 |
| 自动刷新 | 需要，可能遇到上述问题 | 不需要 |
| 代价 | 登录失效后要重新登录 | 令牌明文保存在本机，到期后要更换 |

经常掉登录时建议使用长期令牌：

1. 在本机终端运行 `ssh -t user@<host> claude setup-token`，按提示授权并复制令牌。
2. 写入 `~/.dsh/profiles/desktop/cordis.patch.yml` 中对应主机的 `oauthToken`，与 `bridge` 对齐；令牌必须是完整的一行。
3. 完全退出并重启 DSH Desktop。

注意：

- 在设置页保存过配置后，`~/.dsh/remote-claude/settings.json` 会包含该令牌并**优先于** `cordis.patch.yml`，更换令牌时需修改前者。
- 不要提交或分享含令牌的文件；泄露后请到 Claude 账号中撤销。
- 恢复使用远端登录：删除 `oauthToken`（两个文件中都要删）并重启 DSH。

---

## 开发、测试与本地安装

环境要求：**Node.js >= 24**（纯 TypeScript ESM，无额外打包工具依赖）。

```powershell
npm install
npm run typecheck
npm run build
npm test
```

打包并安装到本机 DSH Desktop profile（仅打包编译产物与元数据，不携带 `devDependencies`）：

```powershell
npm run build
npm pack

$pnpm = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
node $pnpm --dir "$env:USERPROFILE\.dsh\profiles\desktop" add "file:<repo-path>/dsh-remote-claude-<version>.tgz"
```

确认 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 包含 `"dsh-remote-claude"` 后**完全退出并重启 DSH Desktop** 即可生效。如需卸载，执行 `node $pnpm --dir "$env:USERPROFILE\.dsh\profiles\desktop" remove dsh-remote-claude` 并移除对应配置项即可。
