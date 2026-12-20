# dsh-session-delete（会话清理与撤销）

一个 DeepSeek Harness **bundle 插件**，提供两类功能：

- **删除会话**：在侧栏右键菜单删除单个会话，或在工作区右键批量清理；连同会话产物一起清除，并可选做「参考计数式」附件回收。
- **对话回退**：在每条用户消息操作行上加 ↶ 图标（「回退到此处」），点击选模式（仅对话 / 对话+文件，后者先列文件清单），在当前会话原地撤回该消息及之后的对话、冲突感知地还原文件、把提示词放回输入框；也可敲 `/rewind` 用候选选择器（带键盘导航）。思路同 opencode `/undo`、Claude Code `/rewind` 与 Antigravity rewind。

插件装在 profile 里，位于 Harness 仓库**之外**：拉取官方更新不会影响它。

```
右键会话       → 删除会话
右键工作区     → 批量清理会话
用户消息操作行 → ↶ 回退到此处（选模式：仅对话 / 对话+文件）
输入框 /rewind → 候选选择器（↑↓/Enter/Esc）
```

「删除会话」位于内置「归档会话」正下方，红色危险样式。

## 使用截图（模拟数据演示）

以下截图均在隔离测试环境中配合模拟 LLM 与示例项目 `demo-project` 采集，不含任何真实数据。

| 会话右键删除 | 工作区批量清理 |
|---|---|
| ![会话右键删除菜单](https://raw.githubusercontent.com/sh-lsy/dsh-session-delete/main/docs/images/session-menu.png) | ![工作区右键批量清理菜单](https://raw.githubusercontent.com/sh-lsy/dsh-session-delete/main/docs/images/workspace-menu.png) |

| 回退模式选择 | 多轮文件还原预览（冲突标琥珀黄跳过） |
|---|---|
| ![回退模式选择弹窗](https://raw.githubusercontent.com/sh-lsy/dsh-session-delete/main/docs/images/rewind-modes.png) | ![多轮文件还原预览清单](https://raw.githubusercontent.com/sh-lsy/dsh-session-delete/main/docs/images/rewind-files-preview.png) |

| 回退完成后（隐藏被撤轮次、回填提示词） | 图片与文件附件一并恢复到输入框 |
|---|---|
| ![回退完成后状态](https://raw.githubusercontent.com/sh-lsy/dsh-session-delete/main/docs/images/rewind-after.png) | ![附件与提示词恢复到输入框](https://raw.githubusercontent.com/sh-lsy/dsh-session-delete/main/docs/images/attachment-restore.png) |

> 多轮演示说明：示例会话中 Turn 2 改了 `app.js`、`style.css` 并新建 `temp.log`；两轮之间用户在编辑器手改了无关文件 `notes.md`；Turn 3 再次改了 `app.js`、新建 `utils.js`、删除 `temp.log`、改了 `conflict.txt`，回合结束后用户又手改了 `conflict.txt`。从 Turn 2 点 ↶ 选择「回退对话和文件」后，预览会准确还原 `app.js` / `style.css`、删除 `utils.js`、跳过 `conflict.txt`（保留手动改动），而净变化为零的 `temp.log` 与轮次间隙修改的 `notes.md` 都不会出现在清单中且不受影响。

## 删除会清除什么

删除是永久的，没有回收站。仅针对目标会话：

| 产物 | 位置 |
|---|---|
| 会话日志（全部历史世代与压缩副本） | `$DSH_HOME/sessions/--<项目slug>--/<会话id>/`（会话根由 profile 的 `session-persistence-jsonl` `root` 配置决定，默认安装即 `$DSH_HOME/sessions`） |
| 投影缓存文档 | 存储域 `session_projcache`，表 `sessions` |
| 工具大输出 spill 文件 | `<tmp>/dsh-spill-*/session-<hash>/` |
| 工作树 worktree | 走官方回收：仅在干净且无其他引用时删除，**分支保留** |
| 工作区归属、置顶、归档记录 | `workspaceRegistry` |
| 指向该会话的定时任务 | 删除前先停止 |

## 删除会保留什么

| 保留 | 原因 |
|---|---|
| 共享附件与上传文件（`attachments/v1/objects|files`） | 内容寻址、跨会话共享；官方暂无引用计数回收，按会话删会破坏其他会话 |
| 工作区目录、代码、用户文件 | 与会话记录无关 |
| 其他会话 | 只动目标目录 |

## 删除的守卫

- 本次运行打开过的会话**也能删**：先停止其工作、归档挡住新轮次、等在途轮次落盘后再删目录，避免「复活」。
- 仍有运行中工作 → 先询问「停止并删除」。
- 旧格式日志（需迁移）→ 拒绝，提示先打开一次完成迁移。
- 仅支持官方默认 JSONL 持久化后端。
- 单删**不设天数门槛**（手动点名删除是明确意图）；天数门槛用于批量清理。

## 批量清理

工作区右键「批量清理会话」打开选择器：

- 复选框多选；**全选 / 清空 / 选择 N 天以上**。
- 每行显示标题、占用、最后活动、运行中标记。
- **深度清理附件**（默认关）：删除所选会话后，回收「这些会话引用、且剩余会话都不再引用」的附件对象；其他会话或工作区仍在用的一律保留。
- 点「删除所选」→ **二次确认**（数量、附件选项、所选清单）→ 执行，报告删除数与释放空间。

## 对话回退（opencode / Claude Code 式）

每条**用户消息**操作行上有 ↶ 图标（「回退到此处」）。点击弹出模式选择：

- **仅回退对话**：撤回这条消息及之后的对话，文件不动。
- **回退对话和文件**：先列出该轮改过的文件清单（还原 / 删除，之后被改过的标「跳过」），确认后才连同对话一起还原。

也可在输入框敲 **`/rewind`**：弹出候选选择器，列出可回退的用户消息（最新在前、可搜索），自带 **↑/↓ / Enter / Esc** 键盘导航；选中后打开同样的模式选择。参数式 `/rewind @<seq> chat|both` 直接执行。

实现原理（两半）：

1. **模型上下文**：Host append 一条表面替换标记，把目标消息及其之后遮掉，**仍在当前会话**。append-only 持久日志不改写；不分叉、不新建窗口。
2. **渲染转录**：客户端包裹 chat 视图构建器，把被撤回的行隐藏（DSH 的表面替换本身只切模型上下文）。隐藏区间从持久的回退命令节点推导，**刷新页面后仍生效**。
3. **回填提示词**：把被撤消息的文本放回输入框（facade `setDraft`，DOM 兜底），可编辑重发。

**你的最新代码是安全的**：文件还原采用**跨轮次精确合并 + 冲突感知**（兼顾 opencode / Antigravity 的区间回退直觉与手动改动保护）：
- 一次撤回多轮（例如跳回 Turn 2，连同 Turn 3 一起撤）时，只取**每一轮自身 `[startTree, endTree]` 真正改过的路径并集**——你在两轮空档手改的无关文件绝不会被碰；
- 同一文件被多轮修改时，还原到最早一轮的 `startTree` 状态；净变化为零（如某轮新建、后轮删除）的文件自动忽略不报假冲突；
- 如果同一文件在**轮次间隙**被手动修改、在**最后一轮结束后**被修改，或是嵌套 git 目录（gitlink），一律标为**琥珀黄跳过**，绝不覆盖你的手动工作；
- 若区间内某轮恰好缺少快照，弹窗会明确提醒，不静默盲还原。

快照采用**影子 git 仓库**（opencode 的做法），建在插件数据目录下，因此 **git 与非 git 工作区都能还原文件**，且绝不碰你自己的仓库；初始化时显式设置 `core.autocrlf = false`，原字节保留 LF/CRLF 换行符。尊重 `.gitignore` 与 `snapshotExcludes`（node_modules 等重目录）。运行中的轮次会先停止再回退；子代理会话不支持回退。限制：快照从安装/重启后开始记录、按 `retentionDays` 清理；已被压缩（compaction）遮掉的消息无法回退到它（已不在模型上下文）；嵌套 git 目录按 gitlink 记录（不逐文件）。

转录隐藏与用户行挂载用的是 DSH 私有接缝：均做形状校验并在卸载时还原，DSH 升级时优雅降级（模型回退+文件还原+提示词回填仍工作），不会弄坏插件或连累删除功能。

## 配置

bundle 补丁挂载一行。在 profile 的 `cordis.patch.yml` 覆盖其 `config`：

```yaml
- id: session-delete
  config:
    requireTitleConfirmation: false  # true 时在弹窗之上再加「输入标题」确认
    deleteSpillArtifacts: true
    worktreeTimeoutMs: 20000         # 等待官方 worktree 回收的时长
    stopSettleMs: 8000               # 删除前等待被停轮次收尾的时长
    spillRoots: []                   # 额外 spill 根（除自动发现的 dsh-spill-*）
    snapshotEnabled: true            # 为撤销记录每轮 git 快照
    retentionDays: 7                 # N 天后清理撤销快照元数据
    timeoutMs: 30000                 # 撤销快照的单条 git 命令超时
    outputMaxBytes: 8388608          # 撤销快照的 git 输出上限
    dataRoot: ''                     # 撤销数据根；空 = $DSH_HOME/session-undo（默认 ~/.dsh/session-undo）
    snapshotExcludes:                # 撤销快照排除的重目录
      - node_modules/
      - .git/
      - __pycache__/
      - .venv/
      - venv/
      - .next/
      - .cache/
      - .turbo/
```

## 安装

**从 npm 安装（推荐）**

```sh
dsh plugin --profile web add @sh-lsy/dsh-session-delete
```

把 `web` 换成你的 profile 名；DSH Desktop 请用应用内 **设置 → 插件**。安装或更新后**重启一次 DeepSeek Harness**，让 Host 加载记录器与路由；随后刷新页面，撤销图标即出现在用户消息上（也可在输入框使用 `/rewind`）。

**从本地目录安装（开发自检用）**

```sh
dsh plugin --profile web add <本目录的绝对路径>
```

也可通过插件管理器（`install_bundle`，target 为本目录）。两半都是原生 JavaScript，安装不跑构建。**安装/更新后重启一次 DeepSeek Harness**，之后刷新页面。

## 两半如何通信

- Host：监听 `turn/start`/`turn/end` 打快照（私有 git 对象库，不动仓库 index/refs）；注册 `/rewind` 命令（append 表面替换标记切模型上下文 + 冲突感知还原文件）；owner-only 路由 `POST /session-delete/inspect|delete|batch-inspect|batch-delete` 与 `POST /session-undo/preview|candidates|message-content|snapshots|purge|clear-queue`。
- Web：注册会话/工作区右键菜单与 `shell.overlay` 确认弹窗；接管用户/steering 行组件挂 ↶；包裹 chat 视图构建器按命令节点推导的区间隐藏被撤行。点 ↶ 或 `/rewind` 选目标与模式后执行 `/rewind @<seq> chat|both`，读命令实际 outcome 判成败，再经输入面 `setDraft`（DOM 兜底）回填提示词。全程同一会话，不分叉。

## 已知限制

- 共享附件默认不删（官方无引用计数回收）；深度清理仅删无人引用者。
- 撤销用影子 git 仓库，git/非 git 工作区均可；快照自安装/重启起记录，按 retentionDays 自动清理元数据**并 git gc 回收对应对象**，删除会话时一并清除其快照与对象。嵌套 git 目录（gitlink）无法逐文件还原，列为冲突跳过。
- 回退用表面替换切模型上下文 + 客户端隐藏转录（同一会话；持久日志保留被撤轮次）；只还原该轮自己的改动，之后被改过的文件跳过。已被压缩遮掉的消息无法回退到它。steering 插话目标仅支持回退对话。回退带附件的消息会把**文本与附件一并恢复到输入框**（opencode 式；图片与文件统一走由附件 provider 路径派生的认证 `api/file?path=...` 相对路由；纯附件消息同样恢复）。超过 50 MiB 显示上限的文件或附件 API 不可用时降级为可见提示，不令回退失败。
- 早期 prepare 路径写入的旧 `[rewound]` 标记无命令节点，升级后其被撤行可能重新显示（模型上下文仍已切）；新回退均走命令节点，刷新后仍隐藏。
- ↶ 通过接管用户/steering 行组件挂载（私有接缝，形状校验+卸载还原）；转录隐藏包裹 chat 视图构建器（亦私有）。DSH 升级改变其形状时优雅降级。

## 开发

```sh
node tests/host.test.mjs   # 删除/批量 + 路由/命令注册（28 项）
node tests/undo.test.mjs   # 多轮回退规划、真实 git/非 git 冲突感知还原（29 项）
node tests/client.test.mjs # chat 可见性区间推导 + 隐藏 + token（16 项）
```

`engines.dsh` 为 `>=0.3.0-rc.1 <0.4.0`：DSH 仅凭它判定兼容性。该范围已在 DSH 0.3.0-rc.1 与 0.3.0-rc.4 上实测通过（三套测试全过，Host/Client 接缝与真机 Web UI 均已核验）。若 DSH 变更改变了私有 chat/行接缝的形状，接缝优雅降级并输出控制台警告，删除功能不受影响。实测更新的 DSH minor 后再次上调上界并重跑三套测试。此前设过 `DSH_HOME` 的安装，其撤销快照仍留在旧的 `~/.dsh/session-undo` 默认位置；把 `dataRoot` 指回那里即可继续使用。

## 致谢

会话删除 / 批量清理 / 引用计数附件 GC，以及 git 影子快照冲突感知文件还原，为本插件原创。

原地对话回退机制改编自 [`SiriLee/dsh-rewind`](https://github.com/SiriLee/dsh-rewind)（MIT）：chat 快照可见性包装、用户/steering 行操作挂载、`/rewind` popupSelect 命令装饰、表面替换标记思路，均遵循其设计与代码。依 MIT 许可使用并署名。

## 许可

MIT