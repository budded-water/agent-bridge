import { setTimeout } from 'node:timers/promises';
import { timestamp, type ConversationReview } from './channel-review.js';
import { backfillFeishuGroup, reviewFeishuGroups, selectFeishuGroups, type FeishuBackfill, type FeishuReviewClient } from './feishu-channel-review.js';

const intervalMs = 15_000;
const finalReadLeadMs = 3_000;
const systemClock = {
  now: Date.now,
  sleep: (delay: number, signal: AbortSignal) => setTimeout(delay, undefined, { signal }),
};
type FollowWindow = { from: number; until: number };

export function followWindow(until: unknown, now = Date.now()): FollowWindow {
  const end = timestamp(until);
  if (!Number.isFinite(end) || end - now < 5_000 || end - now > 3_600_000) {
    throw new Error('Supply a cutoff with time zone between 5 seconds and one hour from now');
  }
  return { from: now, until: end };
}

export async function* followFeishu(
  api: FeishuReviewClient, target: string, window: FollowWindow, signal: AbortSignal, clock = systemClock,
) {
  const { from, until } = window;
  const finalRead = until - finalReadLeadMs;
  const { groups, issue } = await selectFeishuGroups(api, target, signal);
  if (!signal.aborted && clock.now() < until) {
    yield { event: 'started', source: 'feishu', from: new Date(from).toISOString(), until: new Date(until).toISOString(),
      groups: groups.length, inventoryIssue: issue } as const;
  }

  const delivered = new Map(groups.map(group => [group.id, new Set<string>()]));
  const backfill: FeishuBackfill = new Map();
  function newRows(conversation: ConversationReview) {
    const seen = delivered.get(conversation.conversation)!;
    return { ...conversation, messages: conversation.messages.filter(message => {
      if (seen.has(message.ref)) return false;
      seen.add(message.ref);
      return true;
    }) };
  }
  let pendingBackfill: { from: string; to: string; older: ConversationReview } | undefined;
  let lastObservationTo: string | undefined;
  for (let nextRead = from + 1; !signal.aborted && groups.length > 0;) {
    try {
      const delay = nextRead - clock.now();
      if (delay > 0) await clock.sleep(delay, signal);
    } catch (error) {
      if (signal.aborted) break;
      throw error;
    }

    const to = clock.now();
    if (signal.aborted || to >= until) break;
    // Replay the elapsed window so delayed rows and transient failures can be picked up.
    // A hot group must keep exposing new messages even if the elapsed window exceeds the page budget.
    const conversations = await reviewFeishuGroups(api, groups, { from, to }, { signal, newestFirst: true });
    if (signal.aborted || clock.now() >= until) break;
    lastObservationTo = new Date(to).toISOString();
    const bounds = { from: new Date(from).toISOString(), to: lastObservationTo };
    yield { event: 'observation', ...bounds, conversations: conversations.map(newRows) } as const;
    if (pendingBackfill && !signal.aborted && clock.now() < until) {
      const { older, ...olderBounds } = pendingBackfill;
      pendingBackfill = undefined;
      const supplement = newRows(older);
      if (supplement.messages.length) {
        yield { event: 'observation', ...olderBounds, phase: 'backfill', conversations: [supplement] } as const;
      }
    }

    // History can use idle time only. Cancel its HTTP requests before the next fresh poll.
    const nextFresh = to >= finalRead ? until : Math.min(to + intervalMs, finalRead);
    const historyBudget = nextFresh - clock.now();
    if (historyBudget > 0 && !signal.aborted) {
      const historySignal = AbortSignal.any([signal, AbortSignal.timeout(historyBudget)]);
      for (const current of conversations) {
        if (historySignal.aborted || clock.now() >= nextFresh) break;
        if (!current.issues.includes('feishu_page_limit')) {
          if (current.coverage === 'complete') backfill.delete(current.conversation);
          continue;
        }
        const older = await backfillFeishuGroup(api, current, { from, to }, backfill, historySignal);
        if (signal.aborted || clock.now() >= until) break;
        if (historySignal.aborted || clock.now() >= nextFresh) {
          pendingBackfill = { ...bounds, older };
          break;
        }
        const supplement = newRows(older);
        if (supplement.messages.length || supplement.issues.some(issue => issue !== 'feishu_page_limit')) {
          yield { event: 'observation', ...bounds, phase: 'backfill', conversations: [supplement] } as const;
        }
      }
    }

    if (to >= finalRead) break;
    nextRead = nextFresh;
  }
  if (groups.length > 0 && clock.now() < until && !signal.aborted) {
    try { await clock.sleep(until - clock.now(), signal); }
    catch (error) { if (!signal.aborted) throw error; }
  }
  const reason = groups.length > 0 ? 'window_ended' : issue ? 'inventory_unavailable' : 'no_groups';
  yield { event: 'finished', until: new Date(until).toISOString(), lastObservationTo, reason,
    ...(issue && { inventoryIssue: issue }) } as const;
}
