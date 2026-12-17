import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewBrowser, reviewWindow } from '../src/channel-review.js';
import { backfillFeishuGroup, reviewFeishu, type FeishuBackfill } from '../src/feishu-channel-review.js';
import { followFeishu, followWindow } from '../src/follow-feishu.js';

const from = '2026-01-01T12:00:00.100+08:00';
const to = '2026-01-01T13:00:00.100+08:00';
const window = reviewWindow(from, to);
const page = <T>(items: T[], page_token?: string) => ({ code: 0, data: { items, has_more: Boolean(page_token), page_token } });
const message = (message_id: string, at: number, chat_id = 'oc_first') =>
  ({ message_id, chat_id, create_time: String(at), msg_type: 'text', body: { content: '{"text":"please review"}' } });

test('review windows require an elapsed hour or less and explicit time zones', () => {
  assert.throws(() => reviewWindow(from, '2026-01-01T13:00:00'), /time zones/);
  assert.throws(() => reviewWindow(from, '2026-01-01T13:00:00.101+08:00'), /up to one hour/);
  assert.throws(() => reviewWindow(from, to, window.to - 1), /elapsed/);
});

test('all enumerates only bot group memberships, isolates denied groups and uses stable message IDs across pages', async () => {
  const calls: string[] = [];
  const { inventoryIssue, conversations } = await reviewFeishu({
    chat: { list: async request => request?.params?.page_token
      ? page([{ chat_id: 'oc_denied' }])
      : page([{ chat_id: 'oc_first', name: 'First' }, { chat_id: 'oc_private', chat_mode: 'p2p' }], 'next-group') },
    message: { list: async request => {
      assert.equal(request?.params.container_id_type, 'chat');
      assert.equal(request?.params.start_time, String(Math.floor(window.from / 1000)));
      const id = request.params.container_id;
      calls.push(id);
      if (id === 'oc_denied') return { code: 230027 };
      return request.params.page_token
        ? page([message('same-text', window.from + 1), message('duplicate', window.from)])
        : page([message('too-early', window.from - 1), message('duplicate', window.from),
          message('end-boundary', window.to), message('foreign', window.from, 'oc_other')], 'history');
    } },
  }, 'all', window);
  assert.equal(inventoryIssue, undefined);
  assert.deepEqual(calls.sort(), ['oc_denied', 'oc_first', 'oc_first']);
  assert.deepEqual(conversations.map(group => [group.coverage, group.issues, group.messages.map(row => row.ref)]), [
    ['partial', ['feishu_conversation_mismatch'], ['duplicate', 'same-text']],
    ['unavailable', ['feishu_api_230027'], []],
  ]);
});

test('a repeated cursor retains the observed messages and stops the source', async () => {
  let calls = 0;
  const result = await reviewFeishu({
    chat: { list: async () => page([{ chat_id: 'oc_first' }]) },
    message: { list: async () => { calls++; return page([message('existing', window.from)], 'repeated'); } },
  }, 'oc_first', window);
  assert.equal(calls, 2);
  assert.equal(result.conversations[0]?.coverage, 'partial');
  assert.deepEqual(result.conversations[0]?.issues, ['feishu_invalid_cursor']);
  assert.equal(result.conversations[0]?.messages.length, 1);
});

test('browser review binds the exact page and keeps visible-only coverage and unidentified siblings', () => {
  const target = 'https://support.example.com/chat?case=one';
  const observation = { url: target, capturedAt: to, rows: [
    { id: 'a', at: from, text: 'ready' }, { id: 'a', at: from, text: 'ready' },
    { at: from, text: 'ready' }, { text: 'ready' }, { at: to, text: 'outside' },
  ] };
  const result = reviewBrowser(target, observation, window);
  assert.equal(result.coverage, 'partial');
  assert.equal(result.conversation, 'https://support.example.com/chat');
  assert.deepEqual(result.issues, ['visible_transcript_only', 'snapshot_local_reference', 'timestamp_unknown']);
  assert.deepEqual(result.messages.map(row => [row.ref, row.at]), [
    ['id:a', '2026-01-01T04:00:00.100Z'], ['row:3', '2026-01-01T04:00:00.100Z'], ['row:4', null],
  ]);
  assert.throws(() => reviewBrowser(target, { ...observation, url: target.replace('one', 'two') }, window), /selected page/);
  assert.throws(() => reviewBrowser(target, { ...observation, capturedAt: from }, window), /requested end time/);
});

test('follow mode validates future cutoff bounds and explicit time zone', () => {
  const now = Date.parse(from);
  assert.throws(() => followWindow('2026-01-01T12:05:00', now), /time zone/);
  assert.throws(() => followWindow(from, now), /cutoff/);
  assert.equal(followWindow(to, now).until, now + 3_600_000);
});

test('follow reuses the initial membership, reports failures and picks up delayed rows only once', async () => {
  const now = Date.parse(from);
  const until = now + 36_000;
  let time = now;
  let inventories = 0;
  let reads = 0;
  const controller = new AbortController();
  const events = [];
  for await (const event of followFeishu({
    chat: { list: async () => { inventories++; return page([{ chat_id: 'oc_first' }]); } },
    message: { list: async () => {
      assert.ok(time < until);
      reads++;
      if (reads === 2) return { code: 230027 };
      return page([message('original', now), ...(reads > 2 ? [message('delayed', now)] : [])]);
    } },
  }, 'all', { from: now, until }, controller.signal, {
    now: () => time,
    sleep: async delay => { time += delay ?? 0; },
  })) events.push(event);
  assert.equal(inventories, 1);
  assert.equal(reads, 4);
  const observations = events.filter(event => event.event === 'observation');
  assert.deepEqual(observations.map(event => event.conversations[0]?.coverage),
    ['complete', 'unavailable', 'complete', 'complete']);
  assert.deepEqual(observations.map(event => event.conversations[0]?.messages.map(row => row.ref)),
    [['original'], [], ['delayed'], []]);
  assert.equal(time, until);
  const finish = events.at(-1);
  assert.deepEqual(finish, { event: 'finished', reason: 'window_ended',
    until: new Date(until).toISOString(), lastObservationTo: new Date(until - 3_000).toISOString() });
});

test('follow discards expired in-flight reads and does not issue their next page', async () => {
  const now = Date.parse(from);
  const until = now + 12_000;
  let time = now;
  let reads = 0;
  const controller = new AbortController();
  const events = [];
  for await (const event of followFeishu({
    chat: { list: async () => page([{ chat_id: 'oc_first' }]) },
    message: { list: async () => {
      reads++;
      time = until;
      controller.abort();
      return page([message('late', now)], 'next');
    } },
  }, 'oc_first', { from: now, until }, controller.signal, {
    now: () => time,
    sleep: async delay => { time += delay ?? 0; },
  })) events.push(event);
  assert.equal(reads, 1);
  assert.deepEqual(events.map(event => event.event), ['started', 'finished']);
});

test('follow mode retrieves later arrivals from a group that already filled its page budget', async () => {
  const now = Date.parse(from);
  let time = now;
  const until = now + 20_000;
  const rows = Array.from({ length: 500 }, (_, index) => message(`m${index}`, now));
  const events = [];
  for await (const event of followFeishu({
    chat: { list: async () => page([{ chat_id: 'oc_first' }]) },
    message: { list: async request => {
      const offset = Number(request?.params.page_token ?? 0);
      const candidates = time > now + 10_000 ? [...rows, message('arrival', now + 10_000)] : [...rows];
      if (request?.params.sort_type === 'ByCreateTimeDesc') candidates.reverse();
      return page(candidates.slice(offset, offset + 50), offset + 50 < candidates.length ? String(offset + 50) : undefined);
    } },
  }, 'all', { from: now, until }, new AbortController().signal, {
    now: () => time,
    sleep: async delay => { time += delay; },
  })) events.push(event);
  const observations = events.filter(event => event.event === 'observation');
  assert.equal(observations[0]?.conversations[0]?.messages.length, 500);
  assert.deepEqual(observations[1]?.conversations[0]?.messages.map(row => row.ref), ['arrival']);
  assert.deepEqual(observations[1]?.conversations[0]?.issues, ['feishu_page_limit']);
  assert.deepEqual(observations[2]?.conversations[0]?.messages, []);
});

test('malformed Feishu records are reported while keeping readable groups and messages', async () => {
  const { inventoryIssue, conversations } = await reviewFeishu({
    chat: { list: async () => ({ code: 0, data: {
      ...page([{ chat_id: 'oc_first' }, { chat_id: 'oc_next' }]).data,
      items: JSON.parse('[null,{"chat_id":{"toString":null,"valueOf":null}},{"chat_id":"oc_first"},{"chat_id":"oc_next"},{"chat_id":"oc_bad"}]'),
    } }) },
    message: { list: async request => request?.params.container_id === 'oc_first'
      ? { code: 0, data: { ...page([]).data, items: [JSON.parse('null'), message('valid', window.from)] } }
      : request?.params.container_id === 'oc_next'
        ? page([])
        : JSON.parse('null') },
  }, 'all', window);
  assert.equal(inventoryIssue, 'feishu_invalid_row');
  assert.deepEqual(conversations.map(group => [group.coverage, group.messages.map(row => row.ref)]),
    [['partial', ['valid']], ['complete', []], ['unavailable', []]]);
  assert.deepEqual(conversations[2]?.issues, ['feishu_invalid_response']);
});

test('an explicit target must be a bot-member group before history can be read', async () => {
  const requests: string[] = [];
  const api = {
    chat: { list: async () => ({
      code: 0, data: { has_more: false, items: [{ chat_id: 'oc_private', chat_mode: 'p2p' as const }, { chat_id: 'oc_first' }] },
    }) },
    message: { list: async (request?: { params: { container_id: string } }) => {
      requests.push(request!.params.container_id);
      return page([]);
    } },
  };
  for (const target of ['oc_private', 'oc_foreign']) {
    const result = await reviewFeishu(api, target, window);
    assert.equal(result.inventoryIssue, 'feishu_target_not_bot_group');
    assert.deepEqual(result.conversations, []);
  }
  const result = await reviewFeishu(api, 'oc_first', window);
  assert.deepEqual(requests, ['oc_first']);
  assert.equal(result.conversations[0]?.coverage, 'complete');
});

test('follow reports interrupted explicit group discovery even when the target was seen before cutoff', async () => {
  const now = Date.parse(from);
  let time = now;
  const until = now + 10_000;
  const controller = new AbortController();
  const events = [];
  for await (const event of followFeishu({
    chat: { list: async request => {
      if (!request?.params?.page_token) return page([{ chat_id: 'oc_first' }], 'next');
      time = until;
      controller.abort();
      throw new Error('aborted list request');
    } },
    message: { list: async () => { assert.fail('no history after cutoff'); } },
  }, 'oc_first', { from: now, until }, controller.signal, {
    now: () => time,
    sleep: async delay => { time += delay; },
  })) events.push(event);
  assert.deepEqual(events, [{ event: 'finished', until: new Date(until).toISOString(),
    lastObservationTo: undefined, reason: 'window_ended', inventoryIssue: 'feishu_review_stopped' }]);
});

test('follow backfills delayed history behind 500 newer rows while continuing the newest scan', async () => {
  const now = Date.parse(from);
  const until = now + 40_000;
  let time = now;
  const rows = Array.from({ length: 850 }, (_, index) => message(`m${index}`, now + index));
  const historical: { end?: string; token?: string }[] = [];
  const events = [];
  for await (const event of followFeishu({
    chat: { list: async () => { time += 1_000; return page([{ chat_id: 'oc_first' }]); } },
    message: { list: async request => {
      assert.ok(request);
      const offset = Number(request.params.page_token ?? 0);
      const candidates = [...rows];
      if (time >= now + 15_000) candidates.splice(251, 0, message('late', now + 250));
      if (request.params.sort_type === 'ByCreateTimeDesc') candidates.reverse();
      else historical.push({ end: request.params.end_time, token: request.params.page_token });
      return page(candidates.slice(offset, offset + 50), offset + 50 < candidates.length ? String(offset + 50) : undefined);
    } },
  }, 'all', { from: now, until }, new AbortController().signal, {
    now: () => time,
    sleep: async delay => { time += delay; },
  })) events.push(event);
  const observations = events.filter(event => event.event === 'observation');
  assert.equal(observations.filter(event => !('phase' in event)).length, 4);
  const recovered = observations.filter(event => event.conversations[0]?.messages.some(row => row.ref === 'late'));
  assert.equal(recovered.length, 1);
  assert.ok(recovered[0] && 'phase' in recovered[0] && recovered[0].phase === 'backfill');
  assert.ok(observations.every(event => event.conversations[0]?.coverage === 'partial'));
  assert.equal(new Set(historical.map(call => call.end)).size, 1);
  assert.deepEqual(historical.map(call => call.token), [undefined, '50', '100', '150', '200', '250', '300', '350']);
});

test('a final fresh observation is emitted before backfill can consume the remaining watch time', async () => {
  const now = Date.parse(from);
  const until = now + 12_000;
  let time = now;
  const controller = new AbortController();
  const rows = Array.from({ length: 501 }, (_, index) => message(`m${index}`, now));
  const events = [];
  for await (const event of followFeishu({
    chat: { list: async () => page([{ chat_id: 'oc_first' }]) },
    message: { list: async request => {
      assert.ok(request);
      const newest = request.params.sort_type === 'ByCreateTimeDesc';
      if (!newest && time >= until - 3_000) {
        time = until;
        controller.abort();
        throw new Error('backfill reached cutoff');
      }
      const offset = Number(request.params.page_token ?? 0);
      const candidates = newest ? [...rows].reverse() : rows;
      if (newest && time >= until - 3_000) candidates.unshift(message('fresh-at-end', now + 8_000));
      return page(candidates.slice(offset, offset + 50), offset + 50 < candidates.length ? String(offset + 50) : undefined);
    } },
  }, 'all', { from: now, until }, controller.signal, {
    now: () => time,
    sleep: async delay => { time += delay; },
  })) events.push(event);
  const last = events.at(-2);
  assert.ok(last?.event === 'observation');
  assert.equal(last.to, new Date(until - 3_000).toISOString());
  assert.deepEqual(last.conversations[0]?.messages.map(row => row.ref), ['fresh-at-end']);
  assert.equal(events.at(-1)?.event, 'finished');
});

test('backfill retries one transport failure but drops an API-rejected cursor', async () => {
  const signal = new AbortController().signal;
  const state: FeishuBackfill = new Map([['oc_first', { window, cursor: 'stale' }]]);
  const current = { conversation: 'oc_first', coverage: 'partial' as const, issues: ['feishu_page_limit'], messages: [] };
  const requests: (string | undefined)[] = [];
  const api = {
    chat: { list: async () => page([]) },
    message: { list: async (request?: { params: { page_token?: string } }) => {
      requests.push(request?.params.page_token);
      if (requests.length === 1) throw new Error('transient transport failure');
      if (requests.length === 2) return { code: 230001 };
      return page([message('recovered', window.from)]);
    } },
  };
  await backfillFeishuGroup(api, current, window, state, signal);
  await backfillFeishuGroup(api, current, window, state, signal);
  const recovered = await backfillFeishuGroup(api, current, window, state, signal);
  assert.deepEqual(requests, ['stale', 'stale', undefined]);
  assert.deepEqual(recovered.messages.map(row => row.ref), ['recovered']);
});

test('slow supplemental reads across multiple groups cannot start ahead of a due fresh poll', async () => {
  const now = Date.parse(from);
  const until = now + 12_000;
  let time = now;
  const targets = ['oc_first', 'oc_second', 'oc_third', 'oc_fourth'];
  const freshReadsAtEnd: string[] = [];
  const backfillGroupsBeforeEnd: string[] = [];
  const events = [];
  for await (const event of followFeishu({
    chat: { list: async () => page(targets.map(chat_id => ({ chat_id }))) },
    message: { list: async request => {
      assert.ok(request);
      const id = request.params.container_id;
      const final = time >= until - 3_000;
      if (request.params.sort_type === 'ByCreateTimeAsc' && !final) {
        backfillGroupsBeforeEnd.push(id);
        time = until - 3_000;
        return page([]);
      }
      if (request.params.sort_type === 'ByCreateTimeDesc' && final && !request.params.page_token) {
        freshReadsAtEnd.push(id);
        return page([message('late', time - 1, id)]);
      }
      const offset = Number(request.params.page_token ?? 0);
      const rows = Array.from({ length: 50 }, (_, index) => message(`m${offset + index}`, now, id));
      return page(rows, String(offset + 50));
    } },
  }, 'all', { from: now, until }, new AbortController().signal, {
    now: () => time,
    sleep: async delay => { time += delay; },
  })) events.push(event);
  assert.deepEqual(backfillGroupsBeforeEnd, ['oc_first']);
  assert.deepEqual(freshReadsAtEnd, targets);
  const last = events.at(-2);
  assert.ok(last?.event === 'observation');
  assert.deepEqual(last.conversations.map(conversation => conversation.messages[0]?.ref), targets.map(() => 'late'));
});

test('a completed backfill page survives delaying its report until after the next fresh poll', async () => {
  const now = Date.parse(from);
  const until = now + 12_000;
  let time = now;
  const oldest = message('completed-page', now);
  const rows = Array.from({ length: 500 }, (_, index) => message(`m${index}`, now));
  const historyTokens: (string | undefined)[] = [];
  const events = [];
  for await (const event of followFeishu({
    chat: { list: async () => page([{ chat_id: 'oc_first' }]) },
    message: { list: async request => {
      assert.ok(request);
      const token = request.params.page_token;
      const offset = Number(token ?? 0);
      if (request.params.sort_type === 'ByCreateTimeAsc') {
        historyTokens.push(token);
        if (!token) return page([oldest], '50');
        if (time < until - 3_000) {
          time = until - 3_000;
          throw new Error('history request did not complete within its budget');
        }
        return page([oldest]);
      }
      const candidates = time < until - 3_000 ? [...rows, oldest] : [message('final-fresh', time - 1), ...rows, oldest];
      return page(candidates.slice(offset, offset + 50), offset + 50 < candidates.length ? String(offset + 50) : undefined);
    } },
  }, 'all', { from: now, until }, new AbortController().signal, {
    now: () => time,
    sleep: async delay => { time += delay; },
  })) events.push(event);
  const observations = events.filter(event => event.event === 'observation');
  assert.equal(observations.length, 3);
  assert.deepEqual(observations[1]?.conversations[0]?.messages.map(row => row.ref), ['final-fresh']);
  assert.deepEqual(observations[2]?.conversations[0]?.messages.map(row => row.ref), ['completed-page']);
  assert.deepEqual(historyTokens, [undefined, '50', '50']);
  assert.equal(events.at(-1)?.event, 'finished');
});
