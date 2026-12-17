import type { Config } from '../config.js';
import type { State } from '../state.js';
import type { IncomingMessage } from '../types.js';
import type { PilotAdmission } from './gateway.js';
import type { NativeExecutions } from './native.js';
import { isDeferredFollowupOwner } from './owner-access.js';
import type { DeferredFollowup } from './store.js';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const schedule = new RegExp('^/follow-up\\s+([1-9]\\d{0,3})\\s+(' + uuid + ')\\s+([\\s\\S]+)$', 'i');
const cancel = new RegExp('^/cancel-follow-up\\s+(' + uuid + ')$', 'i');

export class OwnerFollowups {
  constructor(private admission: PilotAdmission, private config: Config, private native: NativeExecutions, private state: State) {}

  receive(message: IncomingMessage) {
    if (!this.authorized(message)) return { status: 'ignored' as const };
    if (this.state.hasSeen(message)) return { status: 'duplicate' as const };
    const text = message.text.trim();
    const { store, project } = this.admission;
    const booking = schedule.exec(text), cancellation = cancel.exec(text);
    let body: string;
    if (message.unsupported || message.imageKeys?.length || message.attachment || text.length > 30_000) {
      body = '定时续接命令请单独发送纯文本。';
    } else if (booking) {
      const followup = store.scheduleFollowup(message, project, booking[2]!.toLowerCase(), Number(booking[1]), booking[3]!, this.sealedEvidence);
      body = followup ? this.detail(followup) + '\n撤销待执行续接：/cancel-follow-up ' + followup.id
        : '未登记续接。请指定 1 至 1440 分钟、当前事项最近一个已完成的普通任务和明确指令。每个事项仅保留一条待执行续接。';
    } else if (cancellation) {
      const followup = store.cancelFollowup(message, project, cancellation[1]!.toLowerCase());
      body = followup ? this.detail(followup) : '找不到属于你的定时续接。请用 /follow-ups 核对编号。';
    } else if (text === '/follow-ups') {
      const jobs = store.ownerFollowups(message, project);
      body = jobs.length ? jobs.map(job => this.detail(job)).join('\n\n') : '暂无定时续接。';
    } else {
      body = '用法：/follow-up 分钟 任务编号 指令 · /follow-ups · /cancel-follow-up 续接编号';
    }
    this.state.transaction(() => {
      if (this.state.remember(message)) this.state.send(message.chat, body, { replyTo: message.id });
    });
    return { status: 'follow-up' as const };
  }

  tick(): boolean {
    return Boolean(this.admission.store.releaseDueFollowup(this.admission.project, (message, execution) =>
      this.authorized(message) ? this.sealedEvidence(execution) : undefined));
  }

  private authorized(message: IncomingMessage): boolean {
    return isDeferredFollowupOwner(this.admission.scope, this.config, message);
  }

  private sealedEvidence = (execution: string): string | undefined => {
    try {
      const result = this.native.evidence(execution);
      if (result.outcome.status === 'completed') return 'native-checkpoint/' + result.checkpoint;
    } catch { /* An unverified checkpoint cannot authorize a continuation. */ }
  };

  private detail(job: DeferredFollowup): string {
    const { store } = this.admission;
    const request = job.request && store.request(job.request);
    const task = request ? request.execution : undefined;
    const queued = request && job.status === 'queued' && !request.blocked && store.submission(request.id)?.status !== 'blocked';
    const label = { pending: '等待触发', cancelled: '已撤销', expired: '已过期', stale: '原任务或授权已变化',
      queued: queued ? '已交给任务队列' : '任务未启动，请查看详情' }[job.status];
    return [
      label + ' · ' + new Date(job.due).toISOString(),
      '续接编号 · ' + job.id,
      '原任务 · ' + job.anchor,
      ...(task ? ['/task ' + task] : []),
      ...(task && queued && !store.execution(task) ? ['/withdraw ' + task + ' 可撤回尚未取得执行授权的任务。'] : []),
    ].join('\n');
  }
}
