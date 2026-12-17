# 定时续接原任务

启用 P1 定时续接后，在已登记的飞书私聊中指定原事项最近一条已完成的普通任务。使用 `/tasks` 找到完整执行编号，再发一条带明确指令的命令。

```text
/follow-up 30 2fb169e9-d72f-4237-a1b9-edfd47a909e5 重新读取这版候选的测试结果，只总结失败项
/follow-ups
/cancel-follow-up <续接编号>
```

延迟支持 1 至 1440 分钟。等待触发期间，一个事项保留一条预约。到期后，Auto Loop 在下一次 cron 唤醒时检查；示例规则每五分钟唤醒一次。系统有 15 分钟窗口启动本轮。项目繁忙或维护暂停会等待后续唤醒，时间用完后显示过期。窗口结束且尚未获执行授权的请求会退出等待队列。如果其他任务先推进了原事项，预约会失效。已明确拒绝的命令不会因飞书重投而变成预约。用 `/follow-ups` 查看预约和已入队任务编号。入队后使用现有的 `/withdraw` 或 `/stop` 流程。

预约绑定真实飞书消息、私聊操作者、原任务和 Codex 会话。新一轮的输入来自预约里的指令。原生权限、审批卡片和工具调用沿用当前 Codex 策略。执行中遇到需要人回应的审批或提问时，按普通任务处理。飞书结果会回复到原预约消息。

## 配置 P1

在私有 handoff 配置中设置 `"deferredFollowups": true`。操作者须符合已有的私聊维护角色。为 Auto Loop 注册一个使用内置 `command` 的 Agent 和 cron 规则。下面是添加到现有 `agents` 和 `rules` 的条目。将 Node、部署产物和已登记的管理根目录换成安装使用的绝对路径。

```json
{
  "agents": {
    "bridge-followup-clock": {
      "name": "Bridge follow-up wakeup",
      "worker": "bridge-worker",
      "use": "command",
      "access": "read",
      "timeout": 1,
      "command": ["/opt/bridge/bin/node", "/opt/bridge/dist/handoff/migrate-cli.js", "followup-tick", "/var/bridge/state-root"]
    }
  },
  "rules": [
    {
      "name": "bridge-followup-clock",
      "to": "bridge-followup-clock",
      "when": { "cron": "*/5 * * * *" },
      "cwd": "/var/bridge/clock",
      "group": "bridge-clock",
      "parallel": 1,
      "resume": false,
      "tell": "never"
    }
  ]
}
```

使用专门的已有 clock 目录，和 native Worker 的 canonical workspace 分开。采用现有的本机 Worker 和维护 socket，固定命令只返回是否释放了一个预约。规则与普通 `bridge.request` 执行规则各自保留。配置后应通过一次 owner-private 短延迟、只读指令完成实际验收。

## 执行与恢复

Auto Loop 只负责定时唤醒和任务调度。Bridge 在现有 SQLite 事务中一次提交请求、source outbox 和预约状态，然后走现有 `POST /v1/events`、Worker 和 `bridge-native`。Worker 保留原会话和截止时间约束，并在提交 native turn 时核对自身配置的启用状态、操作者维护权限和执行授权。发现类监控继续走已有观察和通知流程。

备份现有 handoff 数据库即可保留预约和原始消息身份。回迁旧版队列前撤销剩余预约并排空已入队任务。新版本的安排和状态在历史 handoff 库中保留。
