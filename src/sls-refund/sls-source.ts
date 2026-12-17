import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { record } from '../types.js';
import {
  alertStatuses, batchSample, channels, freshBacklog, isSecond, mergeBacklogBatch, mergeRecoveryBatch, validBacklog,
  type BacklogBatches, type BacklogSample, type Binding, type Evaluation, type Evidence, type RecoveryBatch, type RecoverySample,
} from './observer.js';

const exec = promisify(execFile);
const maxRows = 100;
const historyStore = 'internal-alert-history';
const runtimeStore = 'service-runtime';
const refundScope = 'managed:local_product_order:native_case_refunds';
const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex');
const recoveryOutcomes = ['completed', 'degraded', 'failed', 'timeout', 'overlap_skipped'] as const;

export type ObserverConfig = { binding: Binding; aliyun?: { executable: string; profile: string } };

function name(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(value);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return allowed.some(option => option === value);
}

function second(value: unknown): number {
  const parsed = typeof value === 'string' && /^(?:0|[1-9]\d{0,14})$/.test(value) ? Number(value) : value;
  if (!isSecond(parsed)) throw new Error('Invalid SLS time or counter');
  return parsed;
}

export function parseObserverConfig(value: unknown, mode: Binding['mode']): ObserverConfig {
  const { region, project, rule, start, executable, profile } = record(value);
  if (!name(region) || !name(project) || !name(rule) || !isSecond(start)) throw new Error('Invalid observer source binding');
  const binding = { mode, region, project, rule, start };
  if (mode === 'replay') return { binding };
  if (typeof executable !== 'string' || !isAbsolute(executable) || !name(profile)) {
    throw new Error('Live observation requires an absolute Alibaba Cloud CLI path and named profile');
  }
  return { binding, aliyun: { executable, profile } };
}

function completeRows(value: unknown): unknown[] {
  let payload: Record<string, unknown>;
  try { payload = record(typeof value === 'string' ? JSON.parse(value) : value); }
  catch { throw new Error('SLS response is not valid JSON'); }
  const meta = record(payload.meta);
  const rows = payload.data ?? payload.logs;
  if (meta.progress !== 'Complete' || meta.isAccurate !== true || meta.powerSql === true ||
    !Array.isArray(rows) || rows.length >= maxRows ||
    (meta.count !== undefined && second(meta.count) !== rows.length)) {
    throw new Error('SLS response is incomplete or reached the bounded query limit');
  }
  return rows;
}

function logRow(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid SLS log row');
  return record(value);
}

export function readEvaluations(value: unknown, binding: Binding): Evaluation[] {
  return completeRows(value).map(row => {
    const { AlertID: id, AlertName: name, AlertStatus: status, __time__: at } = logRow(row);
    if (name !== binding.rule || typeof id !== 'string' || !oneOf(status, alertStatuses)) {
      throw new Error('SLS evaluation identity or status is outside the registered rule');
    }
    return { id, at: second(at), status };
  });
}

function readChannelErrors(value: unknown, total: number): RecoverySample['queryErrorsByChannel'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result: NonNullable<RecoverySample['queryErrorsByChannel']> = {};
  let sum = 0;
  for (const [channel, counts] of Object.entries(value).sort(([left], [right]) => left.localeCompare(right))) {
    if (!oneOf(channel, channels) || !counts || typeof counts !== 'object' || Array.isArray(counts)) return undefined;
    let count = 0;
    for (const item of Object.values(counts)) {
      if (!isSecond(item) || item === 0) return undefined;
      count += item;
      if (count > total) return undefined;
    }
    if (count === 0) return undefined;
    sum += count;
    result[channel] = count;
  }
  return sum > 0 && sum === total ? result : undefined;
}

export type EvidenceWindow = { from: number; through: number; run?: string };

function retainSample<T>(batch: { observedSamples?: T[] }, sample: T): void {
  const samples = batch.observedSamples ??= [];
  if (!samples.some(row => JSON.stringify(row) === JSON.stringify(sample))) samples.push(sample);
}

export function readEvidence(value: unknown, window?: EvidenceWindow): Evidence {
  const supplement = window?.run === undefined ? undefined : { ...window, run: window.run };
  const backlog: ({ run: string } & BacklogSample)[] = [];
  let failedBacklogAt = -1;
  let invalidBacklogRead = false;
  let invalidRecoveryRead = false;
  const terminal: ({ run: string } & RecoverySample)[] = [];
  for (const valueRow of completeRows(value)) {
    let recoveryRow = false;
    let unrelatedSupplement = false;
    try {
      const row = logRow(valueRow);
      const at = second(row.__time__);
      if (window && (at < window.from || at >= window.through)) {
        if (supplement) throw new Error('Out-of-window refund supplement');
        continue;
      }
      if (typeof row.content !== 'string') throw new Error('Missing refund observation content');
      const body = row.content.replace(/^\S+ (?:stdout|stderr) F /, '').trim();
      let entry: Record<string, unknown>;
      try { entry = record(JSON.parse(body)); }
      catch { throw new Error('Malformed refund observation'); }
      if (entry.scope !== refundScope) throw new Error('Unexpected refund observation scope');
      if (entry.event === 'merchant_refund_backlog') {
        const run = name(entry.run_id) ? fingerprint(entry.run_id) : undefined;
        unrelatedSupplement = Boolean(supplement && run && run !== supplement.run);
        if (entry.outcome === 'failed') {
          if (!supplement) failedBacklogAt = Math.max(at, failedBacklogAt);
          else if (!unrelatedSupplement) invalidBacklogRead = true;
          continue;
        }
        if (!oneOf(entry.channel, channels) || entry.outcome !== 'completed' || !run) {
          throw new Error('Unexpected refund backlog observation');
        }
        const sample = { run, channel: entry.channel, at, pending: second(entry.pending),
          queryable: second(entry.queryable), missing: second(entry.missing_channel_identity), oldestSeconds: second(entry.oldest_age_seconds) };
        if (supplement ? !freshBacklog(sample, supplement.through, supplement.from, supplement.through) : !validBacklog(sample)) {
          throw new Error('Invalid refund backlog counters');
        }
        backlog.push(sample);
      } else if (entry.event === 'merchant_refund_recovery') {
        recoveryRow = true;
        if (entry.outcome === 'started') continue;
        if (!oneOf(entry.outcome, recoveryOutcomes) || !name(entry.run_id)) throw new Error('Unexpected refund recovery outcome');
        const queryErrors = second(entry.query_errors);
        const queryErrorsByChannel = readChannelErrors(entry.query_errors_by_channel, queryErrors);
        terminal.push({ run: fingerprint(entry.run_id), at, outcome: entry.outcome, queryErrors, deferred: second(entry.deferred),
          ...(queryErrorsByChannel && { queryErrorsByChannel }) });
      } else throw new Error('Unexpected refund observation event');
    } catch {
      if (recoveryRow) invalidRecoveryRead = true;
      else if (!unrelatedSupplement) invalidBacklogRead = true;
    }
  }
  const target = supplement ? backlog.filter(sample => sample.run === supplement.run) : backlog;
  const recent = target.reduce<typeof backlog[number] | undefined>((latest, value) => !latest || value.at > latest.at ? value : latest, undefined);
  const backlogBatches: BacklogBatches = {};
  for (const { run, ...sample } of backlog) {
    const batch = backlogBatches[run] ??= {};
    batch[sample.channel] = mergeBacklogBatch(batch[sample.channel], sample);
  }
  for (const { run, ...sample } of backlog) {
    const batch = backlogBatches[run]?.[sample.channel];
    if (batch) retainSample(batch, sample);
  }
  const tiedBacklog = recent && target.some(sample => sample.at === recent.at && sample.run !== recent.run);
  const selected = recent ? Object.values(backlogBatches[recent.run] ?? {}).filter(sample => sample.at > failedBacklogAt) : [];
  const latestTerminalAt = Math.max(-1, ...terminal.map(sample => sample.at));
  const recentTerminal = terminal.filter(sample => sample.at === latestTerminalAt);
  const terminalSample = recentTerminal[0];
  const recoveryBatches: Record<string, RecoveryBatch> = {};
  for (const { run, ...sample } of terminal) {
    recoveryBatches[run] = mergeRecoveryBatch(recoveryBatches[run], sample);
  }
  for (const { run, ...sample } of terminal) {
    const batch = recoveryBatches[run];
    if (batch) retainSample(batch, sample);
  }
  const invalidBacklog = invalidBacklogRead || tiedBacklog || selected.some(sample => sample.disputed);
  const batch: Evidence = invalidBacklog
    ? { backlog: [], unavailable: 'invalid-or-incomplete-source' }
    : { backlog: selected.map(batchSample), ...(recent && selected.length > 0 && { backlogRun: recent.run }) };
  batch.backlogBatches = backlogBatches;
  if (!supplement && invalidRecoveryRead) batch.unavailable = 'invalid-or-incomplete-source';
  if (!terminalSample) return batch;
  batch.recoveryBatches = recoveryBatches;
  if (supplement) return batch;
  const recoveryRun = terminalSample.run;
  const outcome = recoveryBatches[recoveryRun]!;
  if (outcome.disputed || recentTerminal.some(sample => sample.run !== terminalSample.run)) {
    return { ...batch, unavailable: 'invalid-or-incomplete-source' };
  }
  return { ...batch, recovery: batchSample(outcome), recoveryRun };
}

export async function readSls(config: ObserverConfig, kind: 'evaluations' | 'evidence', from: number, to: number): Promise<string> {
  const { binding, aliyun } = config;
  if (binding.mode !== 'live' || !aliyun || !isSecond(from) || !isSecond(to) || from >= to) throw new Error('Invalid live query boundary');
  const logstore = kind === 'evaluations' ? historyStore : runtimeStore;
  const query = kind === 'evaluations'
    ? `AlertName: "${binding.rule}"`
    : '"merchant_refund_backlog" OR "merchant_refund_recovery"';
  const body = JSON.stringify({ from, to, query, line: maxRows, offset: 0, powerSql: false });
  try {
    const result = await exec(aliyun.executable, ['sls', 'GetLogsV2', '--profile', aliyun.profile, '--project', binding.project,
      '--logstore', logstore, '--region', binding.region, '--body', body], { timeout: 25_000, maxBuffer: 2_000_000 });
    return result.stdout;
  } catch {
    throw new Error(`SLS ${kind} query unavailable`);
  }
}
