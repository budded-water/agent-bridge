import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewBrowser, reviewWindow } from '../src/channel-review.js';
import { reviewFeishu } from '../src/feishu-channel-review.js';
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
    chat: { list: async () => { assert.fail('single-group review must not enumerate'); } },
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
    chat: { list: async () => { assert.fail('single chat must not enumerate'); } },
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
