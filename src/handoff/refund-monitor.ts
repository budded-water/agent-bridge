import { join } from 'node:path';
import type { CardResult } from '../approval.js';
import { matterTextLimit, refundRecheckMinutes, type MatterClick, type MatterPresentation } from '../matter-card.js';
import type { State } from '../state.js';
import { ownerKey } from '../types.js';
import { channels, evidenceMaxAgeSeconds, RefundObserver, type BacklogSample, type RecoverySample } from '../sls-refund/observer.js';
import { logDelaySeconds, pollRefundObserver, readRefundEvidence } from '../sls-refund/poll.js';
import type { RefundQueue } from '../sls-refund/smq.js';
import type { ObserverConfig } from '../sls-refund/sls-source.js';
import type { PilotAdmission } from './gateway.js';

const intervalMs = 120_000;
const retryMs = 15_000;
const milestone = { open: '持续观测中', resolved: '观测确认恢复', 'needs-attention': '需人工核对' };
const outcomes = { completed: '完成', degraded: '降级', failed: '失败', timeout: '超时', overlap_skipped: '因重叠跳过' };
const timestamp = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
const channelLabels = { alipay: '支付宝', wechat_pay: '微信支付' };
const backlogLine = (row: BacklogSample) =>
  `${channelLabels[row.channel]} · 待处理 ${row.pending} · 可查询 ${row.queryable} · 缺渠道身份 ${row.missing} · 最久 ${row.oldestSeconds} 秒`;

function jobLine(job: RecoverySample): string {
  const errors: string[] = [];
  for (const channel of channels) {
    const count = job.queryErrorsByChannel?.[channel];
    if (count) errors.push(channelLabels[channel] + ' ' + count);
  }
  const detail = errors.length ? '（' + errors.join('、') + '）' : '';
  return '恢复 Job · ' + outcomes[job.outcome] + ' · 查询错误 ' + job.queryErrors + detail + ' · 推迟 ' + job.deferred;
}

function summaryFacts(backlog: BacklogSample[], recovery?: RecoverySample): string[] {
  const facts = [
    ...(backlog.length ? [backlog.map(row => channelLabels[row.channel] + '待处理 ' + row.pending).join(' · ')] : []),
    ...(recovery ? [jobLine(recovery)] : []),
  ];
  const sampleTimes = [...backlog.map(row => row.at), ...(recovery ? [recovery.at] : [])];
  if (!sampleTimes.length) return facts;
  const first = Math.min(...sampleTimes), last = Math.max(...sampleTimes);
  return [...facts, '样本时间 ' + timestamp(first) + (first === last ? '' : ' 至 ' + timestamp(last))];
}

function projectRefundCard(admission: PilotAdmission, transport: State, incident: string,
  card: Pick<MatterPresentation, 'id' | 'title' | 'text'> & { refund: NonNullable<MatterPresentation['refund']> }, replyTo?: string): void {
  const { tenant, operator: user, chat } = admission.scope;
  const scope = { owner: ownerKey({ tenant, user, chat }), project: admission.project };
  const matter = admission.store.matters.ensureRefundIncident(scope, incident);
  // Keep the base text readable by earlier gateways while retaining all evidence for new cards and quotes.
  const presentation = card.text.length <= matterTextLimit ? card
    : { ...card, text: card.refund.summary, refund: { ...card.refund, evidence: card.text } };
  transport.enqueueRefundMatter({ ...presentation, tenant, user, chat, source: 'sls-refund', action: 'switch',
    anchor: matter.id, choices: [{ id: matter.id, label: '切到此事项' }] }, replyTo);
}

const sampleLine = (row: BacklogSample) => timestamp(row.at) + ' · ' + backlogLine(row);
const jobSampleLine = (job: RecoverySample) => timestamp(job.at) + ' · ' + jobLine(job);

export function projectRefundNotices(observer: RefundObserver, admission: PilotAdmission, transport: State): void {
  if (admission.store.maintenance.paused || !admission.ownerPrivateChatConfirmed()) return;
  for (const notice of observer.pendingNotices()) {
    const report = ['告警首发 ' + timestamp(notice.opened), '最后触发 ' + timestamp(notice.lastFiring)];
    const { observation: sample, available, faults } = notice;
    const summary = [];
    if (!sample || !available) summary.push('等待首轮采样。');
    else {
      report.push('观察时间 ' + timestamp(sample.observed));
      if (sample.state === 'unavailable') {
        const reason = sample.reason === 'source-query-failed' ? '本轮诊断查询失败。' : '本轮恢复证据不足。';
        report.push(reason);
        summary.push(reason);
      }
      if (faults) {
        report.push('已观测到以下异常。');
        report.push(...faults.backlog.map(sampleLine));
        if (faults.recovery) report.push(jobSampleLine(faults.recovery));
      }
      const latest = [...available.backlog.map(sampleLine), ...(available.recovery ? [jobSampleLine(available.recovery)] : [])];
      const known = latest.filter(line => !report.includes(line));
      if (faults && known.length) report.push('本轮最新可用样本。');
      report.push(...known);
      if (sample.state !== 'unavailable') {
        const assessed = [...sample.evidence.backlog.map(sampleLine), jobSampleLine(sample.evidence.recovery!)];
        if (assessed.some(line => !latest.includes(line))) report.push('监控判定使用的样本。', ...assessed);
      }
      const supplement = sample.backlogSupplement;
      let summaryBacklog = available.backlog;
      if (supplement?.status === 'matched' && !available.backlog.some(row => row.channel === supplement.channel && row.at >= supplement.row.at)) {
        summaryBacklog = [...available.backlog.filter(row => row.channel !== supplement.channel), supplement.row];
      }
      summary.push(...summaryFacts(summaryBacklog, available.recovery));
      if (summaryBacklog !== available.backlog) summary.push('样本含诊断补读。');
      if (faults && !summaryBacklog.length && !available.recovery) summary.push('已知故障及采样时间见证据。');
      summary.push('本轮观测开始 ' + timestamp(sample.observed));
      if (supplement && sample.evidenceThrough !== null) {
        report.push('', `诊断补读 · ${channelLabels[supplement.channel]}`,
          `原截止点 ${timestamp(sample.evidenceThrough)} · 补读至 ${timestamp(supplement.through)}`);
        if (supplement.status === 'matched') {
          for (const row of sample.evidence.backlog) report.push(`原窗口同批次记录 · ${timestamp(row.at)}`, backlogLine(row));
          report.push(`已找到同批次记录 · ${timestamp(supplement.row.at)}`, backlogLine(supplement.row));
        } else {
          report.push(supplement.status === 'not-found' ? '短窗口内未找到同批次记录。' : '短窗口查询失败或数据不完整。');
        }
        report.push('恢复判定仍使用原截止点内的证据。');
      }
    }
    if (notice.state === 'needs-attention') report.push('当前证据未能确认恢复。');
    if (notice.state !== 'resolved') summary.push('聚合告警，具体订单待定位。');

    projectRefundCard(admission, transport, notice.incident, { id: notice.card, title: '商家退款 · ' + milestone[notice.state],
      text: report.join('\n') + '\n\n回复这张卡片可在同一事项里追问。', refund: { summary: summary.join('\n'), recheck: true } });
    observer.noticeProjected(notice.card);
  }
}

function projectRefundRechecks(observer: RefundObserver, admission: PilotAdmission, transport: State): void {
  for (const { card, incident, message, opened, result } of observer.pendingRechecks()) {
    const { backlog, recovery, state, reason, observed, from, through, completed } = result;
    const conclusion = state === 'healthy' ? '本次聚合样本未见监控异常。' : state === 'issue' ? '本次聚合样本仍有异常。'
      : reason === 'source-query-failed' ? '本次复查查询失败。' : '本次复查的有效样本不足。';
    const timing = completed === undefined ? '复查发起时间 ' + timestamp(observed) : '复查完成时间 ' + timestamp(completed);
    const origin = '对应告警首发 ' + timestamp(opened);
    const scope = '仅展示最新聚合样本。事件状态沿用自动观测结论。';
    const summary = [conclusion, ...summaryFacts(backlog, recovery), timing, origin].join('\n');
    const window = from !== undefined && from < through
      ? '日志取证窗口 ' + timestamp(from) + ' 至 ' + timestamp(through)
      : '日志取证截止 ' + timestamp(through);
    const text = [conclusion, timing, origin, window, ...backlog.map(sampleLine),
      ...(recovery ? [jobSampleLine(recovery)] : []), scope].join('\n');
    projectRefundCard(admission, transport, incident, { id: card, title: '商家退款 · 复查结果', text, refund: { summary } }, message);
    observer.recheckProjected(card);
  }
}

export class ManagedRefundObserver {
  private timer?: NodeJS.Timeout;
  private recheckTimer?: NodeJS.Timeout;
  private work?: Promise<void>;
  private recheckWork?: Promise<void>;
  private stopping = false;
  private retryObservationAt = 0;

  constructor(private observer: RefundObserver, private config: ObserverConfig, private admission: PilotAdmission,
    private transport: State, private assertHeld: () => void, private poll = pollRefundObserver, private queue?: RefundQueue,
    private readRecheck = readRefundEvidence) {}

  scheduleRecheck(click: MatterClick): CardResult {
    if (!click.recheck || !this.canContinue() || !this.admission.ownerPrivateChatConfirmed()) return 'rejected';
    const card = this.transport.matterCard(click);
    if (!card?.refund?.recheck || !card.anchor) return 'rejected';
    const due = Math.floor(Date.now() / 1000) + refundRecheckMinutes * 60;
    return this.observer.scheduleRecheck(card.id, card.anchor, click.message, due);
  }

  start(): void {
    if (this.work || this.timer || this.stopping) throw Error('SLS refund observer already started or stopped');
    this.schedule();
    this.scheduleRechecks();
  }

  private schedule(): void {
    let delay = this.queue ? 1_000 : intervalMs;
    this.work = this.cycle().catch(() => {
      console.error('SLS refund cycle unavailable; retained state will be retried');
      if (this.queue) delay = retryMs;
    }).finally(() => {
      this.work = undefined;
      if (!this.stopping) {
        this.timer = setTimeout(() => { this.timer = undefined; this.schedule(); }, delay);
      }
    });
  }

  private scheduleRechecks(): void {
    this.recheckWork = this.recheck().catch(() => {
      console.error('SLS refund recheck unavailable; retained state will be retried');
    }).finally(() => {
      this.recheckWork = undefined;
      if (!this.stopping) this.recheckTimer = setTimeout(() => this.scheduleRechecks(), retryMs);
    });
  }

  private canContinue(): boolean {
    if (this.stopping || this.admission.store.maintenance.paused) return false;
    this.assertHeld();
    return true;
  }

  private async cycle(): Promise<void> {
    if (!this.canContinue()) return;
    if (this.queue) return this.subscriptionCycle(this.queue);
    const caughtUp = await this.poll(this.observer, this.config, { canContinue: () => this.canContinue() });
    if (caughtUp && this.canContinue()) projectRefundNotices(this.observer, this.admission, this.transport);
  }

  private async recheck(): Promise<void> {
    while (this.canContinue() && this.admission.ownerPrivateChatConfirmed()) {
      projectRefundRechecks(this.observer, this.admission, this.transport);
      const now = Math.floor(Date.now() / 1000);
      const due = this.observer.nextRecheck(now);
      if (!due) return;
      const from = Math.max(this.config.binding.start, now - evidenceMaxAgeSeconds);
      const through = now - logDelaySeconds;
      const evidence = await this.readRecheck(this.config, from, through);
      this.assertHeld();
      this.observer.recordRecheck(due, now, from, through, evidence, Math.floor(Date.now() / 1000));
    }
  }

  private async subscriptionCycle(queue: RefundQueue): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const canContinue = () => this.canContinue();
    if (Date.now() >= this.retryObservationAt &&
      (this.observer.nextSample(now, true) || this.observer.notificationReadDue(now - logDelaySeconds) || this.observer.nextClosureCheck(now))) {
      try {
        await this.poll(this.observer, this.config, { canContinue, subscription: true });
      } catch {
        this.retryObservationAt = Date.now() + retryMs;
        console.error('SLS refund evidence unavailable; queue intake continues');
      }
    }
    if (!canContinue()) return;
    projectRefundNotices(this.observer, this.admission, this.transport);
    const delivery = await queue.receive(canContinue);
    if (!delivery || !canContinue()) return;
    this.observer.retainNotification(delivery, Math.floor(Date.now() / 1000));
    await queue.acknowledge(delivery.receipt, canContinue);
  }

  async close(): Promise<void> {
    if (this.stopping) { await Promise.all([this.work, this.recheckWork]); return; }
    this.stopping = true;
    clearTimeout(this.timer);
    clearTimeout(this.recheckTimer);
    await Promise.all([this.work, this.recheckWork]);
    this.observer.close();
  }
}

export function managedRefundObserver(config: ObserverConfig, admission: PilotAdmission, transport: State, assertHeld: () => void,
  queue?: RefundQueue) {
  return new ManagedRefundObserver(new RefundObserver(join(admission.stateDirectory, 'sls-refund'), config.binding),
    config, admission, transport, assertHeld, pollRefundObserver, queue);
}
