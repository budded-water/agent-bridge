import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { CodexClient } from '../codex/client.js';
import type { ThreadQueueAddParams } from '../codex/generated/v2/ThreadQueueAddParams.js';
import type { ThreadQueueAddResponse } from '../codex/generated/v2/ThreadQueueAddResponse.js';
import type { ThreadReadParams } from '../codex/generated/v2/ThreadReadParams.js';
import type { ThreadTurnsListParams } from '../codex/generated/v2/ThreadTurnsListParams.js';
import type { Config } from '../config.js';
import type { State } from '../state.js';
import { record, type IncomingMessage } from '../types.js';
import type { PilotAdmission } from './gateway.js';
import { isMaintenanceOwner } from './owner-access.js';

const aliasPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/u;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const updatedTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const turnLabels = new Map([
  ['completed', '已结束'], ['failed', '失败'], ['interrupted', '中断'], ['inProgress', '记录中仍为进行中'],
]);
const unknownQueue = (alias: string) => `Codex 会话 · ${alias}\n入队结果尚未确认，请先核对原会话队列。Zhe 不会自动重试。`;
const usage = '发送 /codex-sessions 查看已登记会话，/codex-session 别名 查看进度，/codex-queue 别名 指令 排入下一轮。';

type Binding = { threadId: string; directory: string };
export type PersonalSessions = ReadonlyMap<string, Binding>;
type Client = Pick<CodexClient, 'start' | 'close' | 'request'>;
export type PersonalCodexOptions = { registry: PersonalSessions; connect?: () => Client; assertOwnership?: () => void };

export function personalSessions(value: unknown): PersonalSessions {
  const registry = new Map<string, Binding>();
  if (value === undefined) return registry;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid personal Codex session registry');
  const ids = new Set<string>();
  for (const [alias, raw] of Object.entries(value)) {
    const { threadId, directory } = record(raw);
    if (!aliasPattern.test(alias) || typeof threadId !== 'string' || !uuid.test(threadId) || ids.has(threadId.toLowerCase()) ||
        typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('Invalid personal Codex session entry');
    ids.add(threadId.toLowerCase());
    registry.set(alias, { threadId: threadId.toLowerCase(), directory: resolve(directory) });
  }
  return registry;
}

export class OwnerCodexSessions {
  private work: Promise<void> = Promise.resolve();
  private stopping = false;
  private inFlight?: string;

  readonly registry: PersonalSessions;

  constructor(private admission: PilotAdmission, private config: Config, private state: State, private options?: PersonalCodexOptions) {
    this.registry = options?.registry ?? new Map();
  }

  allows(message: IncomingMessage): boolean {
    return (this.config.allowedTenant === null || this.config.allowedTenant === message.tenant) &&
      isMaintenanceOwner(this.admission.scope, this.config, message);
  }

  receive(message: IncomingMessage) {
    if (!this.allows(message) || message.unsupported || message.imageKeys?.length ||
        message.attachment || message.text.length > 30_000) return { status: 'rejected' as const };
    this.work = this.work.then(() => this.handle(message)).catch(() => {
      console.error('Personal Codex request could not retain its reply');
    });
    return { status: 'personal-codex' as const };
  }

  idle(): Promise<void> { return this.work; }
  stop(): void { this.stopping = true; }

  sync(): void {
    if (!this.ownsGateway()) return;
    const { tenant, operator: user, chat } = this.admission.scope;
    for (const { id, alias } of this.state.personalQueuePending(tenant, user, chat)) {
      if (id !== this.inFlight) this.state.finishPersonalQueue({ tenant, user, chat, id }, unknownQueue(alias));
    }
  }

  private ownsGateway(): boolean {
    if (this.stopping) return false;
    try {
      this.options?.assertOwnership?.();
      return true;
    } catch {
      return false;
    }
  }

  private answer(message: IncomingMessage, text: string): void {
    this.state.send(message.chat, text, { replyTo: message.id });
  }

  private once(message: IncomingMessage, text: string): boolean {
    return this.state.transaction(() => {
      if (!this.state.remember(message)) return false;
      this.answer(message, text);
      return true;
    });
  }

  private async handle(message: IncomingMessage): Promise<void> {
    if (!this.ownsGateway() || this.state.hasSeen(message)) return;
    if (message.text.trim() === '/codex-sessions') {
      const aliases = Array.from(this.registry.keys()).sort().join('、');
      this.once(message, aliases ? `已登记的 Codex 会话 · ${aliases}\n${usage}` : '还没有登记可从飞书访问的 Codex 会话。');
      return;
    }
    const detail = /^\/codex-session\s+([a-z0-9][a-z0-9_-]{0,39})$/u.exec(message.text.trim());
    const queue = /^\/codex-queue[ \t]+([a-z0-9][a-z0-9_-]{0,39})\s+([\s\S]+)$/u.exec(message.text.trim());
    const alias = detail?.[1] ?? queue?.[1];
    const binding = alias && this.registry.get(alias);
    const text = queue?.[2];
    if (!binding || (queue && (!text || text.length > 4000))) {
      this.once(message, usage);
      return;
    }

    if (queue && this.admission.store.maintenance.paused) {
      this.once(message, '网关正在维护，未提交排队指令。');
      return;
    }
    let client: Client | undefined;
    try {
      if (realpathSync(binding.directory) !== binding.directory || !statSync(binding.directory).isDirectory()) {
        throw new Error('Registered Codex directory is unavailable');
      }
      client = this.options?.connect?.() ?? new CodexClient(this.config.codexExecutable, [], 5_000);
      await client.start();
      const read = { threadId: binding.threadId, includeTurns: false } satisfies ThreadReadParams;
      const thread = record(record(await client.request('thread/read', read)).thread);
      if (thread.id !== binding.threadId || typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd) ||
          realpathSync(thread.cwd) !== binding.directory || realpathSync(binding.directory) !== binding.directory) {
        throw new Error('Registered Codex thread does not match its directory');
      }
      if (detail) {
        const params = { threadId: binding.threadId, limit: 1, itemsView: 'notLoaded' } satisfies ThreadTurnsListParams;
        const history = record(await client.request('thread/turns/list', params)).data;
        const turn = Array.isArray(history) ? record(history[0]) : {};
        const status = record(thread.status).type;
        const activity = status === 'active' ? '正在运行' : status === 'idle' ? '空闲' : '实时状态待核实';
        const updatedAt = typeof thread.updatedAt === 'number' && Number.isFinite(thread.updatedAt) ? new Date(thread.updatedAt * 1000) : undefined;
        if (!this.ownsGateway()) return;
        this.once(message, [
          `Codex 会话 · ${alias}`,
          `当前活动 · ${activity}`,
          ...(updatedAt && Number.isFinite(updatedAt.valueOf()) ? [`最后保存 · ${updatedTime.format(updatedAt)}（北京时间）`] : []),
          `最近一轮 · ${turnLabels.get(String(turn.status)) ?? '无可确认记录'}`,
        ].join('\n'));
        return;
      }
      if (!this.ownsGateway()) return;
      if (this.admission.store.maintenance.paused) {
        this.once(message, '网关正在维护，未提交排队指令。');
        return;
      }
      if (!this.state.reservePersonalQueue(message, alias!)) return;
      this.inFlight = message.id;
      const clientUserMessageId = createHash('sha256').update(JSON.stringify([message.tenant, message.id])).digest('hex');
      const params = { threadId: binding.threadId, clientUserMessageId,
        input: [{ type: 'text', text: text!, text_elements: [] }] } satisfies ThreadQueueAddParams;
      const result = await client.request<ThreadQueueAddResponse>('thread/queue/add', params);
      if (!uuid.test(result?.queuedSubmission?.id ?? '') || result.queuedSubmission.clientUserMessageId !== clientUserMessageId) {
        throw new Error('Codex queue acknowledgement does not match');
      }
      if (!this.ownsGateway()) return;
      this.state.finishPersonalQueue(message, `Codex 会话 · ${alias}\nCodex 已确认入队，等待原会话处理。\n队列编号 · ${result.queuedSubmission.id}`);
    } catch {
      if (!this.ownsGateway()) return;
      if (this.inFlight === message.id) this.state.finishPersonalQueue(message, unknownQueue(alias!));
      else this.once(message, '暂时无法核对已登记的 Codex 会话，本次没有提交指令。');
    } finally {
      this.inFlight = undefined;
      await client?.close();
    }
  }
}
