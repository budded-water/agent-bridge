import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { Config } from '../src/config.js';
import { Feishu } from '../src/feishu.js';
import { ChannelReplyNotSent } from '../src/reply.js';
import { PilotAdmission, type PilotScope } from '../src/handoff/gateway.js';
import { NativeExecutions } from '../src/handoff/native.js';
import { PilotInteractions } from '../src/handoff/interactions.js';
import type { ChannelReplyDraft } from '../src/channel-reply-store.js';
import type { ChannelReplyPort } from '../src/handoff/channel-replies.js';
import type { IncomingMessage } from '../src/types.js';
import { until } from './helpers.js';
import { defaultHttpInstance, type Client } from '@larksuiteoapi/node-sdk';

const draft = { group: 'oc_group', source: 'om_original', text: 'The approved text.\nTwo lines.' };

function fixture(t: TestContext, enabled = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'channel-reply-')));
  const project = join(root, 'project');
  mkdirSync(project);
  const scope: PilotScope = { installation: 'fixture', tenant: 'tenant', operator: 'ou_owner', chat: 'oc_private',
    projects: { pilot: project }, pilot: 'pilot', hubInstance: 'hub', source: 'source', rule: 'rule', agent: 'agent', agentUse: 'bridge-native' };
  const config: Config = { accessMode: 'allowlist', allowedTenant: 'tenant', allowedUsers: [scope.operator],
    approvalUsers: [scope.operator], approvalChat: scope.chat, enableGroups: false, groupContextMessages: 0, groupContextImages: 0,
    projects: scope.projects, projectRouting: 'manual', stateDirectory: join(root, 'state'), approvalTimeoutSeconds: 30, codexExecutable: 'codex' };
  const admission = new PilotAdmission(config.stateDirectory, scope);
  const native = new NativeExecutions(admission, config);
  const messages: { chat: string; text: string; id: string }[] = [];
  const sends: { value: ChannelReplyDraft; id: string }[] = [];
  let revision = 'first';
  let failure: Error | undefined;
  let onInspection: (() => Promise<void>) | undefined;
  let secret = 'fixture-secret';
  let verify = true;
  const port: ChannelReplyPort = {
    inspectChannelSource: async () => {
      const inspected = revision;
      const hook = onInspection;
      onInspection = undefined;
      await hook?.();
      return { name: 'Engineering', revision: inspected };
    },
    sendChannelReply: async (value, id, _expires, assertCurrent) => {
      assertCurrent();
      sends.push({ value, id });
      if (failure) throw failure;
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
      [secret], undefined, undefined, undefined, undefined, false, undefined, undefined, enabled ? port : undefined);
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
    timeout: () => { failure = Error('timeout'); },
    refuse: () => { failure = new ChannelReplyNotSent('provider refused'); },
    deferInspection: (hook: () => Promise<void>) => { onInspection = hook; },
    secret: (current: string) => { secret = current; },
    readback: (next: boolean) => { verify = next; },
    restart: async () => { await gateway.close(); gateway = open(); await gateway.recover(); },
  };
}

test('opted-in private draft sends once after exact owner confirmation with group ingress disabled', async t => {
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
  await assert.rejects(feishu.sendChannelReply(draft, 'operation-id', Date.now() + 2_000, () => {}), /refused/);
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

test('a credential change invalidates the queued preview instead of sending a redacted approval', async t => {
  const h = fixture(t);
  const proposed = await h.stage({ ...draft, text: 'Exact text with newly-secret-value' });
  h.secret('newly-secret-value');
  await h.restart();
  await h.gateway.flush();
  assert.equal(h.messages.length, 0);
  assert.equal(h.stored(proposed.id)?.status, 'stale');
});

test('competing source revisions cannot send the identical text twice', async t => {
  const h = fixture(t);
  const first = await h.stage();
  await h.gateway.flush();
  const firstPreview = h.messages[0]!.id;
  let release!: () => void;
  let started!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  try {
    h.deferInspection(() => { started(); return delayed; });
    h.gateway.receive(h.actor('/channel-reply-confirm ' + first.id, { parentId: firstPreview }));
    await entered;
    h.changeSource();
    const later = await h.stage();
    assert.notEqual(later.id, first.id);
    await h.gateway.flush();
    const secondPreview = h.messages.find(message => message.text.includes(later.id))!;
    h.gateway.receive(h.actor('/channel-reply-confirm ' + later.id, { parentId: secondPreview.id }));
    await until(() => h.stored(later.id)?.status === 'sent');
    assert.equal(h.sends[0]?.id, later.id);
  } finally { release(); }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h.sends.length, 1);
});

test('a confirmed provider refusal allows a fresh draft but cannot repeat the old approval', async t => {
  const h = fixture(t);
  h.refuse();
  const first = await h.stage();
  await h.gateway.flush();
  const confirm = h.actor('/channel-reply-confirm ' + first.id, { parentId: h.messages[0]!.id });
  h.gateway.receive(confirm);
  await until(() => h.stored(first.id)?.status === 'not_sent');
  h.gateway.receive(confirm);
  assert.notEqual((await h.stage()).id, first.id);
  assert.equal(h.sends.length, 1);
});

test('an interrupted confirmation reports its retained draft status after restart without dispatching', async t => {
  const h = fixture(t);
  const proposed = await h.stage();
  await h.gateway.flush();
  const event = h.actor('/channel-reply-confirm ' + proposed.id, { parentId: h.messages[0]!.id });
  const state = h.gateway.transport.state;
  state.transaction(() => {
    assert.ok(state.remember(event));
    state.channelReplies.retainConfirmation(h.scope, event.id, proposed.id, event.parentId!);
  });
  await h.restart();
  await h.gateway.flush();
  assert.equal(h.sends.length, 0);
  assert.ok(h.messages.some(row => row.text.includes('上次确认在网关停机时中断 · ' + proposed.id)));
  assert.equal(h.stored(proposed.id)?.status, 'pending');
});

test('Feishu readback requires the bound app and exact direct thread parent', async () => {
  const feishu = new Feishu({ appId: 'cli_fixture', appSecret: 'fixture' });
  const im = (feishu as unknown as {client: Client}).client.im.v1.message;
  const providerReply = {
    message_id: 'om_reply', chat_id: draft.group, parent_id: draft.source, root_id: draft.source,
    thread_id: 'omt_fixture', msg_type: 'text', sender: { id: 'cli_fixture', id_type: 'app_id', sender_type: 'app' },
    body: { content: JSON.stringify({ text: draft.text }) },
  };
  im.get = async () => ({ code: 0, data: { items: [providerReply] } });
  const { replyDigest } = await import('../src/channel-reply-store.js');
  const digest = replyDigest(draft.text);
  assert.equal(await feishu.verifyChannelReply(draft, 'om_reply', digest), true);
  providerReply.parent_id = 'om_other';
  assert.equal(await feishu.verifyChannelReply(draft, 'om_reply', digest), false);
  providerReply.parent_id = draft.source;
  providerReply.sender.id = 'cli_other';
  assert.equal(await feishu.verifyChannelReply(draft, 'om_reply', digest), false);
});

test('Feishu source lookup requires group membership, the tenant and a text body', async () => {
  const feishu = new Feishu({ appId: 'cli_fixture', appSecret: 'fixture' });
  const im = (feishu as unknown as {client: Client}).client.im.v1;
  im.chat.list = async () => ({ code: 0, data: { has_more: false, items: [{ chat_id: draft.group, chat_mode: 'group' }] } });
  const providerSource: NonNullable<NonNullable<Awaited<ReturnType<typeof im.message.get>>['data']>['items']>[number] = {
    message_id: draft.source, chat_id: draft.group, msg_type: 'text',
    sender: { id: 'ou_member', id_type: 'open_id', sender_type: 'user' },
    body: { content: '{"text":"source reply"}' },
  };
  im.message.get = async () => ({ code: 0, data: { items: [providerSource] } });
  const inspect = () => feishu.inspectChannelSource(draft.group, draft.source, 'tenant', Date.now() + 1000);
  assert.equal(await inspect(), undefined);
  providerSource.sender!.tenant_key = 'tenant';
  const first = await inspect();
  assert.ok(first?.revision);
  providerSource.body!.content = '{"text":"edited reply"}';
  assert.notEqual((await inspect())?.revision, first.revision);
  providerSource.body!.content = '{"image_key":"invalid_text"}';
  assert.equal(await inspect(), undefined);
});

test('restart retains preexisting ambiguous entries for the same draft without allowing another send', async t => {
  const h = fixture(t);
  const proposed = await h.stage();
  const db = new DatabaseSync(join(h.admission.stateDirectory, 'transport', 'bridge.db'));
  const historic = randomUUID();
  try {
    db.prepare("UPDATE channel_replies SET status='sending',text='' WHERE id=?").run(proposed.id);
    db.prepare(`INSERT INTO channel_replies(id,scope,"group",source,revision,digest,text,expires,delivery,status)
      SELECT ?,scope,"group",source,'earlier',digest,'',expires,?,'sending' FROM channel_replies WHERE id=?`)
      .run(historic, randomUUID(), proposed.id);
  } finally { db.close(); }
  await h.restart();
  assert.equal(h.stored(proposed.id)?.status, 'sending');
  assert.equal(h.stored(historic)?.status, 'sending');
  const existing = await h.stage();
  assert.ok([historic, proposed.id].includes(existing.id));
  assert.equal(h.sends.length, 0);
});

test('Feishu HTTP provider denial after dispatch is known not to have sent the reply', async t => {
  let attempts = 0;
  t.mock.method(defaultHttpInstance, 'post', async () => ({ tenant_access_token: 'fake', expire: 3600 }));
  t.mock.method(defaultHttpInstance, 'request', async () => {
    attempts++;
    throw { response: { data: { code: 230028 } } };
  });
  const feishu = new Feishu({ appId: 'cli_refusal_fixture', appSecret: 'fixture' });
  await assert.rejects(feishu.sendChannelReply(draft, 'intent', Date.now() + 2_000, () => {}), ChannelReplyNotSent);
  assert.equal(attempts, 1);
  feishu.close();
});

test('a pilot that has not opted in cannot admit reply drafts or confirmations', async t => {
  const h = fixture(t, false);
  assert.equal(h.gateway.channelReplies, undefined);
  assert.equal(h.gateway.receive(h.actor('/channel-reply-confirm ' + randomUUID())).status, 'ignored');
  await h.gateway.flush();
  assert.deepEqual(h.sends, []);
  assert.deepEqual(h.messages, []);
});
