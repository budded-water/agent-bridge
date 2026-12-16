import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { classifyMatterIntent, type MatterIntentInput } from '../src/handoff/matter-intent.js';
import { FakeCodex, until } from './helpers.js';
import { record } from '../src/types.js';

class RoutingFixture extends FakeCodex {
  async start() {}
  async close() { this.exit(); }
}

const input: MatterIntentInput = { request: '帮我看看小程序首页加载为什么慢',
  current: { title: '退款复查', lastRequest: '核对退款时间' }, recent: null, other: null };

test('matter intent uses an ephemeral read-only thread with bounded JSON output', async () => {
  const client = new RoutingFixture();
  const operation = classifyMatterIntent(client, input, new AbortController().signal);
  await until(() => client.calls.some(call => call.method === 'turn/start'));
  const thread = client.calls.find(call => call.method === 'thread/start')!.params;
  const options = record(thread.config);
  assert.equal(thread.ephemeral, true);
  assert.equal(thread.sandbox, 'read-only');
  assert.equal(thread.approvalPolicy, 'never');
  assert.equal(options.web_search, 'disabled');
  assert.equal(record(options.features).shell_tool, false);
  const turn = client.calls.find(call => call.method === 'turn/start')!.params;
  assert.equal(turn.approvalPolicy, 'never');
  assert.deepEqual(JSON.parse((turn.input as { text: string }[])[0]!.text), input);
  client.complete('thread-1', 'turn-2', 'completed', '{"kind":"new"}');
  assert.equal(await operation, 'new');
  assert.equal(client.ready, false);
  assert.equal(existsSync(String(thread.cwd)), false);
});

test('a completed classification rejects a fake target, the wrong turn, a stale answer and any tool request', async t => {
  for (const failure of ['target', 'turn', 'stale-answer', 'tool'] as const) {
    await t.test(failure, async () => {
      const client = new RoutingFixture();
      const operation = classifyMatterIntent(client, input, new AbortController().signal);
      const rejected = assert.rejects(operation, /matter intent|classification turn/);
      await until(() => client.calls.some(call => call.method === 'turn/start'));
      if (failure === 'tool') client.ask(7, 'item/commandExecution/requestApproval', {});
      if (failure === 'stale-answer') {
        client.notify('item/completed', { threadId: 'thread-1', turnId: 'unrelated', item: { type: 'agentMessage', text: '{"kind":"new"}' } });
        client.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-2', status: 'completed' } });
      } else {
        client.complete('thread-1', failure === 'turn' ? 'unrelated' : 'turn-2', 'completed',
          failure === 'target' ? '{"kind":"continue","target":"some-other-thread"}' : '{"kind":"new"}');
      }
      await rejected;
      if (failure === 'tool') assert.deepEqual(client.rejected, [7]);
      assert.equal(client.ready, false);
    });
  }
});

test('cancelling a pending intent closes the isolated app-server', async () => {
  const client = new RoutingFixture();
  const abort = new AbortController();
  const operation = classifyMatterIntent(client, input, abort.signal);
  const rejected = assert.rejects(operation, { name: 'AbortError' });
  await until(() => client.calls.some(call => call.method === 'turn/start'));
  abort.abort();
  await rejected;
  assert.equal(client.ready, false);
});
