import { record } from '../types.js';

type Row = { kind: 'text' | 'system' | 'unreadable'; at: number | null; sender: string; text: string };
type SourceRow = Row & { row: number };
type Snapshot = { capturedAt: number; visibleFrom: number | null; atLatest: boolean; rows: Row[] };
type Window = { conversation: string; from: number; to: number };
type Scope = ReturnType<typeof view>;
const minute = 60_000;
const hour = 60 * minute;

function timestamp(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 8.64e15) {
    throw new Error(`Invalid ${field} timestamp`);
  }
  return value;
}

function minuteTimestamp(value: unknown, field: string): number {
  const time = timestamp(value, field);
  if (time % minute !== 0) throw new Error(`Use a whole minute for ${field}`);
  return time;
}

function readSnapshot(value: unknown, conversation: string): Snapshot {
  const input = record(value);
  if (input.conversation !== conversation) throw new Error('Snapshot conversation differs from the selected conversation');
  const capturedAt = timestamp(input.capturedAt, 'capture');
  const visibleFrom = input.visibleFrom === null ? null : minuteTimestamp(input.visibleFrom, 'visible start');
  if (visibleFrom !== null && visibleFrom > capturedAt) throw new Error('Visible start is after the capture');
  if (typeof input.atLatest !== 'boolean' || !Array.isArray(input.rows)) throw new Error('Invalid snapshot evidence');

  let preceding = visibleFrom ?? 0;
  const rows = input.rows.map((value): Row => {
    const { kind, at, sender, text } = record(value);
    if (kind !== 'text' && kind !== 'system' && kind !== 'unreadable') throw new Error('Invalid visible row kind');
    if ((sender !== undefined && typeof sender !== 'string') || (text !== undefined && typeof text !== 'string')) {
      throw new Error('Invalid visible row content');
    }
    if (kind === 'text' && (!sender?.trim() || !text?.trim())) throw new Error('Text rows require a sender and body');
    const time = at === null ? null : minuteTimestamp(at, 'row');
    if (time !== null) {
      if (time < preceding || time > capturedAt) throw new Error('Visible row is unordered or outside the capture');
      preceding = time;
    }
    return { kind, at: time, sender: sender ?? '', text: text ?? '' };
  });
  return { capturedAt, visibleFrom, atLatest: input.atLatest, rows };
}

function windowRows(snapshot: Snapshot, window: Window) {
  const upperBounds: number[] = new Array(snapshot.rows.length);
  let next = snapshot.capturedAt;
  for (let index = snapshot.rows.length - 1; index >= 0; index--) {
    const at = snapshot.rows[index]?.at;
    if (at != null) next = Math.min(at + minute - 1, snapshot.capturedAt);
    upperBounds[index] = next;
  }

  const rows: SourceRow[] = [];
  let lower = snapshot.visibleFrom;
  let uncertainTime = 0;
  let unreadable = 0;
  let uncertainUnreadable = 0;
  for (const [index, row] of snapshot.rows.entries()) {
    lower = row.at ?? lower;
    const upper = upperBounds[index] ?? snapshot.capturedAt;
    if ((lower !== null && lower >= window.to) || upper < window.from) continue;
    if (lower === null || lower < window.from || upper >= window.to) {
      uncertainTime++;
      if (row.kind === 'unreadable') uncertainUnreadable++;
      continue;
    }
    if (row.kind === 'unreadable') unreadable++;
    rows.push({ ...row, row: index + 1 });
  }
  return { rows, unreadable, uncertainTime, uncertainUnreadable };
}

function view(snapshot: Snapshot, window: Window) {
  const through = Math.min(snapshot.capturedAt, window.to);
  const from = snapshot.visibleFrom === null ? null : Math.max(snapshot.visibleFrom + minute, window.from);
  const evidence = windowRows(snapshot, window);
  const gaps: string[] = [];
  if (!snapshot.atLatest) gaps.push('latest-position-unverified');
  if (from !== window.from) gaps.push('window-start-unverified');
  if (through < window.from) gaps.push('capture-before-window');
  if (evidence.unreadable || evidence.uncertainUnreadable) gaps.push('unreadable-rows');
  if (evidence.uncertainTime) gaps.push('window-membership-unverified');

  const coveredPrefix = !gaps.length;
  if (through < window.to) gaps.push('window-end-unobserved');
  const range = snapshot.atLatest && from !== null && from <= through ? { from, to: through } : null;
  return { ...evidence, coveredPrefix, coverage: { status: gaps.length ? 'partial' : 'complete', range, gaps } };
}

function compare(previous: Scope, latest: Scope) {
  if (!previous.coveredPrefix || !latest.coveredPrefix ||
      !previous.rows.every((row, index) => {
        const current = latest.rows[index];
        return current?.kind === row.kind && current.at === row.at &&
          current.sender === row.sender && current.text === row.text;
      })) {
    return { status: 'uncertain' } as const;
  }
  return { status: 'comparable', previousCount: previous.rows.length } as const;
}

export function replayWechatWatch(value: unknown) {
  const input = record(value);
  const { conversation } = input;
  if (typeof conversation !== 'string' || !conversation.trim()) throw new Error('Select an exact conversation label');
  const from = timestamp(input.from, 'window start');
  const to = timestamp(input.to, 'window end');
  if (to <= from || to - from > hour) throw new Error('Select a positive window of up to one hour');
  if (from % minute !== 0 || to % minute !== 0) throw new Error('Align the window to whole minutes');
  const window = { conversation, from, to };

  const snapshot = readSnapshot(input.latest, conversation);
  const latest = view(snapshot, window);
  const previous = input.previous === undefined ? undefined : readSnapshot(input.previous, conversation);
  if (previous && previous.capturedAt > snapshot.capturedAt) throw new Error('Previous capture is newer than the latest capture');
  const comparison = previous ? compare(view(previous, window), latest) : { status: 'first-observation' } as const;
  const messages = latest.rows.flatMap((row, index) => row.kind === 'text' ? [{
    row: row.row,
    at: row.at,
    sender: row.sender,
    text: row.text,
    ...(comparison.status === 'comparable' ? { newlyObserved: index >= comparison.previousCount } : {}),
  }] : []);

  return {
    source: 'wechat-desktop-visible',
    window,
    capturedAt: snapshot.capturedAt,
    coverage: latest.coverage,
    comparison: comparison.status,
    messages,
    systemRows: latest.rows.filter(row => row.kind === 'system').length,
    unreadableRows: latest.unreadable,
    uncertainTimeRows: latest.uncertainTime,
    uncertainUnreadableRows: latest.uncertainUnreadable,
  };
}
