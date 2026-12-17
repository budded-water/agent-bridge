import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { Config } from '../src/config.js';
import { Feishu } from '../src/feishu.js';
import { PilotAdmission, type PilotScope } from '../src/handoff/gateway.js';
import { NativeExecutions } from '../src/handoff/native.js';
import { PilotInteractions } from '../src/handoff/interactions.js';
import type { ChannelReplyDraft } from '../src/channel-reply-store.js';
import type { ChannelReplyPort } from '../src/handoff/channel-replies.js';
import type { IncomingMessage } from '../src/types.js';
import { until } from './helpers.js';
import type { Client } from '@larksuiteoapi/node-sdk';

const draft = { group: 'oc_group', source: 'om_original', text: 'The approved text.\nTwo lines.' };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'channel-reply-')));
  const project = join(root, 'project');
  mkdirSync(project);
  const scope: PilotScope = { installation: 'fixture', tenant: 'tenant', operator: 'ou_owner', chat: 'oc_private',
    projects: { pilot: project }, pilot: 'pilot', hubInstance: 'hub', source: 'source', rule: 'rule', agent: 'agent', agentUse: 'bridge-native' };
  const config: Config = { accessMode: 'allowlist', allowedTenant: 'tenant', allowedUsers: [scope.operator],
    approvalUsers: [scope.operator], approvalChat: scope.chat, enableGroups: true, groupContextMessages: 0, groupContextImages: 0,
    projects: scope.projects, projectRouting: 'manual', stateDirectory: join(root, 'state'), approvalTimeoutSeconds: 30, codexExecutable: 'codex' };
  const admission = new PilotAdmission(config.stateDirectory, scope);
  const native = new NativeExecutions(admission, config);
  const messages: { chat: string; text: string; id: string }[] = [];
  const sends: { value: ChannelReplyDraft; id: string }[] = [];
  let revision = 'first';
  let fail = false;
  let verify = true;
  const port: ChannelReplyPort = {
    inspectChannelSource: async () => ({ name: 'Engineering', revision }),
    sendChannelReply: async (value, id, _expires, assertCurrent) => {
      assertCurrent();
      sends.push({ value, id });
      if (fail) throw Error('timeout');
      return 'om_reply';
    },
    verifyChannelReply: async () => verify,
  };
  function open() {
    return new PilotInteractions(admission, config, { flush: async () => {}, diagnose: async () => ({ status: 'unavailable' }) },
      native, { send: async (chat, text) => {
        const id = 'om_preview_' + messages.length;
        messages.push({ chat, text, id });
        return id;
      } }, { addReaction: async () => 'reaction', findReaction: async () => undefined, removeReaction: async () => {} },
      ['fixture-secret'], undefined, undefined, undefined, undefined, false, undefined, port);
  }
  let gateway = open();
  const actor = (text: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage =>
    ({ tenant: scope.tenant, chat: scope.chat, user: scope.operator, chatType: 'p2p', id: randomUUID(), text, ...overrides });
  admission.confirmOwnerPrivateChat(actor('hello'));
  t.after(async () => { await gateway.close(); admission.close(); rmSync(root, { recursive: true, force: true }); });

  return {
    scope, config, admission, messages, sends, actor,
    get gateway() { return gateway; },
    stage: (value = draft) => gateway.channelReplies!.propose(value),
    stored: (id: string) => gateway.transport.state.channelReplies.get(scope, id),
    changeSource: () => { revision = 'changed'; },
    timeout: () => { fail = true; },
    readback: (next: boolean) => { verify = next; },
    restart: async () => { await gateway.close(); gateway = open(); },
  };
}

test('managed draft is previewed in private and exact quoted owner approval sends once', async t => {
  const h = fixture(t);
  const proposed = await h.stage();
  assert.deepEqual(await h.stage(), proposed);
  await h.gateway.flush();
  assert.equal(h.messages.length, 1);
  const preview = h.messages[0]!;
  assert.equal(preview.chat, h.scope.chat);
  assert.ok(preview.text.includes(draft.text) && preview.text.includes(draft.source) && preview.text.includes(draft.group));
  assert.equal(h.sends.length, 0);

  const confirm = '/channel-reply-confirm ' + proposed.id;
  h.gateway.receive(h.actor(confirm, { parentId: preview.id, user: 'ou_other' }));
  h.gateway.receive(h.actor(confirm, { parentId: preview.id, chatType: 'group' }));
  h.gateway.receive(h.actor(confirm, { parentId: 'om_wrong' }));
  assert.equal(h.sends.length, 0);

  const approved = h.actor(confirm, { parentId: preview.id });
  h.gateway.receive(approved);
  h.gateway.receive(approved);
  h.gateway.receive(h.actor(confirm, { parentId: preview.id }));
  await until(() => h.stored(proposed.id)?.status === 'sent');
  assert.equal(h.sends.length, 1);
  assert.deepEqual({ group: h.sends[0]!.value.group, source: h.sends[0]!.value.source, text: h.sends[0]!.value.text }, draft);
  assert.equal(h.sends[0]!.id, proposed.id);
  assert.equal(h.stored(proposed.id)?.text, '');
});

test('a changed source or undelivered private preview cannot authorize sending', async t => {
  const h = fixture(t);
  const proposed = await h.stage();
  const confirm = '/channel-reply-confirm ' + proposed.id;
  h.gateway.receive(h.actor(confirm, { parentId: 'om_unconfirmed' }));
  assert.equal(h.sends.length, 0);
  await h.gateway.flush();
  h.changeSource();
  h.gateway.receive(h.actor(confirm, { parentId: h.messages[0]!.id }));
  await until(() => h.stored(proposed.id)?.status === 'stale');
  assert.equal(h.sends.length, 0);
  assert.notEqual((await h.stage()).id, proposed.id);
});

test('an uncertain send survives restart and cannot authorize another send', async t => {
  const h = fixture(t);
  h.timeout();
  const proposed = await h.stage();
  await h.gateway.flush();
  const preview = h.messages[0]!.id;
  const confirm = '/channel-reply-confirm ' + proposed.id;
  h.gateway.receive(h.actor(confirm, { parentId: preview }));
  await until(() => h.sends.length === 1);
  await h.restart();
  assert.equal(h.stored(proposed.id)?.status, 'sending');
  assert.equal((await h.stage()).id, proposed.id);
  h.gateway.receive(h.actor(confirm, { parentId: preview }));
  h.gateway.receive(h.actor('/channel-reply-status ' + proposed.id));
  await h.gateway.flush();
  assert.equal(h.sends.length, 1);
  assert.ok(h.messages.some(row => row.text.includes('群回复发送结果未确认')));
});

test('owner status reads a known reply after a temporary readback failure', async t => {
  const h = fixture(t);
  h.readback(false);
  const proposed = await h.stage();
  await h.gateway.flush();
  h.gateway.receive(h.actor('/channel-reply-confirm ' + proposed.id, { parentId: h.messages[0]!.id }));
  await until(() => h.stored(proposed.id)?.status === 'accepted');
  h.readback(true);
  h.gateway.receive(h.actor('/channel-reply-status ' + proposed.id));
  await until(() => h.stored(proposed.id)?.status === 'sent');
  assert.equal(h.sends.length, 1);
});

test('Feishu reply uses the original source, stable UUID and no fallback on a withdrawn original', async () => {
  const feishu = new Feishu({ appId: 'cli_test', appSecret: 'fixture' });
  const im = (feishu as unknown as {client: Client}).client.im.v1.message;
  const calls: unknown[] = [];
  im.reply = async request => { calls.push(request); return { code: 230110 }; };
  im.create = async () => assert.fail('must not fall back to a group message');
  await assert.rejects(feishu.sendChannelReply(draft, 'operation-id', Date.now() + 2_000, () => {}), /acknowledgement/);
  assert.deepEqual(calls, [{ path: { message_id: draft.source },
    data: { msg_type: 'text', content: JSON.stringify({ text: draft.text }), reply_in_thread: true, uuid: 'operation-id' } }]);
});

test('an expired preview or a draft that would be redacted cannot authorize sending', async t => {
  const h = fixture(t);
  await assert.rejects(h.stage({ ...draft, text: 'fixture-secret' }), /Invalid channel reply draft/);
  const proposed = await h.stage();
  await h.gateway.flush();
  const preview = h.messages[0]!;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 60_000);
  h.gateway.receive(h.actor('/channel-reply-confirm ' + proposed.id, { parentId: preview.id }));
  await h.gateway.flush();
  assert.equal(h.sends.length, 0);
  assert.ok(h.messages.some(row => row.text.includes('预览已过期')));
});
