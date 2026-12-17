export type ReviewWindow = { from: number; to: number };
export type ReviewMessage = { ref: string; at: string | null; author?: string; text: string };
export type ConversationReview = {
  conversation: string;
  name?: string;
  coverage: 'complete' | 'partial' | 'unavailable';
  issues: string[];
  messages: ReviewMessage[];
};

export function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a JSON object');
  return input as Record<string, unknown>;
}

export function timestamp(value: unknown): number {
  return typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
}

export function reviewWindow(from: unknown, to: unknown, now = Date.now()): ReviewWindow {
  const start = timestamp(from);
  const end = timestamp(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end > now || end - start > 3_600_000) {
    throw new Error('Supply an elapsed window of up to one hour with time zones');
  }
  return { from: start, to: end };
}

function browserUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected a browser URL');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Expected a valid browser URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid browser URL scheme or credentials');
  return url.href;
}

// The browser tool selects only transcript rows from the verified active tab.
export function reviewBrowser(target: unknown, observation: unknown, window: ReviewWindow, now = Date.now()): ConversationReview {
  const snapshot = object(observation);
  const expectedUrl = browserUrl(target);
  if (browserUrl(snapshot.url) !== expectedUrl) throw new Error('Browser observation does not match the selected page');
  const captured = timestamp(snapshot.capturedAt);
  if (!Number.isFinite(captured) || captured < window.to || captured > now) throw new Error('Browser capture must cover the requested end time');
  if (!Array.isArray(snapshot.rows) || snapshot.rows.length > 500) throw new Error('Expected up to 500 visible transcript rows');

  const issues = new Set(['visible_transcript_only']);
  const messages: ReviewMessage[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of snapshot.rows.entries()) {
    const row = object(raw);
    const at = timestamp(row.at);
    if (Number.isFinite(at) && (at < window.from || at >= window.to)) continue;
    if (typeof row.text !== 'string' || !row.text.trim()) {
      issues.add('unreadable_row');
      continue;
    }
    if (!Number.isFinite(at)) issues.add('timestamp_unknown');
    const id = typeof row.id === 'string' && row.id.trim() ? row.id : undefined;
    if (!id) issues.add('snapshot_local_reference');
    const ref = id ? `id:${id}` : `row:${index + 1}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    messages.push({ ref, at: Number.isFinite(at) ? new Date(at).toISOString() : null,
      author: typeof row.author === 'string' ? row.author : undefined, text: row.text });
  }
  const url = new URL(expectedUrl);
  return { conversation: url.origin + url.pathname, coverage: 'partial', issues: [...issues], messages };
}
