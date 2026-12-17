import { backlogSupplementSeconds, evidenceMaxAgeSeconds, freshBacklog, type BacklogSupplement, type DueSample,
  type RefundObserver, type Evidence } from './observer.js';
import { readEvaluations, readEvidence, readSls, type EvidenceWindow, type ObserverConfig } from './sls-source.js';

const overlapSeconds = 120;
const maxCatchupSeconds = 15 * 60;
export const logDelaySeconds = 60;

export function evidenceFrom(value: unknown, window?: EvidenceWindow): Evidence {
  if (value === undefined) return { backlog: [] };
  try { return readEvidence(value, window); }
  catch { return { backlog: [], unavailable: 'invalid-or-incomplete-source' }; }
}

export async function readRefundEvidence(config: ObserverConfig, from: number, through: number, read = readSls): Promise<Evidence> {
  if (from >= through) return { backlog: [] };
  try {
    return evidenceFrom(await read(config, 'evidence', from, through), { from, through });
  } catch {
    return { backlog: [], unavailable: 'source-query-failed' };
  }
}

async function readBacklogSupplement(evidence: Evidence, sample: DueSample, now: number, config: ObserverConfig,
  read: typeof readSls, canContinue: () => boolean): Promise<Pick<Evidence, 'backlogSupplement' | 'supplementBacklogBatches' | 'supplementRecoveryBatches'> | undefined> {
  const [known] = evidence.backlog;
  const from = sample.evidenceThrough;
  const through = Math.min(now, from + backlogSupplementSeconds);
  if (sample.slot !== 2 || !evidence.backlogRun || evidence.backlog.length !== 1 || !known ||
    !freshBacklog(known, now, sample.firing + 1, from) || from >= through || !canContinue()) return;
  const channel = known.channel === 'wechat_pay' ? 'alipay' : 'wechat_pay';
  const target = { through, channel } as const;
  try {
    const extra = readEvidence(await read(config, 'evidence', from, through), { run: evidence.backlogRun, from, through });
    const row = extra.backlog.find(row => row.channel === channel);
    const backlogSupplement: BacklogSupplement = extra.unavailable ? { ...target, status: 'unavailable' }
      : row ? { ...target, status: 'matched', row } : { ...target, status: 'not-found' };
    return { backlogSupplement, supplementBacklogBatches: extra.backlogBatches, supplementRecoveryBatches: extra.recoveryBatches };
  } catch { return { backlogSupplement: { ...target, status: 'unavailable' } }; }
}

export async function pollRefundObserver(observer: RefundObserver, config: ObserverConfig,
  { now = Math.floor(Date.now() / 1000), read = readSls, canContinue = () => true, subscription = false }:
  { now?: number; read?: typeof readSls; canContinue?: () => boolean; subscription?: boolean } = {}): Promise<boolean> {
  if (config.binding.start > now - logDelaySeconds) throw new Error('Live observation start has not reached the ingestion delay');
  if (subscription) {
    const closure = observer.nextClosureCheck(now);
    if (closure) {
      const to = Math.min(closure.through, closure.checkpoint + maxCatchupSeconds);
      observer.acceptWindow(closure.checkpoint, to,
        readEvaluations(await read(config, 'evaluations', closure.checkpoint, to), config.binding), now);
      observer.advanceClosureCheck(closure.incident, to);
    }
    if (!canContinue()) return false;
    if (!observer.nextSample(now, true) && !observer.notificationReadDue(now - logDelaySeconds)) return true;
  }
  const cursor = subscription ? observer.discoveryCursor() : observer.through();
  const to = Math.min(now - logDelaySeconds, cursor + maxCatchupSeconds);
  if (to > cursor) {
    const from = Math.max(config.binding.start, cursor - overlapSeconds);
    observer.acceptWindow(from, to, readEvaluations(await read(config, 'evaluations', from, to), config.binding), now);
  }
  if (!canContinue()) return false;
  // If discovery is still catching up, do not close using incomplete incident history.
  const caughtUp = to >= now - logDelaySeconds;
  if (caughtUp && observer.notificationReadDue(to)) observer.finishNotificationReads(now);
  const sample = caughtUp ? observer.nextSample(now, true) : undefined;
  if (sample) {
    const from = Math.max(0, now - evidenceMaxAgeSeconds);
    const evidence = await readRefundEvidence(config, from, sample.evidenceThrough, read);
    const supplement = await readBacklogSupplement(evidence, sample, now, config, read, canContinue);
    observer.observe(sample, now, { ...evidence, ...supplement },
      subscription ? now + overlapSeconds : undefined);
  }
  return caughtUp;
}
