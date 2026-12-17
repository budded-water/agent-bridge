import { record } from '../types.js';
import { PilotAdmission, REQUEST_EVENT } from './gateway.js';
import { HUB_ENDED_UNSTARTED, unstartedReservation, type Reservation, type Submission, type TerminalHubState } from './store.js';

export type HubDiagnostic = { status: 'verified'; state: 'queued' | 'claimed' | TerminalHubState } | { status: 'missing' | 'unavailable' | 'mismatch' };
type SourceReceipt = { event: number; routed: string[]; paused: string[] };
type HubRun = { run: number; rule: string; state: string };
type SourceOutcome = SourceReceipt & { runs: HubRun[] };

function isTerminal(state: string): state is TerminalHubState {
  return ['done', 'nothing', 'cancelled', 'failed'].includes(state);
}

function receipt(value: unknown): SourceReceipt {
  const body = record(value);
  if (!Number.isSafeInteger(body.event) || Number(body.event) < 1 ||
    !Array.isArray(body.routed) || body.routed.some(value => typeof value !== 'string') ||
    !Array.isArray(body.paused) || body.paused.some(value => typeof value !== 'string')) throw new Error('Invalid source receipt');
  return { event: Number(body.event), routed: body.routed as string[], paused: body.paused as string[] };
}

export class AutoloopSource {
  private url: URL;
  constructor(url: string, private key: string) {
    this.url = new URL(url.endsWith('/') ? url : url + '/');
    if (!['http:', 'https:'].includes(this.url.protocol) || this.url.username || this.url.password || this.url.search || this.url.hash || !key) throw new Error('Invalid source connection');
  }

  private async request(path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(new URL(path, this.url), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + this.key, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    if (!response.ok) throw new Error('Source request was not confirmed');
    return response.json();
  }

  async publish(id: string): Promise<SourceReceipt> {
    return receipt(await this.request('v1/events', { id, type: REQUEST_EVENT, subject: id, summary: 'Authorized pilot request' }));
  }

  async inspect(event: number): Promise<SourceOutcome> {
    const value = await this.request('v1/events/' + event);
    const accepted = receipt(value);
    const runs = record(value).runs;
    if (accepted.event !== event || !Array.isArray(runs) || runs.some(value => {
      const run = record(value);
      return !Number.isSafeInteger(run.run) || Number(run.run) < 1 || typeof run.rule !== 'string' || typeof run.state !== 'string';
    })) throw new Error('Invalid source outcome');
    return { ...accepted, runs: runs as SourceOutcome['runs'] };
  }
}

export class SourceOutbox {
  private work?: Promise<void>;
  constructor(private gateway: PilotAdmission, private source: AutoloopSource) {}

  flush(): Promise<void> {
    if (this.work) return this.work;
    this.work = this.deliver().finally(() => { this.work = undefined; });
    return this.work;
  }

  async diagnose(requestId: string): Promise<HubDiagnostic> {
    const request = this.gateway.store.request(requestId);
    const submission = this.gateway.store.submission(requestId);
    const assignments = this.gateway.store.assignmentRuns(requestId);
    if (!request || request.project !== this.gateway.project || submission?.event == null || assignments.length !== 1) return { status: 'missing' };
    try {
      const result = await this.source.inspect(submission.event);
      const run = this.matchingRun(result);
      if (!run || run.run !== assignments[0] ||
        (run.state !== 'queued' && run.state !== 'claimed' && !isTerminal(run.state))) return { status: 'mismatch' };
      return { status: 'verified', state: run.state };
    } catch { return { status: 'unavailable' }; }
  }

  private matchingRun(outcome: SourceOutcome): HubRun | undefined {
    const expected = this.gateway.scope.rule;
    const run = outcome.runs[0];
    if (outcome.routed.length === 1 && outcome.routed[0] === expected && !outcome.paused.length &&
      outcome.runs.length === 1 && run?.rule === expected) return run;
  }

  private recordTerminal(request: string, event: number, run: HubRun | undefined): void {
    if (run && isTerminal(run.state)) this.gateway.store.settleUnstartedSource(request, event, run.run, run.state);
  }

  private async confirm(submission: Submission): Promise<SourceOutcome> {
    const request = this.gateway.store.request(submission.request);
    if (!request || request.blocked === HUB_ENDED_UNSTARTED || unstartedReservation(request)) throw new Error('Admitted request is no longer publishable');
    if ((request.message.chatType === 'group' || request.message.imageKeys?.length || request.message.attachment) &&
      !this.gateway.store.reference(request.execution, request.message)) throw new Error('Message references have not been prepared');
    let event = submission.event;
    if (event === null) {
      const posted = await this.source.publish(submission.request);
      event = posted.event;
      this.gateway.store.rememberEvent(submission.request, event);
    }
    const outcome = await this.source.inspect(event);
    const run = this.matchingRun(outcome);
    this.gateway.store.routed(submission.request, Boolean(run));
    if (!run) throw new Error('Source event did not route to one expected run');
    this.recordTerminal(submission.request, event, run);
    return outcome;
  }

  async claim(value: unknown): Promise<Reservation> {
    return this.reserve(this.gateway.assignment(value));
  }

  async claimContext(run: number, cwd: string, context: unknown): Promise<Reservation> {
    return this.reserve(this.gateway.assignmentContext(run, cwd, context));
  }

  private async reserve({ request, run }: ReturnType<PilotAdmission['assignment']>): Promise<Reservation> {
    const store = this.gateway.store;
    const submission = store.submission(request.id);
    const unstarted = store.hubEndedAssignment(request.id, run) ?? unstartedReservation(request);
    if (unstarted) return unstarted;
    if (request.blocked || submission?.status === 'blocked') {
      return unstartedReservation(store.request(request.id)) ?? { kind: 'blocked' };
    }
    if (!submission) throw new Error('Assignment has no submission intent');
    try {
      const outcome = await this.confirm({ request: request.id, event: submission.event, attempts: submission.attempts });
      if (outcome.runs[0]!.run !== run || outcome.runs[0]!.state !== 'claimed') throw new Error('Assignment is not the source event\'s active run');
      return store.reserve(request.id, run);
    } catch (error) {
      // A request can close while the source call is in flight.
      const closed = store.hubEndedAssignment(request.id, run) ?? unstartedReservation(store.request(request.id));
      if (closed) return closed;
      throw error;
    }
  }

  private async deliver(): Promise<void> {
    for (const submission of this.gateway.store.pending()) {
      try {
        await this.confirm(submission);
      } catch {
        this.gateway.store.retry(submission.request);
      }
    }
    // Only inspect one older queued request per pass. Its delay survives restarts and failed lookups.
    const waiting = this.gateway.store.takeScheduledInspection();
    if (!waiting) return;
    try { this.recordTerminal(waiting.request, waiting.event, this.matchingRun(await this.source.inspect(waiting.event))); }
    catch { /* Missing or mismatched evidence cannot settle an assignment. */ }
  }
}
