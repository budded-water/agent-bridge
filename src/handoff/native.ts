import { attachmentUnavailable, materializeAttachment } from './attachments.js';
import { readBrowserAccessBlocks, parseBrowserAccessBlock, type BrowserAccessBlock } from '../browser-access.js';
import { PermissionSession, PermissionState } from '../permission-state.js';
import { isDeferredFollowupOwner } from './owner-access.js';
import type { NativePermissions } from '../permissions.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, lstatSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import type { Config } from '../config.js';
import { CodexClient } from '../codex/client.js';
import { Bridge } from '../bridge.js';
import { State } from '../state.js';
import { ownerKey, record, type CodexPort, type IncomingMessage, type NativeControlTarget, type ControlDisposition, type NativeActivity } from '../types.js';
import { PilotAdmission } from './gateway.js';
import type { Permit, RequestRecord, VerificationRecord } from './store.js';
import { openOwnerChannel, probeOwner, requestOwner } from './owner-channel.js';
import { journalControl, journalProjection, readJournal } from './journal.js';
import { ProcessObserver, parseProcessObservation, readProcessTable, processState, type ProcessObservation, type ProcessTable } from './processes.js';
import { fingerprint, profileDigest, type VerificationProfiles } from './verification-profile.js';
import { verificationApplicabilityState, verificationDeliveryReference } from './verification-evidence.js';
import { runVerification } from './verification-runner.js';
import { RepairOwner, type RepairReport } from './repair-owner.js';

export interface ManagedCodex extends CodexPort {
  readonly pid?: number;
  start(): Promise<void>;
  close(): Promise<void>;
}
type Outcome = { task: string | null; thread: string | null; turn: string | null; status: string; generation: string };
type SingleNativeReport = {
  version: 1; binding: string; permit: Permit; outcome: Outcome;
  childSettled: true; databaseHash: string | null; checkpoint: string;
  verification?: string;
};
export type NativeReport = SingleNativeReport | RepairReport;
type Owner = { version: 1 | 2; binding: string; permit: Permit; socket: string; pid: number };
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const ownerFile = 'native-owner.json';
const resultFile = 'native-result.json';

function privateFolder(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (lstatSync(path).isSymbolicLink()) throw new Error('Execution directory must be private');
  chmodSync(path, 0o700);
}

function readRecord(path: string): Record<string, unknown> {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) throw new Error('Invalid native evidence file');
  return record(JSON.parse(readFileSync(path, 'utf8')));
}

function publish(path: string, value: unknown): void {
  const temporary = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
}

function binding(gateway: PilotAdmission, request: RequestRecord): string {
  return hash(JSON.stringify({ execution: request.execution, request: request.id, conversation: request.conversation,
    project: request.project, directory: gateway.directory, owner: ownerKey(request.message), message: request.message.id, input: hash(request.input) }));
}

export class NativeExecutions {
  private root: string;
  private active?: NativeOwner | RepairOwner;
  private stopping = false;
  readonly permissions?: PermissionState;

  constructor(private gateway: PilotAdmission, private config: Config, private createCodex?: () => ManagedCodex,
    private profiles: VerificationProfiles = {}, private options: { outerDeadline?: number; nativePermissions?: NativePermissions; codexHome?: string; deferredFollowups?: boolean } = {}) {
    if ((config.allowedTenant && config.allowedTenant !== gateway.scope.tenant) ||
      (config.accessMode === 'allowlist' && !config.allowedUsers.includes(gateway.scope.operator)) ||
      config.projects[gateway.scope.pilot] !== gateway.directory) throw new Error('Native configuration does not admit the pilot');
    if (options.nativePermissions) this.permissions = new PermissionState(gateway.stateDirectory, { tenant: gateway.scope.tenant, user: gateway.scope.operator, chat: gateway.scope.chat }, config.codexExecutable, options.codexHome);
    this.root = join(gateway.stateDirectory, 'executions');
    privateFolder(this.root);
  }

  private folder(execution: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(execution)) throw new Error('Invalid execution identity');
    return join(this.root, execution);
  }

  private owner(execution: string): Owner {
    const folder = this.folder(execution);
    if (lstatSync(folder).isSymbolicLink()) throw new Error('Invalid execution directory');
    const value = readRecord(join(folder, ownerFile));
    const permit = record(value.permit);
    if (value.version !== (this.gateway.store.repairs.get(execution) ? 2 : 1) || permit.execution !== execution || typeof permit.token !== 'string' || typeof value.socket !== 'string' ||
      !Number.isSafeInteger(value.pid) || typeof value.binding !== 'string') throw new Error('Invalid native owner');
    const request = this.gateway.store.ownedRequest(permit as Permit);
    if (binding(this.gateway, request) !== value.binding) throw new Error('Native owner binding changed');
    return value as unknown as Owner;
  }

  evidence(execution: string): NativeReport {
    const owner = this.owner(execution);
    const value = readRecord(join(this.folder(execution), resultFile));
    const permit = record(value.permit);
    const outcome = record(value.outcome);
    if (value.version !== owner.version || value.binding !== owner.binding || permit.execution !== execution || permit.token !== owner.permit.token ||
      value.childSettled !== true || typeof value.checkpoint !== 'string' || typeof outcome.status !== 'string' ||
      typeof outcome.generation !== 'string' || !['completed', 'interrupted', 'unknown'].includes(outcome.status) ||
      ![outcome.task, outcome.thread, outcome.turn].every(item => item === null || typeof item === 'string') ||
      (outcome.status === 'completed' && (!outcome.thread || !outcome.turn || !outcome.generation))) throw new Error('Invalid native terminal evidence');
    if (owner.version === 2) {
      const goal = this.gateway.store.repairs.get(execution)!;
      if (!goal.status || value.repair !== this.gateway.store.repairs.binding(execution) ||
        hash(readFileSync(join(this.folder(execution), 'repair-manifest.json'))) !== value.repair) throw new Error('Repair manifest is missing or changed');
      for (const attempt of goal.attempts) {
        if (!attempt.native || JSON.stringify(readRecord(join(this.folder(execution), 'attempts', attempt.id, resultFile))) !== JSON.stringify(attempt.native) ||
          (attempt.native.databaseHash !== null && hash(readFileSync(join(this.folder(execution), 'attempts', attempt.id, 'bridge.db'))) !== attempt.native.databaseHash)) {
          throw new Error('Repair attempt evidence changed');
        }
      }
      const last = goal.attempts.at(-1)?.native;
      if (JSON.stringify(outcome) !== JSON.stringify(last?.outcome ?? { task: null, thread: null, turn: null, status: 'interrupted', generation: '' }) ||
        value.databaseHash !== (last?.databaseHash ?? null)) throw new Error('Repair outcome binding changed');
      return value as unknown as RepairReport;
    }
    const database = join(this.folder(execution), 'bridge.db');
    if (value.databaseHash !== null) {
      if (typeof value.databaseHash !== 'string' || lstatSync(database).isSymbolicLink() || hash(readFileSync(database)) !== value.databaseHash) throw new Error('Native journal evidence changed');
    } else if (outcome.task !== null || outcome.status !== 'interrupted') throw new Error('Missing native journal evidence');
    const verification = this.gateway.store.verification(execution);
    if (verification && (['planned', 'running'].includes(verification.phase) ||
      value.verification !== this.gateway.store.verificationBinding(execution))) throw new Error('Missing or changed verification handoff');
    if (!verification && value.verification !== undefined) throw new Error('Unselected verification handoff');
    return value as unknown as SingleNativeReport;
  }

  apply(execution: string): NativeReport {
    const report = this.evidence(execution);
    const reference = 'native-checkpoint/' + report.checkpoint;
    if (report.outcome.thread) this.gateway.store.nativeSnapshot(report.permit, {
      thread: report.outcome.thread, turn: report.outcome.turn, generation: report.outcome.generation,
    }, report.version === 2 ? this.gateway.store.repairs.get(execution)?.attempts.at(-1)?.id : undefined);
    if (this.gateway.store.verification(execution)?.phase === 'unknown' || this.gateway.store.repairs.get(execution)?.status === 'unknown') {
      this.gateway.uncertain(report.permit, 'verification_unconfirmed');
    } else if (report.outcome.status === 'completed' || report.outcome.status === 'interrupted') {
      this.gateway.terminal(report.permit, { status: report.outcome.status, processSettled: true, reference,
        unsubmittedTurn: report.outcome.status === 'interrupted' && report.outcome.turn === null });
    } else this.gateway.uncertain(report.permit, 'completion_unconfirmed');
    return report;
  }

  async recover(): Promise<{ execution: string; status: 'settled' | 'live' | 'unknown' }[]> {
    const recovered: { execution: string; status: 'settled' | 'live' | 'unknown' }[] = [];
    for (const execution of this.gateway.store.unsettled()) {
      try {
        this.apply(execution.id);
        recovered.push({ execution: execution.id, status: this.gateway.store.execution(execution.id)?.status === 'unknown' ? 'unknown' : 'settled' });
        continue;
      } catch { /* A live owner may still be producing its checkpoint. */ }
      try {
        await this.inspect(execution.id);
        recovered.push({ execution: execution.id, status: 'live' });
      } catch {
        this.recoverReferences(execution.id);
        this.gateway.store.ownerUnconfirmed(execution.id);
        recovered.push({ execution: execution.id, status: 'unknown' });
      }
    }
    return recovered;
  }

  async poll(now = Date.now()): Promise<void> {
    for (const execution of this.gateway.store.unsettled()) {
      try { this.apply(execution.id); continue; } catch { /* A running owner has no sealed checkpoint yet. */ }
      const ownerMissing = () => {
        try { lstatSync(join(this.folder(execution.id), ownerFile)); return false; }
        catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
      };
      if (ownerMissing()) {
        this.gateway.store.expireUnpublishedOwner(execution.id, now, ownerMissing);
        continue;
      }
      try { await this.inspect(execution.id); }
      catch { this.recoverReferences(execution.id); this.gateway.store.ownerUnconfirmed(execution.id); }
    }
  }

  async run(permit: Permit): Promise<NativeReport> {
    if (this.active) throw new Error('Native executor already owns a task');
    const request = this.gateway.store.ownedRequest(permit);
    const folder = this.folder(request.execution);
    privateFolder(folder);
    const release = await lockfile.lock(folder, { retries: 0, stale: 10_000 });
    try {
      try {
        lstatSync(join(folder, ownerFile));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        this.gateway.store.startableRequest(permit);
        if (request.message.chatType === 'group' && !this.config.enableGroups) throw new Error('Native configuration does not admit the pilot chat');
        if ((request.message.chatType === 'group' || request.message.imageKeys?.length || request.message.attachment) &&
          !this.gateway.store.reference(request.execution, request.message)?.context) throw new Error('Missing retained message references');
        const factory = () => this.createCodex?.() ?? new CodexClient(this.config.codexExecutable, [], 30_000, this.config.codexReasoningEffort);
        const retry = this.gateway.store.permissionRetry(request.execution);
        if (retry) {
          if (!this.permissions) throw Error('Native retry policy unavailable');
          const source = this.evidence(retry.sourceExecution), projection = await this.projection(retry.sourceExecution);
          if (source.checkpoint !== retry.checkpoint || source.outcome.thread !== retry.review.thread || source.outcome.turn !== retry.review.turn || source.outcome.generation !== retry.generation ||
            !projection.reviews?.some(x => x.generation === retry.generation && x.body === JSON.stringify(retry.review))) throw Error('Native denial evidence differs');
        }
        const browserRetry = this.gateway.store.browserRetry(request.execution);
        if (browserRetry) {
          this.gateway.store.assertBrowserRetryCurrent(request.execution);
          const source = this.evidence(browserRetry.sourceExecution), projection = await this.projection(browserRetry.sourceExecution);
          if (source.checkpoint !== browserRetry.checkpoint || source.outcome.generation !== browserRetry.generation || source.outcome.thread !== browserRetry.thread ||
            source.outcome.turn !== browserRetry.turn || JSON.stringify(projection.accessBlocks) !== JSON.stringify(browserRetry.blocks)) throw Error('Browser source evidence differs');
        }
        const permissions = this.permissions && request.message.chatType === 'p2p' ? new PermissionSession(this.options.nativePermissions!, this.permissions, request.execution, retry?.review) : undefined;
        const delivery = this.gateway.store.deliveryForContinuation(request.id);
        const verification = delivery && this.gateway.store.verification(delivery.execution);
        const checkStart = delivery && verification ? async () => {
          if (verificationDeliveryReference(verification) !== delivery.reference ||
            await verificationApplicabilityState(verification, this.profiles) !== 'unchanged' ||
            !this.deliverySourceMatches(delivery.execution, verification, request)) {
            return '交付证据已变化或无法核实，续接未启动。\n/delivery ' + delivery.execution;
          }
          try { this.gateway.store.startableRequest(permit); }
          catch { return '续接的启动权限已失效，没有启动本轮模型任务。'; }
        } : undefined;
        this.active = this.gateway.store.repairs.get(request.execution)
          ? new RepairOwner(this.gateway, this.config, request, permit, folder, binding(this.gateway, request), factory, this.profiles, this.options.outerDeadline, permissions)
          : new NativeOwner(this.gateway, this.config, request, permit, folder, factory(), this.profiles, permissions, this.options.deferredFollowups === true);
        if (this.stopping) await this.active.stop();
        try {
          if (this.active instanceof NativeOwner) await this.active.run(checkStart);
          else await this.active.run();
        }
        catch (failure) {
          try { return this.apply(permit.execution); }
          catch { this.gateway.store.ownerUnconfirmed(permit.execution); throw failure; }
        }
        return this.apply(permit.execution);
      }
      return this.apply(permit.execution);
    } finally {
      this.active = undefined;
      await release();
    }
  }

  private deliverySourceMatches(execution: string, verification: VerificationRecord, request: RequestRecord): boolean {
    try {
      const source = this.evidence(execution);
      return source.version === 1 && source.verification === fingerprint(JSON.stringify(verification)) &&
        source.outcome.status === 'completed' && source.outcome.thread === this.gateway.store.conversationThread(request.conversation) &&
        this.gateway.store.execution(execution)?.evidence === 'native-checkpoint/' + source.checkpoint;
    } catch { return false; }
  }

  async relay(execution: string, message: IncomingMessage, target: NativeControlTarget): Promise<ControlDisposition> {
    const owner = this.owner(execution);
    const value = await requestOwner(owner.socket, owner.permit.token, execution, { op: 'control', message, target });
    if (!['dispatching', 'accepted', 'stopping', 'sent', 'rejected', 'unknown'].includes(String(value.status))) throw new Error('Invalid control outcome');
    return value.status as ControlDisposition;
  }

  async control(execution: string, message: IncomingMessage): Promise<Record<string, unknown>> {
    const snapshot = await this.inspect(execution);
    const target = { generation: snapshot.generation, thread: snapshot.thread, turn: snapshot.turn };
    if (Object.values(target).some(value => typeof value !== 'string' || !value)) throw new Error('Native control target is not ready');
    return { status: await this.relay(execution, message, target as NativeControlTarget) };
  }

  async controlResult(execution: string, message: IncomingMessage): Promise<ControlDisposition | undefined> {
    const owner = this.owner(execution);
    try {
      const value = await requestOwner(owner.socket, owner.permit.token, execution, { op: 'control-result', tenant: message.tenant, id: message.id });
      return value.status as ControlDisposition | undefined;
    } catch {
      const report = this.evidence(execution);
      if (!report.databaseHash) return 'rejected';
      const goal = this.gateway.store.repairs.get(execution);
      if (goal) {
        for (const attempt of goal.attempts) { try { const result = journalControl(join(this.folder(execution), 'attempts', attempt.id, 'bridge.db'), message); if (result) return result; } catch { /* Prelaunch attempts have no journal. */ } }
        return 'rejected';
      }
      return journalControl(join(this.folder(execution), 'bridge.db'), message) ?? 'rejected';
    }
  }

  async projection(execution: string) {
    const owner = this.owner(execution);
    let sealed = false;
    let checkpoint: string | null = null;
    let outcome: Record<string, unknown>;
    try { const report = this.evidence(execution); sealed = true; checkpoint = report.checkpoint; outcome = report.outcome; }
    catch { outcome = await this.inspect(execution); }
    if (this.gateway.store.repairs.get(execution)?.attempts.length === 0) return { sealed, checkpoint, outcome, messages: [], prompts: [] };
    const path = this.journalPath(execution);
    let projection;
    try { projection = journalProjection(path); }
    catch (error) { if (!outcome.task) return { sealed, checkpoint, outcome, messages: [], prompts: [] }; throw error; }
    const request = this.gateway.store.ownedRequest(owner.permit);
    const task = projection.task;
    if (!task || task.id !== outcome.task || task.owner !== ownerKey(request.message) || task.trigger !== request.message.id ||
      task.directory !== this.gateway.directory || task.thread !== outcome.thread || task.turn !== outcome.turn) throw new Error('Native projection identity changed');
    for (const row of projection.messages) if (row.approval) {
      const p = row.approval, prompt = projection.prompts.find(item => item.id === p.prompt);
      if (request.message.chatType !== 'p2p' || p.task !== task.id || p.tenant !== request.message.tenant || p.chat !== request.message.chat ||
        p.chat !== row.chat || row.prompt_id !== p.prompt || prompt?.expires !== p.expires ||
        p.target.thread !== outcome.thread || p.target.turn !== outcome.turn || p.target.generation !== outcome.generation) throw new Error('Approval presentation binding changed');
    }
    if (projection.accessBlocks?.some(b => b.task !== task.id || b.generation !== outcome.generation)) throw Error('Browser observation binding differs');
    const goal = this.gateway.store.repairs.get(execution);
    const priorPrompts = goal ? goal.attempts.slice(0, -1).flatMap(a => {
      const path = join(this.folder(execution), 'attempts', a.id, 'bridge.db');
      if (!a.native?.databaseHash || hash(readFileSync(path)) !== a.native.databaseHash) throw new Error('Prior attempt journal changed');
      return journalProjection(path).prompts;
    }) : [];
    return { ...projection, prompts: [...priorPrompts, ...projection.prompts], sealed, checkpoint, outcome,
      messages: projection.messages.filter(row => (!row.final || sealed) &&
        !(row.final && goal && ['stopped', 'incomplete', 'unknown'].includes(goal.status ?? '')) &&
        (!(row.transient || row.prompt_id) || (!sealed && ['queued', 'running'].includes(String(outcome.status))))) };
  }

  async deliveryReady(execution: string, id: string): Promise<boolean> {
    const owner = this.owner(execution);
    const value = await requestOwner(owner.socket, owner.permit.token, execution, { op: 'delivery-ready', id });
    return value.ready === true;
  }

  async progress(execution: string): Promise<{ live: boolean; activity?: NativeActivity; startedAt?: number; finishedAt?: number; accessBlocks?: BrowserAccessBlock[] }> {
    const row = this.gateway.store.execution(execution);
    if (!row || row.status === 'unknown') throw new Error('Progress cannot confirm this execution');
    const owner = this.owner(execution);
    if (row.status !== 'active') {
      const report = this.evidence(execution);
      if (report.outcome.status !== row.status) throw new Error('Terminal execution evidence differs');
      if (!report.databaseHash) return { live: false };
      const timing = readJournal(this.journalPath(execution), db => {
        const columns = (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(c => c.name);
        const fields = ['execution_at', 'finished_at'].map(name => columns.includes(name) ? name : `NULL AS ${name}`);
        const row = db.prepare(`SELECT ${fields.join(',')} FROM tasks WHERE id=?`).get(report.outcome.task!) as { execution_at: number | null; finished_at: number | null } | undefined;
        return { ...row, accessBlocks: readBrowserAccessBlocks(db, report.outcome.task!, report.outcome.generation) };
      });
      return { live: false, accessBlocks: timing.accessBlocks, ...(timing?.execution_at && { startedAt: timing.execution_at }), ...(timing?.finished_at && { finishedAt: timing.finished_at }) };
    }
    const attempt = this.gateway.store.repairs.get(execution)?.attempts.at(-1)?.id;
    const value = await requestOwner(owner.socket, owner.permit.token, execution, { op: 'progress' });
    if (value.pid !== owner.pid || value.execution !== execution || value.attempt !== attempt ||
      this.gateway.store.repairs.get(execution)?.attempts.at(-1)?.id !== attempt || this.gateway.store.execution(execution)?.status !== 'active') throw new Error('Progress owner or attempt changed');
    if (value.activity === null) return { live: true };
    const a = record(value.activity);
    if (!['task', 'thread', 'turn', 'generation', 'stage'].every(k => typeof a[k] === 'string' && String(a[k]).length <= 200) ||
      !a.task || !a.generation || !a.stage || !Number.isSafeInteger(a.startedAt) || Number(a.startedAt) <= 0 ||
      !(a.lastEventAt === null || (Number.isSafeInteger(a.lastEventAt) && Number(a.lastEventAt) > 0)) || !Array.isArray(a.prompts) || a.prompts.length > 20 ||
      a.prompts.some(p => { const v = record(p); return typeof v.token !== 'string' || !/^[a-f0-9]{8}$/.test(v.token) || !['approval', 'question'].includes(String(v.kind)) || !Number.isSafeInteger(v.expires); })) throw new Error('Invalid activity');
    const request = this.gateway.store.ownedRequest(owner.permit);
    const task = readJournal(this.journalPath(execution), db => db.prepare(`SELECT tasks.id,sessions.owner,trigger_message AS trigger,directory,thread,turn
      FROM tasks JOIN sessions ON sessions.id=tasks.session WHERE tasks.id=?`).get(String(a.task)) as
      { owner: string; trigger: string; directory: string; thread: string | null; turn: string | null } | undefined);
    if (!task || a.generation !== value.generation || task.owner !== ownerKey(request.message) || task.trigger !== request.message.id ||
      task.directory !== this.gateway.directory || (a.thread && task.thread !== a.thread) || (a.turn && task.turn !== a.turn)) throw new Error('Activity identity differs');
    let accessBlocks: BrowserAccessBlock[] | undefined;
    if (a.accessBlocks !== undefined) {
      if (!Array.isArray(a.accessBlocks) || a.accessBlocks.length > 10) throw Error('Invalid browser observations');
      accessBlocks = a.accessBlocks.map(parseBrowserAccessBlock);
    }
    if (accessBlocks?.some(b => b.task !== a.task || b.generation !== a.generation)) throw Error('Browser activity binding differs');
    return { live: true, activity: { ...a, accessBlocks } as unknown as NativeActivity, accessBlocks };
  }

  async inspect(execution: string): Promise<Record<string, unknown>> {
    const owner = this.owner(execution);
    const snapshot = await probeOwner(owner.socket, owner.permit.token, execution);
    if (snapshot.pid !== owner.pid || snapshot.execution !== execution) throw new Error('Owner identity changed');
    if (typeof snapshot.thread === 'string' && snapshot.thread && typeof snapshot.generation === 'string' && snapshot.generation &&
      (snapshot.turn === null || typeof snapshot.turn === 'string')) this.gateway.store.nativeSnapshot(owner.permit, {
      thread: snapshot.thread, turn: snapshot.turn, generation: snapshot.generation,
    }, owner.version === 2 && typeof snapshot.attempt === 'string' ? snapshot.attempt : undefined);
    return snapshot;
  }

  async diagnostics(execution: string) {
    const checkedAt = Date.now();
    let owner: Owner;
    try { owner = this.owner(execution); } catch {
      return { checkedAt, connection: 'unverified' as const, sealed: false, sealedOutcome: null, recoveryEligible: false, processes: null };
    }
    let connection: 'reachable' | 'unverified' = 'unverified';
    try {
      const snapshot = await requestOwner(owner.socket, owner.permit.token, execution, { op: 'diagnostic' });
      if (snapshot.pid === owner.pid && snapshot.execution === execution) connection = 'reachable';
    } catch { /* An unavailable socket does not prove process settlement. */ }
    let sealed = false, sealedOutcome: 'completed' | 'interrupted' | 'unknown' | null = null;
    try { const report = this.evidence(execution); sealed = report.childSettled && Boolean(report.databaseHash); if (sealed) sealedOutcome = report.outcome.status as Exclude<typeof sealedOutcome, null>; } catch { /* Missing or changed evidence remains unverified. */ }
    let observation: ProcessObservation | null = null, table: ProcessTable | null = null;
    try { observation = parseProcessObservation(readRecord(this.gateway.store.repairs.get(execution)
      ? join(this.journalPath(execution), '..', 'native-processes.json') : join(this.folder(execution), 'native-processes.json')), owner.binding); } catch { /* Legacy or invalid process metadata has no authority. */ }
    if (observation) { try { table = await readProcessTable(); } catch { /* OS observation is unavailable. */ } }
    const processes = observation && { currentAvailable: Boolean(table), observedAt: observation.observedAt, available: observation.available, truncated: observation.truncated,
      owner: processState(observation.owner, table), native: processState(observation.native, table),
      descendants: observation.descendants.map(value => ({ pid: value.pid, state: processState(value, table) })) };
    return { checkedAt, connection, sealed, sealedOutcome, recoveryEligible: owner.version === 1 && sealed && sealedOutcome === 'unknown' && connection !== 'reachable', processes };
  }

  async recoveryCheckpoint(execution: string): Promise<string> {
    if (this.gateway.store.repairs.get(execution)) throw new Error('Repair goals require local attempt/process inspection');
    let reachable = false;
    try { await this.inspect(execution); reachable = true; } catch { /* A sealed report is still required below. */ }
    if (reachable) throw new Error('Native owner is still reachable');
    const report = this.evidence(execution);
    if (report.outcome.status !== 'unknown' || !report.databaseHash) throw new Error('Missing sealed uncertain native evidence');
    if (report.outcome.thread) this.gateway.store.nativeSnapshot(report.permit, {
      thread: report.outcome.thread, turn: report.outcome.turn, generation: report.outcome.generation,
    });
    return report.checkpoint;
  }

  recoverReferences(execution: string): void {
    try {
      const owner = this.owner(execution);
      const request = this.gateway.store.ownedRequest(owner.permit);
      const task = journalProjection(this.journalPath(execution)).task;
      if (!task || task.owner !== ownerKey(request.message) || task.trigger !== request.message.id || task.directory !== this.gateway.directory || !task.thread) return;
      this.gateway.store.nativeSnapshot(owner.permit, { thread: task.thread, turn: task.turn, generation: null },
        owner.version === 2 ? this.gateway.store.repairs.get(execution)?.attempts.at(-1)?.id : undefined);
    } catch { /* Missing or conflicting journal identity cannot supply a conversation reference. */ }
  }

  private journalPath(execution: string): string {
    const goal = this.gateway.store.repairs.get(execution);
    const attempt = goal?.attempts.at(-1);
    if (goal && !attempt) throw new Error('Repair native attempt has not started');
    return attempt ? join(this.folder(execution), 'attempts', attempt.id, 'bridge.db') : join(this.folder(execution), 'bridge.db');
  }

  stop(): Promise<void> { this.stopping = true; return this.active?.stop() ?? Promise.resolve(); }
  closePermissions(): void { this.permissions?.close(); }
}

class NativeOwner {
  private state?: State;
  private bridge?: Bridge;
  private timer?: NodeJS.Timeout;
  private stopping = false;
  private closing?: Promise<void>;
  private outcome: Outcome;
  private processes?: ProcessObserver;
  private verifying = false;
  private verificationAbort = new AbortController();

  constructor(private gateway: PilotAdmission, private config: Config, private request: RequestRecord,
    private permit: Permit, private folder: string, private codex: ManagedCodex, private profiles: VerificationProfiles, private permissions?: PermissionSession,
    private deferredFollowups = false) {
    this.outcome = { task: null, thread: null, turn: null, status: 'interrupted', generation: '' };
  }

  private snapshot() {
    const current = this.state?.executionForTrigger(this.request.message.id, ownerKey(this.request.message));
    if (current) this.outcome = { task: current.id, thread: current.thread, turn: current.turn, status: current.status, generation: this.codex.generation };
    return { execution: this.permit.execution, pid: process.pid, ...this.outcome,
      messages: this.state?.pending().filter(row => this.state!.deliveryReady(row.id)).slice(0, 4)
        .map(row => ({ id: row.id, chat: row.chat, body: row.body.slice(0, 2000), truncated: row.body.length > 2000 })) ?? [] };
  }

  async run(checkStart?: () => Promise<string | undefined>): Promise<void> {
    const channel = await openOwnerChannel(this.permit.token, this.permit.execution, async incoming => {
      if (incoming.op === 'diagnostic') return { execution: this.permit.execution, pid: process.pid };
      if (incoming.op === 'progress') return { execution: this.permit.execution, pid: process.pid, generation: this.codex.generation, activity: this.bridge?.progress() ?? null };
      if (incoming.op === 'control-result') {
        if (typeof incoming.tenant !== 'string' || typeof incoming.id !== 'string' || !this.state) throw new Error('Invalid control lookup');
        return { status: journalControl(join(this.folder, 'bridge.db'), { tenant: incoming.tenant, id: incoming.id }) };
      }
      if (incoming.op === 'delivery-ready') {
        return { ready: typeof incoming.id === 'string' && !this.stopping && Boolean(this.state?.deliveryReady(incoming.id)) };
      }
      if (incoming.op === 'control') {
        const message = record(incoming.message), target = record(incoming.target);
        if (['tenant', 'user', 'chat', 'id', 'text'].some(field => typeof message[field] !== 'string') ||
          ['generation', 'thread', 'turn'].some(field => typeof target[field] !== 'string' || !target[field]) ||
          !/^\/(?:status(?:\s|$)|stop(?:\s|$)|steer\s|approve(?:-save)?\s|reject\s|answer\s)/.test(String(message.text).trimStart()) || !this.bridge || !this.state || this.stopping) throw new Error('Invalid live control');
        const control = message as unknown as IncomingMessage;
        const nativeTarget = target as unknown as NativeControlTarget;
        const saved = this.state.beginRelayedControl(control, nativeTarget);
        if (!saved.fresh) return { status: saved.status };
        const waitingVerification = this.gateway.store.verification(this.permit.execution)?.phase === 'planned' && this.snapshot().status === 'completed';
        if (this.verifying || waitingVerification) {
          const allowed = ownerKey(control) === ownerKey(this.request.message) &&
            nativeTarget.thread === this.outcome.thread && nativeTarget.turn === this.outcome.turn && nativeTarget.generation === this.codex.generation;
          const status = allowed && control.text.trim() === '/stop' ? 'stopping' : 'rejected';
          this.state.relayedControlResult(control, status);
          if (status === 'stopping') this.verificationAbort.abort();
          return { status };
        }
        const status = await this.bridge.relayControl(control, nativeTarget);
        this.state.relayedControlResult(control, status);
        return { status };
      }
      if (incoming.op !== undefined || incoming.message !== undefined) throw new Error('Unrecognized owner operation');
      return this.snapshot();
    });
    const marker: Owner = { version: 1, binding: binding(this.gateway, this.request), permit: this.permit, socket: channel.path, pid: process.pid };
    try {
      writeFileSync(join(this.folder, ownerFile), JSON.stringify(marker), { mode: 0o600, flag: 'wx' });
      this.gateway.store.confirmOwnerPublication(this.permit);
    } catch (error) {
      await channel.close();
      throw error;
    }
    try {
      if (checkStart && await checkStart()) return;
      if (this.stopping) return;
      this.gateway.store.startableRequest(this.permit);
      await this.codex.start();
      if (this.stopping) return;
      this.gateway.store.startableRequest(this.permit);
      this.state = new State(this.folder);
      const config: Config = { ...this.config, allowedTenant: this.gateway.scope.tenant, stateDirectory: this.folder,
        projects: { [this.gateway.scope.pilot]: this.gateway.directory }, projectRouting: this.config.projectRouting === 'workspace' ? 'workspace' : 'manual' };
      const session = this.state.select(this.request.message, this.gateway.scope.pilot, this.gateway.directory);
      const thread = this.gateway.store.conversationThread(this.request.conversation);
      if (thread) this.state.setThread(session.id, thread);
      this.bridge = new Bridge(config, this.state, this.codex, {
        context: async (session, source) => {
          const saved = this.gateway.store.reference(this.permit.execution, { tenant: session.tenant, id: source.id });
          if (!saved?.context) throw new Error('Missing retained message references');
          const { attachmentBytes, ...context } = saved.context;
          if (source.hasAttachment && this.request.message.attachment && attachmentBytes !== undefined) {
            try { context.file = materializeAttachment(this.gateway.stateDirectory, this.permit.execution, this.request.message.attachment, attachmentBytes); }
            catch { context.note = attachmentUnavailable; }
          }
          return context;
        },
      }, this.permissions, {
        prepare: checkStart,
        dispatch: send => this.gateway.store.dispatchTurn(this.permit, send,
          this.deferredFollowups && isDeferredFollowupOwner(this.gateway.scope, this.config, this.request.message)),
      });
      this.state.transaction(() => {
        if (!this.state!.remember(this.request.message)) throw new Error('Assigned request already exists');
        const { id, chatType, createTime, parentId, imageKeys, attachment } = this.request.message;
        this.state!.enqueue(session.id, this.request.input, {
          id, chatType, createTime, parentId, imageCount: imageKeys?.length, ...(attachment ? { hasAttachment: true } : {}),
        }, undefined, undefined, true);
      });
      const settled = new Promise<void>(resolve => {
        this.timer = setInterval(() => {
          this.snapshot();
          if (!['queued', 'running'].includes(this.outcome.status)) resolve();
        }, 10);
      });
      if (this.codex.pid) {
        this.processes = new ProcessObserver(join(this.folder, 'native-processes.json'), marker.binding, process.pid, this.codex.pid);
        await this.processes.start();
      }
      this.bridge.kick();
      await settled;
      const selection = this.gateway.store.verification(this.permit.execution);
      if (selection) {
        if (this.outcome.status !== 'completed' || this.stopping) this.gateway.store.finishVerification(this.permit);
        else {
          this.gateway.store.beginVerification(this.permit);
          this.verifying = true;
          const profile = Object.hasOwn(this.profiles, selection.profile) ? this.profiles[selection.profile] : undefined;
          const observation = profile && profileDigest(profile) === selection.digest
            ? await runVerification(profile, this.verificationAbort.signal)
            : { status: 'unverified' as const, cleanupSettled: true, code: null, signal: null,
              reason: 'Selected trusted profile is unavailable or changed', observedAt: Date.now() };
          this.gateway.store.finishVerification(this.permit, observation);
          this.verifying = false;
        }
      }
    } finally {
      try {
        clearInterval(this.timer);
        try { await this.close(); } finally { await this.processes?.stop(); }
        await channel.close();
        this.snapshot();
        if (this.gateway.store.verification(this.permit.execution)?.phase === 'planned' && this.outcome.status !== 'completed') {
          this.gateway.store.finishVerification(this.permit);
        }
        const hasJournal = Boolean(this.state);
        this.state?.close(); this.state = undefined;
        const outcome = { ...this.outcome, generation: this.codex.generation };
        if (!['completed', 'interrupted'].includes(outcome.status)) outcome.status = 'unknown';
        const report: NativeReport = { version: 1, binding: marker.binding, permit: this.permit, outcome, childSettled: true,
          databaseHash: hasJournal ? hash(readFileSync(join(this.folder, 'bridge.db'))) : null, checkpoint: randomUUID(),
          ...(this.gateway.store.verification(this.permit.execution) ? { verification: this.gateway.store.verificationBinding(this.permit.execution) } : {}) };
        publish(join(this.folder, resultFile), report);
      } finally { await channel.close(); }
    }
  }

  private close(): Promise<void> {
    return this.closing ??= (async () => { await this.bridge?.close(); await this.codex.close(); })();
  }

  stop(): Promise<void> { this.stopping = true; this.verificationAbort.abort(); return this.close(); }
}
