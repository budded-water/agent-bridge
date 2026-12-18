import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { CodexClient } from '../codex/client.js';
import { connectLocalCodex } from '../codex/local-socket.js';
import { confirmLiveStop, interruptLiveTurn, liveCodexCommand, liveCodexHelp, liveSessionState, liveSessionText, parseLiveCodexCommand, staleLiveTurn, steerLiveTurn, type LiveCodexClient } from './personal-live-session.js';
import { codexAliasQuery, codexIdQuery, codexProjectQuery, codexThreadId as uuid } from '../codex/session-queries.js';
import type { ThreadQueueAddParams } from '../codex/generated/v2/ThreadQueueAddParams.js';
import type { ThreadQueueAddResponse } from '../codex/generated/v2/ThreadQueueAddResponse.js';
import type { ThreadListParams } from '../codex/generated/v2/ThreadListParams.js';
import type { ThreadReadParams } from '../codex/generated/v2/ThreadReadParams.js';
import type { ThreadTurnsListParams } from '../codex/generated/v2/ThreadTurnsListParams.js';
import type { Config } from '../config.js';
import type { State } from '../state.js';
import { record, type IncomingMessage } from '../types.js';
import type { PilotAdmission } from './gateway.js';
import { fencedPreview } from '../ux.js';
import { isMaintenanceOwner } from './owner-access.js';
import { isPersonalSummarySource, readSessionSummarySample, renderSessionSummary, sessionSummaryGenerator, type SessionSummaryGenerator } from './personal-session-summary.js';

const aliasPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/u;
const discoverySources = ['cli', 'vscode', 'appServer'] as const;
const discoveryLimit = 10;
const searchPageSize = 25;
const searchPageLimit = 3;
const updatedTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const turnLabels = new Map([
  ['completed', '已结束'], ['failed', '失败'], ['interrupted', '中断'], ['inProgress', '记录中仍为进行中'],
]);
const unknownQueue = (alias: string) => `Codex 会话 · ${alias}\n入队结果尚未确认，请先核对原会话队列。Zhe 不会自动重试。`;
const usage = '发送 /codex-sessions 查看已登记会话，/codex-session 别名 查看进度，/codex-queue 别名 指令 排入下一轮。';

const discoveryUsage = '发送 /codex-sessions 项目 [标题] 查找会话，/codex-session-id 完整ID 查看进度。';

type Binding = { threadId: string; directory: string; liveSocket?: string };
export type PersonalSessions = ReadonlyMap<string, Binding>;
type Client = Pick<CodexClient, 'start' | 'close' | 'request'>;
type DiscoveryProject = { directory: string; summarize: boolean };
export type PersonalCodexOptions = { registry: PersonalSessions; projects?: ReadonlyMap<string, DiscoveryProject>; connect?: () => Client;
  assertOwnership?: () => void; summarize?: SessionSummaryGenerator };

export function personalSessions(value: unknown): PersonalSessions {
  const registry = new Map<string, Binding>();
  if (value === undefined) return registry;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid personal Codex session registry');
  const ids = new Set<string>();
  for (const [alias, raw] of Object.entries(value)) {
    const { threadId, directory, liveSocket } = record(raw);
    if (!aliasPattern.test(alias) || typeof threadId !== 'string' || !uuid.test(threadId) || ids.has(threadId.toLowerCase()) ||
        typeof directory !== 'string' || !isAbsolute(directory) ||
        (liveSocket !== undefined && (typeof liveSocket !== 'string' || !isAbsolute(liveSocket)))) throw new Error('Invalid personal Codex session entry');
    ids.add(threadId.toLowerCase());
    registry.set(alias, { threadId: threadId.toLowerCase(), directory: resolve(directory), ...(liveSocket && { liveSocket }) });
  }
  return registry;
}

export function personalCodexProjects(value: unknown): ReadonlyMap<string, DiscoveryProject> {
  const projects = new Map<string, DiscoveryProject>();
  if (value === undefined) return projects;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid personal Codex project registry');
  for (const [alias, setting] of Object.entries(value)) {
    const details = record(setting);
    const directory = typeof setting === 'string' ? setting : details.directory;
    if (!aliasPattern.test(alias) || typeof directory !== 'string' || !isAbsolute(directory) ||
        (details.summarize !== undefined && typeof details.summarize !== 'boolean')) {
      throw new Error('Invalid personal Codex project entry');
    }
    const canonical = resolve(directory);
    if (canonical === '/') throw new Error('Invalid personal Codex project entry');
    projects.set(alias, { directory: canonical, summarize: details.summarize === true });
  }
  return projects;
}

function verifyDirectory(directory: string): void {
  if (realpathSync(directory) !== directory || !statSync(directory).isDirectory()) {
    throw new Error('Configured Codex directory is unavailable');
  }
}

function discoveryThread(thread: Record<string, unknown>): boolean {
  return discoverySources.some(source => source === thread.source) &&
    thread.ephemeral === false && thread.parentThreadId === null;
}

function savedTime(value: unknown): string | undefined {
  if (typeof value !== 'number') return;
  const time = new Date(value * 1000);
  if (Number.isFinite(time.valueOf())) return updatedTime.format(time);
}

function listTitle(value: unknown): string {
  if (typeof value !== 'string') return '未命名会话';
  const clean = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return Array.from(clean).slice(0, 72).join('') || '未命名会话';
}

export class OwnerCodexSessions {
  private work: Promise<void> = Promise.resolve();
  private readonly liveWork = new Map<string, Promise<void>>();
  private stopping = false;
  private inFlight?: string;

  private readonly registry: PersonalSessions;
  private readonly projects: ReadonlyMap<string, DiscoveryProject>;
  private readonly stopSummary = new AbortController();

  constructor(private admission: PilotAdmission, private config: Config, private state: State, private options?: PersonalCodexOptions) {
    this.registry = options?.registry ?? new Map();
    this.projects = options?.projects ?? new Map();
  }

  get enabled(): boolean { return this.registry.size > 0 || this.projects.size > 0; }

  help(): string[] {
    return [
      '- `/codex-sessions` 查看可查询项目和已登记别名',
      ...(this.projects.size ? ['- `/codex-sessions 项目 [标题]` 查找会话', '- `/codex-session-id 完整ID` 查看进度'] : []),
      ...(this.registry.size ? ['- `/codex-session 别名` 查看进度', '- `/codex-queue 别名 指令` 向已登记会话排队'] : []),
      ...([...this.registry.values()].some(binding => binding.liveSocket) ? ['- `/codex-live 别名` 查看并控制共享 Codex 的当前轮'] : []),
    ];
  }

  allows(message: IncomingMessage): boolean {
    return (this.config.allowedTenant === null || this.config.allowedTenant === message.tenant) &&
      isMaintenanceOwner(this.admission.scope, this.config, message);
  }

  receive(message: IncomingMessage) {
    if (!this.allows(message) || message.unsupported || message.imageKeys?.length ||
        message.attachment || message.text.length > 30_000) return { status: 'rejected' as const };
    const command = message.text.trimStart();
    if (liveCodexCommand.test(command)) {
      if (!this.liveWork.has(message.id)) {
        // A history query or another stop's terminal observation must not delay a live request.
        const work = this.handleLive(message, command).catch(() => {
          console.error('Personal Codex live request could not retain its reply');
        }).finally(() => this.liveWork.delete(message.id));
        this.liveWork.set(message.id, work);
      }
    } else {
      this.work = this.work.then(() => this.handle(message)).catch(() => {
        console.error('Personal Codex request could not retain its reply');
      });
    }
    return { status: 'personal-codex' as const };
  }

  async idle(): Promise<void> { await Promise.all([this.work, ...this.liveWork.values()]); }
  stop(): void {
    this.stopping = true;
    this.stopSummary.abort();
  }

  sync(): void {
    if (!this.ownsGateway()) return;
    const { tenant, operator: user, chat } = this.admission.scope;
    for (const { id, alias } of this.state.personalQueuePending(tenant, user, chat)) {
      if (id !== this.inFlight) this.state.finishPersonalQueue({ tenant, user, chat, id }, unknownQueue(alias));
    }
    for (const { id, alias, turn, action } of this.state.personalControlPending(tenant, user, chat)) {
      if (!this.liveWork.has(id)) this.state.finishPersonalControl({ tenant, user, chat, id },
        `Codex 会话 · ${alias}\n轮次 · ${turn}\n${action === 'stop' ? '停止' : '补充'}结果待核实。请用 /codex-live ${alias} 查看。`);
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

  private async list(client: Client, project: string, directory: string, title: string | undefined): Promise<string> {
    verifyDirectory(directory);
    const foldedTitle = title?.toLowerCase() ?? '';
    const pageSize = title ? searchPageSize : discoveryLimit;
    const seen = new Set<string>();
    const rows: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < (title ? searchPageLimit : 1); page++) {
      if (!this.ownsGateway() || !this.admission.ownerPrivateChatConfirmed()) throw new Error('Codex discovery is unavailable');
      const params = { cwd: directory, searchTerm: title, cursor, archived: false, sortKey: 'updated_at', sortDirection: 'desc',
        limit: pageSize, sourceKinds: [...discoverySources], useStateDbOnly: true } satisfies ThreadListParams;
      const response = record(await client.request('thread/list', params));
      if (!Array.isArray(response.data)) throw new Error('Invalid Codex thread list');
      for (const raw of response.data.slice(0, pageSize)) {
        const thread = record(raw);
        if (typeof thread.id !== 'string' || !uuid.test(thread.id) || thread.cwd !== directory || !discoveryThread(thread)) continue;
        // The native search also matches conversation previews, which are outside the title filter.
        if (title && (typeof thread.name !== 'string' ||
            (!thread.name.includes(title) && !thread.name.toLowerCase().includes(foldedTitle)))) continue;
        const id = thread.id.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        rows.push(`${listTitle(thread.name)} · ${savedTime(thread.updatedAt) ?? '保存时间未知'}\n${id}`);
        if (rows.length === discoveryLimit) break;
      }
      const next = response.nextCursor;
      if (typeof next !== 'string' || !next) { cursor = undefined; break; }
      if (next === cursor || rows.length === discoveryLimit) break;
      cursor = next;
    }
    verifyDirectory(directory);
    const limited = title && cursor && rows.length < discoveryLimit ? '本次仅检查了部分候选。可尝试更具体的标题。' : undefined;
    return [
      rows.length ? `项目 ${project} 的近期 Codex 会话（北京时间）` : `项目 ${project} 中没有找到符合条件的会话。`,
      ...(rows.length ? [fencedPreview(rows.join('\n\n')), '复制完整 ID 后发送 /codex-session-id 完整ID 查看进度。'] : []),
      ...(limited ? [limited] : []),
    ].join('\n\n');
  }

  private async progress(client: Client, label: string, thread: Record<string, unknown>, threadId: string): Promise<string> {
    const params = { threadId, limit: 1, itemsView: 'notLoaded' } satisfies ThreadTurnsListParams;
    const history = record(await client.request('thread/turns/list', params)).data;
    const turn = Array.isArray(history) ? record(history[0]) : {};
    const status = record(thread.status).type;
    const activity = status === 'active' ? '正在运行' : status === 'idle' ? '空闲' : '实时状态待核实';
    const updatedAt = savedTime(thread.updatedAt);
    return [
      `Codex 会话 · ${label}`,
      `当前活动 · ${activity}`,
      ...(updatedAt ? [`最后保存 · ${updatedAt}（北京时间）`] : []),
      `最近一轮 · ${turnLabels.get(String(turn.status)) ?? '无可确认记录'}`,
    ].join('\n');
  }

  private async summarize(client: Client, threadId: string, directory: string, allowed: () => boolean): Promise<string> {
    try {
      const sample = await readSessionSummarySample(client, threadId, allowed, text => this.state.redact(text));
      if (!sample.entries.length) return sample.partial ? '最近一轮读取不完整，暂时无法生成进度摘要。' : '最近保存的对话还没有可整理的正文。';
      if (!allowed()) return '';
      verifyDirectory(directory);
      const generate = this.options?.summarize ?? sessionSummaryGenerator(this.config.codexExecutable);
      const answer = await generate(sample.entries, this.stopSummary.signal);
      const summary = renderSessionSummary(answer);
      return sample.partial ? `${summary}\n\n最近一轮只读取了部分已保存记录。` : summary;
    } catch {
      return '暂时无法生成进度摘要。';
    }
  }

  private async handleLive(message: IncomingMessage, text: string): Promise<void> {
    if (!this.ownsGateway() || this.state.hasSeen(message)) return;
    const command = parseLiveCodexCommand(text);
    if (!command) { this.once(message, liveCodexHelp); return; }
    const { alias, action } = command;
    const binding = this.registry.get(alias);
    if (!binding?.liveSocket) { this.once(message, '这个别名尚未登记共享 Codex 控制入口。'); return; }
    if (action !== 'live' && this.admission.store.maintenance.paused) {
      this.once(message, '网关正在维护，未提交实时指令。'); return;
    }
    const heading = `Codex 会话 · ${alias}`;
    const inexact = `${heading}\n目标轮次已结束或无法核对。请用 /codex-live ${alias} 刷新。`;
    let client: LiveCodexClient | undefined;
    let dispatched = false;
    let stopAcknowledged = false;
    try {
      verifyDirectory(binding.directory);
      client = await connectLocalCodex(binding.liveSocket);
      const state = await liveSessionState(client, binding);
      if (!this.ownsGateway()) return;
      if (action === 'live') { this.once(message, liveSessionText(alias, state)); return; }
      if (state.activeTurn !== command.turn) { this.once(message, inexact); return; }
      if (this.admission.store.maintenance.paused) { this.once(message, '网关正在维护，未提交实时指令。'); return; }
      verifyDirectory(binding.directory);
      if (!this.state.reservePersonalControl(message, alias, command.turn, action)) return;
      dispatched = true;
      if (action === 'steer') {
        const accepted = await steerLiveTurn(client, binding.threadId, command.turn, command.text);
        if (accepted?.turnId !== command.turn) throw new Error('The steer acknowledgement does not match its turn');
        if (this.ownsGateway()) this.state.finishPersonalControl(message, `${heading}\n补充已传给指定轮次 · ${command.turn}`);
      } else {
        await interruptLiveTurn(client, binding.threadId, command.turn);
        stopAcknowledged = true;
        if (!this.ownsGateway()) return;
        this.answer(message, `${heading}\n停止请求已发送，等待 Codex 确认 · ${command.turn}`);
        const terminal = await confirmLiveStop(client, binding.threadId, command.turn, () => this.ownsGateway());
        if (this.ownsGateway()) this.state.finishPersonalControl(message, terminal
          ? `${heading}\n目标轮次 · ${terminal} · ${command.turn}` : `${heading}\n停止结果待核实。请用 /codex-live ${alias} 查看。`);
      }
    } catch (error) {
      if (!this.ownsGateway()) return;
      if (action !== 'live' && dispatched) this.state.finishPersonalControl(message,
        !stopAcknowledged && staleLiveTurn(error, command.turn) ? inexact :
          `${heading}\n${action === 'stop' ? '停止' : '补充'}结果待核实。请用 /codex-live ${alias} 查看。`);
      else this.once(message, `${heading}\n暂时无法核对共享 Codex 的实时状态。`);
    } finally {
      client?.close();
    }
  }

  private async handle(message: IncomingMessage): Promise<void> {
    if (!this.ownsGateway() || this.state.hasSeen(message)) return;
    const command = message.text.trim();
    if (command === '/codex-sessions') {
      const aliases = Array.from(this.registry.keys()).sort().join('、');
      const projects = Array.from(this.projects.keys()).sort().join('、');
      this.once(message, [
        aliases ? `已登记的 Codex 会话 · ${aliases}\n${usage}` : '还没有为排队指令登记会话别名。',
        ...(projects ? [`可查询的 Codex 项目 · ${projects}\n${discoveryUsage}`] : []),
      ].join('\n\n'));
      return;
    }
    const discoveryAllowed = () => this.projects.size > 0 && this.admission.ownerPrivateChatConfirmed();
    const discoveryCommand = this.projects.size > 0 && /^\/codex-(?:sessions|session-id)[ \t]/u.test(command);
    let showDiscovery = false;
    if (discoveryCommand) {
      try {
        this.admission.confirmOwnerPrivateChat(message);
        showDiscovery = discoveryAllowed();
      } catch {
        this.once(message, '暂时无法确认这个飞书私聊，请稍后再查询。');
        return;
      }
    }
    const list = codexProjectQuery.exec(command);
    const project = showDiscovery && list ? this.projects.get(list[1]!) : undefined;
    const detail = codexAliasQuery.exec(command);
    const idDetail = codexIdQuery.exec(command);
    const queue = /^\/codex-queue[ \t]+([a-z0-9][a-z0-9_-]{0,39})\s+([\s\S]+)$/u.exec(command);
    const alias = detail?.[1] ?? queue?.[1];
    const binding = alias && this.registry.get(alias);
    const discoveredId = showDiscovery && idDetail?.[1] && uuid.test(idDetail[1]) ? idDetail[1].toLowerCase() : undefined;
    const threadId = (binding && binding.threadId) || discoveredId;
    const text = queue?.[2];
    if ((!project && !threadId) || (queue && (!text || text.length > 4000))) {
      this.once(message, showDiscovery ? `${usage}\n${discoveryUsage}` : usage);
      return;
    }

    if (queue && this.admission.store.maintenance.paused) {
      this.once(message, '网关正在维护，未提交排队指令。');
      return;
    }
    let client: Client | undefined;
    try {
      if (binding) verifyDirectory(binding.directory);
      client = this.options?.connect?.() ?? new CodexClient(this.config.codexExecutable, [], 5_000);
      await client.start();
      if (!this.ownsGateway()) return;
      if (project && list) {
        const result = await this.list(client, list[1]!, project.directory, list[2]?.trim());
        if (this.ownsGateway() && discoveryAllowed()) this.once(message, result);
        return;
      }
      if (!threadId) return;
      const read = { threadId, includeTurns: false } satisfies ThreadReadParams;
      const thread = record(record(await client.request('thread/read', read)).thread);
      if (thread.id !== threadId || typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd)) {
        throw new Error('Codex thread does not match its identity');
      }
      const candidates = discoveredId ? Array.from(this.projects.values()).filter(project => project.directory === thread.cwd) : [];
      if (binding) {
        if (realpathSync(thread.cwd) !== binding.directory) throw new Error('Registered Codex thread does not match its directory');
        verifyDirectory(binding.directory);
      } else if (!discoveryAllowed() || !discoveryThread(thread) || !candidates.length) {
        throw new Error('Codex thread is outside the discovery scope');
      } else {
        verifyDirectory(thread.cwd);
      }
      if (detail || discoveredId) {
        const progress = await this.progress(client, discoveredId ?? alias!, thread, threadId);
        const allowed = () => this.ownsGateway() && discoveryAllowed();
        let summary = '';
        if (candidates.some(project => project.summarize)) {
          summary = isPersonalSummarySource(thread)
            ? await this.summarize(client, threadId, thread.cwd, allowed)
            : '此会话来源仅支持查询已保存状态。';
        }
        if (this.ownsGateway() && (binding || discoveryAllowed())) {
          if (discoveredId) verifyDirectory(thread.cwd);
          this.once(message, summary ? `${summary}\n\n${progress}` : progress);
        }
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
      const params = { threadId, clientUserMessageId,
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
      else this.once(message, project || discoveredId ? '暂时无法核对这个项目中的 Codex 会话。' :
        '暂时无法核对已登记的 Codex 会话，本次没有提交指令。');
    } finally {
      this.inFlight = undefined;
      await client?.close();
    }
  }
}
