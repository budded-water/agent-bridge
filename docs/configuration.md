# 配置说明

本文件说明通用配置，不引用某个部署者的真实值。字段和校验以 [src/config.ts](../src/config.ts) 为准；群聊与图片限额以 [context-limits.ts](../src/context-limits.ts) 为准。

## 配置文件与环境变量

默认从**启动工作目录**读取 `.env` 和 `bridge.config.json`。复制配置后用本机编辑器填写；JSON 不允许注释、未知字段或尾随逗号。

| 环境变量 | 必填 | 作用 |
| --- | --- | --- |
| `FEISHU_APP_ID` | 是 | 本部署的应用 ID；必须为 cli_ 后接 16 位十六进制字符，与 SDK 接受格式一致 |
| `FEISHU_APP_SECRET` | 是 | 同一应用的密钥 |
| `BRIDGE_CONFIG` | 否 | bridge JSON 路径；默认 bridge.config.json；相对路径从启动目录解析 |

`stateDirectory` 则相对于 **JSON 所在目录**解析，二者基准不同。项目路径必须绝对；不展开 `~`、`${VAR}`。后台服务应以 checkout 为工作目录，使用真实 Node / Codex 路径。

本机已有环境变量优先于 `.env` 中的同名值。出现“修改文件但仍连旧应用”时检查终端 / 服务环境。模型、sandbox、Codex 登录等使用本机 Codex 配置；推理强度可用 `codexReasoningEffort` 单独覆盖此 bot；bridge 没有单独的模型 API key 或 unrestricted 开关。

## 全部 JSON 字段

“默认值”是代码在省略字段时的行为；checked-in 团队模板显式开启 tenant / groups，个人模板显式采用 allowlist / 私聊。

| 字段 | 类型 / 范围 | 必填或省略时默认 | 说明 |
| --- | --- | --- | --- |
| `allowedUsers` | 非空、不重复的 `ou_...` 数组 | 必填 | 白名单模式控制提交者；tenant 模式仍要求此字段，但不靠它限制同事 |
| `accessMode` | `allowlist` / `tenant` | allowlist | allowlist 仅名单内用户；tenant 允许固定租户的人类用户，仍受飞书可用范围限制 |
| `allowedTenant` | tenant key / null | null；tenant 模式必填 | 设定后也限制白名单模式的租户，不能是通配符 |
| `enableGroups` | boolean | false | true 才接受群里对此机器人的真实 @mention |
| `approvalUsers` | 非空、不重复的 `ou_...` 数组 | allowedUsers | Codex 命令 / 文件审批的决策者；allowlist 模式下必须是 allowedUsers 子集 |
| `approvalChat` | `oc_...` / null | null | 指定审批聊天；null 在任务聊天审批；团队推荐部署者私聊 |
| `groupContextMessages` | 整数 0–50 | 0 | 最近前文记录数；0 关闭自动前文，明确引用仍按引用预算读取 |
| `groupContextImages` | 整数 0–8 | 0 | 前文 / 引用中资源图片尝试上限；0 关闭该范围；P1 本人私聊任务的同消息附图使用独立的固定上限 |
| `codexExecutable` | 非空字符串 | codex | 可执行名称或完整路径，不是 shell 命令；不能附带参数 |
| `codexReasoningEffort` | none / minimal / low / medium / high / xhigh / null | null | 单独覆盖此 bot 每次新请求的推理强度；null 或省略不覆盖；实际支持等级取决于所选模型 |
| `stateDirectory` | 非空路径 | .local/state | JSON 所在目录下的持久化状态；多实例必须独立 |
| `approvalTimeoutSeconds` | 整数 10–3600 | 300 | 审批 / 单个问题超时后拒绝，不能靠等待获得授权 |
| `projectRouting` | automatic / manual / workspace | automatic | automatic 判断登记项目；manual 手动选择；workspace 使用通用工作区并由当前请求确定任务目标 |
| `projects` | 非空 alias → 目录映射 | 必填 | 目录必须存在且绝对；别名 1–64 个字母、数字、下划线或连字符 |

`allowedUsers` / `approvalUsers` 使用**本应用对应的用户 open ID**。即使同一个人，在另一个应用下拿到的 ID 也不能直接复用。通过 [identify 登记流程](installation.md) 获取 owner、tenant 和审批聊天；登记其他用户时也要核对本应用身份。

## 个人与团队模板

个人配置：复制 [bridge.config.personal.example.json](../bridge.config.personal.example.json)。默认只接收登记用户的私聊，适合先验证或个人使用。

团队配置：复制 [bridge.config.example.json](../bridge.config.example.json)。启用 tenant 和群 @，固定企业租户，把应用发布给目标同事，审批人明确列出。`allowedUsers` 可以只保留 owner；在 tenant 模式，它不是同事准入白名单。

两个模板都需替换 IDs 与项目路径；刻意保留不可直接当真使用的占位值。`doctor` 通过才表示本机配置合法，仍不表示飞书后台权限已生效。

## 前文和图片

同意机器人读取群聊前文并开通后台权限后，可修改这两个字段：

```json
"groupContextMessages": 50,
"groupContextImages": 8
```

这是原 JSON 的字段片段。不是要求所有部署都开启；模板默认都是 0。

前文仅在授权用户触发群任务时读取当前群的一页，时间为原触发消息之前 24 小时。飞书返回页可能包含触发消息、机器人、删除记录等，过滤后**有效内容不保证有 50 条**；代码不会继续分页凑足。排队期间的新消息不算原问题的前文。

带父消息引用的任务始终单独读取并标记该引用，包含被明确引用的 Bot 回复；项目澄清回复新提供的引用也会保留，最多包含原请求和最新澄清的两条显式引用，各按自己的触发时间校验；自动前文仍以原请求时间为界。开启自动前文时，引用占用总记录预算并去重，预算不足优先最新澄清引用。`groupContextMessages: 0` 时只读取这些显式引用，最多两条；被明确引用的消息可以早于 24 小时。没引用时不自动读历史，图片数设为非零也不会凭空取得历史。

资源图片最多 8 次尝试，10 MiB / 张、20 MiB 总量，PNG / JPEG / GIF / WebP；优先最近的合规图片。下载新资源有时间预算，单个在途请求受 SDK 超时约束。图片失败保留未读说明，不把文件 key 当图片内容。此能力不等于 OCR 服务、附件解析或任意链接下载。

## 项目、会话和审批

`projectRouting: "workspace"` 适用于通用 Agent。`projects` 中的目录用作原生进程的默认工作区，所有别名需指向同一真实目录。你可以直接交办资料整理、工具操作或代码任务，并在当次需求中说明目标仓库或目录。Codex 按本机权限与原生审批策略处理目标访问，歧义时澄清。任务共用该工作区的串行队列和不确定结果保护，原生会话按使用者与聊天延续。

在现有配置中可设置以下字段，提前创建对应工作区目录。

```json
{
  "projectRouting": "workspace",
  "projects": { "workspace": "/absolute/path/to/workspace" }
}
```

workspace 模式保留任务原文，已配置的别名前缀也按普通文字传入。切换到 workspace 模式前排空已有任务。该模式清除旧项目分类留下的待澄清请求，并使用当前任务的目标说明。

项目别名供 `/project alias` 使用，选择属于每个用户 / 聊天；`projectRouting` 默认为 automatic：Codex 根据本次请求和已登记别名判断目标，确有歧义时提问；manual 使用手动选择流程。没有 defaultProject。两个别名指向同一真实目录时共用一条串行队列。thread 创建和恢复时只向 Codex 提供实际别名及当前选择，不提供目录清单；看到别名不等于已经选择项目。

`approvalUsers` 控制的是 Codex 已提出审批请求后的回复资格，不是“所有写操作必须审批”的总开关。你自己的 PR、push、合并和发布工作流仍由本机规则和工具权限决定。提问只允许原提交者在原聊天回答；管理员身份不能代答同事的问题。

更改配置后正常停止并重启 bridge，保留状态目录；没有热更新。切换应用需要重新核对该应用下的用户与聊天 IDs，不能只改 App Secret 就沿用另一应用的身份。

## 单独设置 bot 推理强度

在本部署的私有 JSON 中设置：

```json
"codexReasoningEffort": "low"
```

正常停止并重启 bridge 后，所有新发起的 `turn/start` 都携带这个强度，包括恢复的旧会话与路由判断；不必 `/new`。已经运行的任务不会中途改变强度。模型、身份和工具仍沿用本机 Codex 配置；sandbox 和审批策略默认沿用，另行启用 nativePermissions 时以该私有策略为准，其他 CLI / 桌面会话不受此字段影响；不会修改 `~/.codex/config.toml`。这是部署者配置，没有聊天内切换命令。

省略或设为 `null` 时不发送强度覆盖，遵循 Codex 对该会话的继承行为；曾经覆盖过的旧会话可能保留原强度，恢复全局默认时可在空闲后 `/new`。字段合法不保证所选模型支持该等级，不支持时应调整此字段，不会自动换模型或静默降级。

图片尝试限额内优先读取最新澄清引用、原请求引用中的图片，再读取最近前文图片；未提供的图片仍明确标记为未读取。

本轮交互改动不增加配置字段，两份示例配置继续使用相同默认值。审批截止时间显示本机时区；通知固定上限以 `MAX_NOTIFICATION_MEMBERS` 为准。本地任务库记录分段时间，不向外部分析服务上传。

`别名：具体需求` 是明确选择已登记目录的可选入口，自动与手动模式都支持；普通自然提问的自动分类由 `projectRouting` 控制。该前缀代表独立新任务，会清除旧待澄清请求，并保留人工选择版本防止旧分类覆盖。

The experimental prepared pilot entry uses a private handoff configuration and migration plan. Its fields and managed startup are documented in [the migration guide](handoff-migration.md). Existing bridge configuration fields and both installation templates retain their current defaults.

The optional handoff-only `verificationProfiles` registry is defined in [project verification](project-verification.md). It is private trusted executable policy shared by gateway and Worker, not a bridge configuration field or an arbitrary chat command facility.

The optional handoff-only `visualReviewWorkflows` registry is defined in [review actions](project-verification.md#review-actions-on-new-receipts). It binds the repository's private delivery program to its base and either a separately authorized release flow or the optional legacy developer target.

A profile can additionally register the explicit [bounded repair policy](bounded-repair.md#use-and-trusted-policy). It has no default, changes no ordinary-task behavior, and requires the actual Worker launch budget to cover its finite work/cleanup deadlines. Both bridge example configurations remain unchanged.

P2 的 P1 网关检查恢复命令沿用 `approvalUsers`、`approvalChat` 和现有访问配置，无新增字段。仅任务本人同时具备审批权限、且处于已登记私聊时可用；管理员身份不允许替另一个任务主人恢复。详见 [检查后恢复](usage.md#p2检查后恢复p1-网关)。实际部署状态见 [验收记录](live-acceptance.md)。

## 登记本机 Codex 手动会话

管理网关按私有 `HANDOFF_CONFIG` 配置开启查询和排队入口。修改后重启 managed gateway。不填写时各入口保持默认关闭。普通 Bridge 的团队和个人模板沿用原默认值。

`personalCodexProjects` 将项目别名映射到可查询的会话工作目录。每个目录只匹配工作目录与其完全相同的会话，子目录和其他 worktree 需要单独配置。Codex 须能访问原会话的本机存储。该配置只开放本机 Codex 查询，与派单项目配置独立。

`personalCodexSessions` 将会话别名映射到原会话的 UUID 和工作目录，用于按别名查询和排队。项目和会话别名使用 1–40 个小写字母、数字、下划线或连字符，以字母或数字开头。配置目录使用真实的绝对路径。查询会在运行时核对目录和线程身份。

```json
{
  "personalCodexProjects": {
    "ride": "/absolute/path/to/your/ride-worktree"
  },
  "personalCodexSessions": {
    "login": {
      "threadId": "00000000-0000-0000-0000-000000000000",
      "directory": "/absolute/path/to/your/login-worktree"
    }
  }
}
```

要在某个项目的 `/codex-session-id` 回复中增加进度摘要，将该项目的路径改为 `{"directory":"/absolute/path/to/worktree","summarize":true}`。原有字符串路径继续查询状态。摘要适用于能识别为本人直接创建的 Codex CLI 或编辑器会话，其他来源和分叉会话继续提供状态。开启摘要后，网关会把最近保存的少量用户及助手可见文字传给本机 Codex 所配置的模型。模型在独立的临时会话运行，不续接原会话；工具输出、推理和附件不传入模型。只给愿意开启此内容范围的项目设置 `summarize`。

### 共享 CLI 会话的实时控制

在本机用两个终端分别启动共享 app-server 和连接它的 CLI。用只有当前用户能访问的目录放 Unix socket。app-server 版本须与 [Bridge 的协议版本](../src/codex/generated/version.ts) 一致。

```bash
install -d -m 700 "$HOME/.codex/bridge-control"
codex app-server --listen "unix://$HOME/.codex/bridge-control/codex.sock"
```

```bash
codex --remote "unix://$HOME/.codex/bridge-control/codex.sock" -C /absolute/path/to/worktree
```

查到此 CLI 会话的线程 ID 后，在其私有 `personalCodexSessions` 条目加入 `"liveSocket": "/absolute/path/to/codex.sock"`。填写上面创建的 socket 的真实绝对路径，路径上的目录须由当前用户或系统管理员管理，其他本机用户不能通过目录权限或 ACL 替换该 socket。Bridge 和 app-server 需要在同一主机上以同一个系统用户运行。登记目录和该会话的原始工作目录要匹配。此字段只开启对应别名的实时控制，旧登记可以省略。

当前使用私有 stdio 的 VS Code 扩展没有可供 Bridge 接入的共享 socket。此类会话仍使用原有查询和排队入口，实时控制在编辑器侧操作。CLI 和共享 socket 选项见 [Codex App Server 文档](https://learn.chatgpt.com/docs/app-server#connect-the-cli-terminal-ui)。

[飞书命令与结果字段](usage.md#本机-codex-会话)

## 审批卡片

卡片沿用 `approvalUsers`、`approvalChat`、租户 / allowlist 和原生超时，不增加配置开关。仅已知同一私聊且提交者为指定审批人时使用按钮；路由到其他审批聊天、群聊和超长动作使用整理后的完整命令预览。应用需额外订阅 `card.action.trigger` 回调，见 [飞书应用设置](feishu-setup.md#审批卡片回调)。两份示例配置无需新增权限或字段。

## Optional owner-native permissions

The private handoff entry may opt into [nativePermissions](native-permissions.md#configuration-and-authority). Omission preserves prior behavior; both bridge installation JSON examples retain their existing defaults. Only enrolled owner-private execution is affected. The configured sandbox/reviewer override is explicit for those generations; model, effort and subscription credentials are unchanged. Persisted command prefixes remain native user-wide rules and can affect other clients using that CODEX_HOME; review that scope before choosing Remember.

Managed P1 安装可在私有 `HANDOFF_CONFIG` 以 `"ownerChannelReplies": true` 启用[本人确认后回复飞书群](channel-review.md#确认后回复飞书群)，默认关闭。
