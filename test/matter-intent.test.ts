import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODEX_VERSION } from '../src/codex/generated/version.js';
import { classifyMatterIntent, matterIntentClassifier, type MatterIntentInput } from '../src/handoff/matter-intent.js';
import { FakeCodex, until } from './helpers.js';
import { record } from '../src/types.js';

const isolatedFeatures = ['hooks', 'image_generation', 'view_image', 'sleep_tool', 'browser_use', 'browser_use_external', 'goals', 'default_mode_request_user_input'];

class RoutingFixture extends FakeCodex {
  enabledFeature?: string;
  notifier: string[] = [];
  async start() {}
  async close() { this.exit(); }
  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (method === 'experimentalFeature/list') return { data: isolatedFeatures.map(name => ({ name, enabled: name === this.enabledFeature })) } as T;
    if (method === 'config/read') return { config: { notify: this.notifier } } as T;
    return super.request<T>(method, params);
  }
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
  for (const feature of isolatedFeatures) assert.equal(record(options.features)[feature], false);
  assert.deepEqual(options.notify, []);
  assert.deepEqual(thread.environments, []);
  const turn = client.calls.find(call => call.method === 'turn/start')!.params;
  assert.equal(turn.approvalPolicy, 'never');
  assert.deepEqual(JSON.parse((turn.input as { text: string }[])[0]!.text), input);
  client.complete('thread-1', 'turn-2', 'completed', '{"kind":"new"}');
  assert.equal(await operation, 'new');
  assert.equal(client.ready, false);
  assert.equal(existsSync(String(thread.cwd)), false);
});

test('classification rejects a fake target, the wrong turn, a stale answer, tool approval and native questions', async t => {
  for (const failure of ['target', 'turn', 'stale-answer', 'tool', 'question'] as const) {
    await t.test(failure, async () => {
      const client = new RoutingFixture();
      const operation = classifyMatterIntent(client, input, new AbortController().signal);
      const rejected = assert.rejects(operation, /matter intent|classification turn/);
      await until(() => client.calls.some(call => call.method === 'turn/start'));
      if (failure === 'tool') client.ask(7, 'item/commandExecution/requestApproval', {});
      if (failure === 'question') client.ask(7, 'item/tool/requestUserInput', {});
      if (failure === 'stale-answer') {
        client.notify('item/completed', { threadId: 'thread-1', turnId: 'unrelated', item: { type: 'agentMessage', text: '{"kind":"new"}' } });
        client.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-2', status: 'completed' } });
      } else {
        client.complete('thread-1', failure === 'turn' ? 'unrelated' : 'turn-2', 'completed',
          failure === 'target' ? '{"kind":"continue","target":"some-other-thread"}' : '{"kind":"new"}');
      }
      await rejected;
      if (failure === 'tool' || failure === 'question') assert.deepEqual(client.rejected, [7]);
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

test('the routing entry launches Codex with isolated feature and notification settings', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'feishu-matter-router-fixture-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = join(directory, 'codex-fixture.cjs');
  const unisolated = join(directory, 'isolation-overrides-missing');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) {
  console.log('codex-cli ${CODEX_VERSION}');
  process.exit(0);
}
const flags = ${JSON.stringify(isolatedFeatures)}.map(name => ({ name, enabled: !process.argv.includes('features.' + name + '=false') }));
const notify = process.argv.includes('notify=[]') ? [] : ['fixture-notifier'];
if (flags.some(flag => flag.enabled) || notify.length) fs.writeFileSync(${JSON.stringify(unisolated)}, '');
const send = value => console.log(JSON.stringify(value));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (!request.id) return;
  if (request.method === 'experimentalFeature/list') return send({ id: request.id, result: { data: flags } });
  if (request.method === 'config/read') return send({ id: request.id, result: { config: { notify } } });
  if (request.method === 'thread/start') return send({ id: request.id, result: { thread: { id: 'thread' } } });
  if (request.method !== 'turn/start') return send({ id: request.id, result: {} });
  send({ id: request.id, result: { turn: { id: 'turn' } } });
  send({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { type: 'agentMessage', text: '{"kind":"new"}' } } });
  send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } });
});
`, { mode: 0o700 });
  assert.equal(await matterIntentClassifier(executable)(input, new AbortController().signal), 'new');
  assert.equal(existsSync(unisolated), false);
});

test('the classifier refuses to start a thread when hooks, image generation or a notifier are enabled', async t => {
  for (const setting of ['hooks', 'image_generation', 'notify']) {
    await t.test(setting, async () => {
      const client = new RoutingFixture();
      if (setting === 'notify') client.notifier = ['fixture-notifier'];
      else client.enabledFeature = setting;
      await assert.rejects(classifyMatterIntent(client, input, new AbortController().signal), /isolated Codex routing settings/);
      assert.ok(!client.calls.some(call => call.method === 'thread/start'));
      assert.equal(client.ready, false);
    });
  }
});
