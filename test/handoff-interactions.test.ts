import { defaultHttpInstance, type Client } from '@larksuiteoapi/node-sdk';
import { visualReceiptCard } from '../src/visual-receipt-card.js';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, writeFileSync, unlinkSync, type ReadStream } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { WebSocketServer } from 'ws';
import type { Config } from '../src/config.js';
import { PilotAdmission, REQUEST_EVENT, type PilotScope } from '../src/handoff/gateway.js';
import { AutoloopSource, SourceOutbox } from '../src/handoff/source.js';
import { NativeExecutions, type ManagedCodex } from '../src/handoff/native.js';
import { PilotInteractions } from '../src/handoff/interactions.js';
import { personalCodexProjects, personalSessions, type PersonalCodexOptions } from '../src/handoff/personal-sessions.js';
import { ownerKey, type DeliveryOptions, type ContextPort } from '../src/types.js';
import { SteerTargetEnded } from '../src/codex/client.js';
import { CODEX_VERSION } from '../src/codex/generated/version.js';
import { FakeCodex, until } from './helpers.js';
import { readJournal } from '../src/handoff/journal.js';
import { Feishu, normalizeMessage } from '../src/feishu.js';
import { Outbox } from '../src/outbox.js';
import { queueVisualReceipt } from '../src/handoff/visual-receipt.js';
import type { VisualWorkflows } from '../src/handoff/visual-review-workflow.js';
import { fingerprint } from '../src/handoff/verification-profile.js';
import { acquireRoot, fenceFile, manageRuntime, openRuntimeControl, writePrivate } from '../src/handoff/ownership.js';
import { matterCard, normalizeMatterClick, NEW_MATTER_CHOICE } from '../src/matter-card.js';
import type { MatterIntent, MatterIntentClassifier, MatterIntentInput } from '../src/handoff/matter-intent.js';
import type { ApprovalClick, ApprovalView, ApprovalPresentation } from '../src/approval.js';

import { ManagedRefundObserver, projectRefundNotices } from '../src/handoff/refund-monitor.js';
import { RefundObserver } from '../src/sls-refund/observer.js';
import { parseObserverConfig, readEvaluations, readEvidence } from '../src/sls-refund/sls-source.js';
import { pollRefundObserver, readRefundEvidence } from '../src/sls-refund/poll.js';

class ManagedFake extends FakeCodex implements ManagedCodex {
  async start() { this.ready = true; this.generation = randomUUID(); }
  async close() { this.exit(); }
}

function setup(t: TestContext, publish: () => Promise<void> = async () => {}, context?: ContextPort, extraProjects: string[] = [],
  workflows: VisualWorkflows = {}, deferredFollowups = false, classifyMatter?: MatterIntentClassifier, personal?: (directory: string) => PersonalCodexOptions) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'handoff-interactions-')));
  const project = join(root, 'project'); mkdirSync(project);
  const projects = { pilot: project, ...Object.fromEntries(extraProjects.map(name => {
    const directory = join(root, name); mkdirSync(directory);
    return [name, directory];
  })) };
  const scope: PilotScope = { installation: 'fixture', tenant: 'tenant', operator: 'ou_owner', chat: 'chat', projects,
    pilot: 'pilot', hubInstance: 'hub', source: 'fixture', rule: 'pilot', agent: 'native', agentUse: 'bridge-native' };
  const config: Config = { allowedUsers: ['ou_owner', 'ou_admin'], accessMode: 'allowlist', allowedTenant: 'tenant', enableGroups: false,
    groupContextMessages: 0, groupContextImages: 0, approvalUsers: deferredFollowups ? [scope.operator] : ['ou_admin'], approvalChat: deferredFollowups ? scope.chat : 'admin', codexExecutable: 'codex',
    stateDirectory: join(root, 'state'), approvalTimeoutSeconds: 300, projects: scope.projects, projectRouting: 'manual' };
  let admission = new PilotAdmission(config.stateDirectory, scope);
  const codex = new ManagedFake();
  let native = new NativeExecutions(admission, config, () => codex, undefined, { deferredFollowups });
  const sent: { chat: string; text: string; id: string; options?: DeliveryOptions }[] = [];
  const reactions = new Map<string, string>();
  let send = async (chat: string, text: string, id: string, options?: DeliveryOptions): Promise<string | void> => {
    assert.ok(!options?.replyTo?.startsWith('card/'), 'Feishu cannot reply to a synthetic event ID');
    sent.push({ chat, text, id, options }); return 'delivered-' + id;
  };
  let remove = async (message: string) => { reactions.delete(message); };
  const cardUpdates: { message: string; view: ApprovalView; approval: ApprovalPresentation }[] = [];
  let updateVisual: import('../src/outbox.js').Sender['updateVisualReview'];
  const sender = { send: (chat: string, text: string, id: string, options?: DeliveryOptions) => send(chat, text, id, options),
    updateVisualReview: async (...args: Parameters<NonNullable<typeof updateVisual>>) => { await updateVisual?.(...args); },
    updateApproval: async (message: string, approval: ApprovalPresentation, view: ApprovalView) => { cardUpdates.push({ message, view, approval }); } };
  let add = async (message: string) => { const id = 'reaction-' + message; reactions.set(message, id); return id; };
  const port = { addReaction: (message: string) => add(message),
    findReaction: async (message: string) => reactions.get(message), removeReaction: (message: string) => remove(message) };
  const personalConfig = personal?.(project);
  let interactions = new PilotInteractions(admission, config, { flush: publish, diagnose: async () => ({ status: 'unavailable' }) }, native, sender, port, ['fixture-private-secret'], context, undefined, workflows, undefined, deferredFollowups, classifyMatter, personalConfig);
  const actor = (text: string, overrides = {}) => ({ tenant: scope.tenant, user: scope.operator, chat: scope.chat, id: randomUUID(), text, chatType: 'p2p' as const, ...overrides });
  const launch = async () => {
    const message = actor('Inspect this assigned task');
    const admitted = interactions.receive(message); assert.ok('request' in admitted);
    await interactions.flush();
    assert.ok(reactions.has(message.id));
    const grant = admission.store.reserve(admitted.request.id, 1); assert.equal(grant.kind, 'start');
    if (grant.kind !== 'start') throw new Error('Missing grant');
    const running = native.run(grant.permit);
    await until(() => codex.calls.some(call => call.method === 'turn/start'));
    const call = codex.calls.find(call => call.method === 'turn/start')!;
    const thread = String(call.params.threadId), turn = 'turn-2';
    return { message, request: admitted.request, running, thread, turn };
  };
  const restart = async (reopenAdmission = false, enableFollowups = deferredFollowups) => {
    await interactions.close();
    if (reopenAdmission) {
      admission.close();
      admission = new PilotAdmission(config.stateDirectory, scope);
      native = new NativeExecutions(admission, config, () => codex, undefined, { deferredFollowups: enableFollowups });
    }
    interactions = new PilotInteractions(admission, config, { flush: publish, diagnose: async () => ({ status: 'unavailable' }) }, native, sender, port, ['fixture-private-secret'], context, undefined, workflows, undefined, enableFollowups, classifyMatter, personalConfig);
    await interactions.recover();
    return interactions;
  };
  t.after(async () => { await native.stop(); await interactions.close(); admission.close(); rmSync(root, { recursive: true, force: true }); });
  return { config, get admission() { return admission; }, get native() { return native; }, codex, sent, cardUpdates, reactions, actor, launch, restart, get interactions() { return interactions; },
    setSend: (value: typeof send) => { send = value; }, setAdd: (value: typeof add) => { add = value; },
    setRemove: (value: typeof remove) => { remove = value; }, setVisualUpdate: (value: typeof updateVisual) => { updateVisual = value; } };
}

async function drain(h: ReturnType<typeof setup>) { for (let i = 0; i < 12; i++) await h.interactions.flush(); }

test('an operator-selected Web screenshot reaches the original task with only the visual acceptance action', async t => {
  const h = setup(t);
  h.config.approvalUsers = ['ou_owner'];
  h.config.approvalChat = 'chat';
  const active = await h.launch();
  h.codex.complete(active.thread, active.turn);
  await active.running;
  await drain(h);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'visual-web-candidate-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(root, '.gitignore'), '.ui-eval/\n');
  git('add', '.gitignore');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', 'https://github.com/example/web.git');
  const folder = join(root, '.ui-eval', 'visual-review');
  mkdirSync(folder, { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC', 'base64');
  const file = 'sidebar.png';
  writeFileSync(join(folder, file), png);
  const plan = join(root, '.ui-eval', 'review.json');
  const entry = { file, sha256: fingerprint(png), label: '订单侧栏 · 通过 · 已执行断言 1/1' };
  const planFor = (screenshot = entry, overrides: Record<string, unknown> = {}) => writeFileSync(plan, JSON.stringify({ format: 'web-screenshot', projectRoot: root,
    projectId: 'fixture', commit, pullRequest: 193, reviewFocus: '核对服务订单的位置', screenshots: [screenshot], ...overrides }), { mode: 0o600 });
  const state = h.interactions.transport.state;
  const workflows = { 'example/web': { executable: '/fixture-workflow', sha256: 'f'.repeat(64), base: 'main' } };
  const queue = () => queueVisualReceipt(h.admission, state, active.request.execution, plan, () => {}, workflows);
  planFor({ ...entry, file: '../sidebar.png' });
  await assert.rejects(queue, /Invalid Web visual receipt screenshot/);
  planFor({ ...entry, sha256: '0'.repeat(64) });
  await assert.rejects(queue, /differs from its plan/);
  const truncated = png.subarray(0, 33);
  const duplicateHeader = Buffer.concat([truncated, png.subarray(8)]);
  const chunk = (type: string, data: Buffer) => {
    const frame = Buffer.alloc(data.length + 12);
    frame.writeUInt32BE(data.length);
    frame.write(type, 4, 4, 'latin1');
    data.copy(frame, 8);
    frame.writeUInt32BE(crc32(frame.subarray(4, -4)), frame.length - 4);
    return frame;
  };
  const textData = Buffer.from('Label\0Value');
  const wrongType = Buffer.concat([png.subarray(0, -12), chunk('ôEXt', textData), png.subarray(-12)]);
  const imageData = png.subarray(41, -16);
  const splitData = Buffer.concat([truncated, chunk('IDAT', imageData.subarray(0, 6)), chunk('tEXt', textData),
    chunk('IDAT', imageData.subarray(6)), png.subarray(-12)]);
  const wrongCrc = Buffer.from(png);
  wrongCrc[wrongCrc.length - 1] = wrongCrc[wrongCrc.length - 1]! ^ 1;
  for (const invalid of [truncated, duplicateHeader, wrongType, splitData, wrongCrc]) {
    writeFileSync(join(folder, file), invalid);
    planFor({ ...entry, sha256: fingerprint(invalid) });
    await assert.rejects(queue, /differs from its plan/);
  }
  assert.equal(state.pending(Date.now(), true).length, 0);
  writeFileSync(join(folder, file), png);
  planFor(entry, { merge: true, pullRequest: undefined });
  await assert.rejects(queue, /requires a bound PR/);
  planFor(entry, { merge: true });
  await assert.rejects(queue, /requires a workflow with separate release authorization/);
  assert.equal(state.pending(Date.now(), true).length, 0);
  planFor();
  const receipt = await queue();
  assert.deepEqual(await queue(), receipt);
  const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
  t.after(() => sdk.close());
  const requests: { path: { message_id: string }; data: { msg_type: string; content: string; uuid: string } }[] = [];
  const patches: { path: { message_id: string }; data: { content: string } }[] = [];
  Object.assign(sdk, { client: { im: { v1: {
    image: { create: async ({ data }: { data: { image_type: string; image: ReadStream } }) => {
      assert.equal(data.image_type, 'message');
      const bytes = [];
      for await (const chunk of data.image) bytes.push(Buffer.from(chunk));
      assert.deepEqual(Buffer.concat(bytes), png);
      return { image_key: 'img_web_fixture' };
    } },
    message: { reply: async (value: typeof requests[number]) => {
      requests.push(value);
      return { code: 0, data: { message_id: 'web-card' } };
    }, patch: async (value: typeof patches[number]) => { patches.push(value); return { code: 0 }; } },
  } } } });
  await new Outbox(state, sdk).flushVisual();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.path.message_id, active.message.id);
  assert.equal(requests[0]!.data.msg_type, 'interactive');
  const card = JSON.parse(requests[0]!.data.content);
  assert.equal(card.header.title.content, 'Web UI 验收 · 1 张截图');
  const picture = card.body.elements.find((element: { tag: string }) => element.tag === 'img');
  assert.equal(picture.img_key, 'img_web_fixture');
  assert.equal(picture.preview, true);
  assert.equal(picture.alt.content, entry.label);
  assert.doesNotMatch(requests[0]!.data.content, /通过 · 断言 1\/1/);
  assert.deepEqual(card.body.elements.filter((element: { tag: string }) => element.tag === 'button')
    .map((element: { text: { content: string } }) => element.text.content), ['仅确认验收']);
  assert.doesNotMatch(requests[0]!.data.content, /sidebar\.png|自动化检查通过/);
  const { tenant, user, chat } = active.message;
  const click = { tenant, user, chat, message: 'web-card', id: receipt.delivery, decision: 'accept' as const };
  h.setVisualUpdate((...args) => sdk.updateVisualReview(...args));
  assert.equal(h.interactions.visualReviewAction({ ...click, decision: 'merge' }), 'rejected');
  assert.equal(h.interactions.visualReviewAction({ ...click, user: 'ou_other' }), 'rejected');
  assert.equal(h.interactions.visualReviewAction(click), 'accepted');
  assert.equal(h.interactions.visualReviewAction(click), 'duplicate');
  await until(() => patches.length === 1);
  assert.equal(patches[0]!.path.message_id, 'web-card');
  assert.match(patches[0]!.data.content, /人工验收通过/);
  assert.doesNotMatch(patches[0]!.data.content, /通过 · 断言 1\/1/);
  assert.equal(state.visualReviews.take(), undefined);
  assert.equal(h.admission.store.requests().length, 1);
  assert.equal(state.confirmedAnswer(h.actor('继续', { parentId: 'web-card' })), active.request.execution);

  planFor(entry, { merge: true });
  const mergeWorkflows = { 'example/web': { ...workflows['example/web'], manualRelease: true as const } };
  const next = await queueVisualReceipt(h.admission, state, active.request.execution, plan, () => {}, mergeWorkflows);
  assert.notEqual(next.delivery, receipt.delivery);
  const mergeView = state.visualReviews.view(next.delivery);
  assert.equal(mergeView?.binding.workflow?.manualRelease, true);
  assert.deepEqual(await queueVisualReceipt(h.admission, state, active.request.execution, plan, () => {}, mergeWorkflows), next);
});

test('owner visual evidence is paired by scenario, sent once after retry and binds the quote to its task', async t => {
  const h = setup(t);
  h.config.approvalUsers = ['ou_owner'];
  h.config.approvalChat = 'chat';
  const active = await h.launch();
  const execution = active.request.execution;
  const state = h.interactions.transport.state;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'visual-candidate-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(root, '.gitignore'), '.ui-eval/\n');
  git('add', '.gitignore');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  const repository = 'https://example.test/ui.git';
  git('remote', 'add', 'origin', repository);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB9sAAAAASUVORK5CYII=', 'base64');
  const make = (checkpoint: string, label: string, dirtyTree = false, status = 'passed') => {
    const run = randomUUID();
    const dir = join(root, '.ui-eval/wechat-runs', run);
    mkdirSync(dir, { recursive: true });
    const imagePath = join(dir, checkpoint + '.png');
    writeFileSync(imagePath, png);
    const json = JSON.stringify({ apiVersion: 'uieval.io/wechat-pilot-v1', kind: 'WechatPilotResult',
      executionId: run, projectId: 'fixture', sourceCommit: commit, scenarioId: checkpoint, status, cleanup: 'completed',
      sourceDigest: 'sha256:' + fingerprint(JSON.stringify({ commitSha: commit, dirtyTree, repository })),
      runtimeDigest: 'sha256:' + 'b'.repeat(64), assertions: { passed: 4, failed: 0 },
      screenshots: [{ checkpointId: checkpoint, path: checkpoint + '.png', digest: 'sha256:' + fingerprint(png), widthPx: 1, heightPx: 1 }] });
    writeFileSync(join(dir, 'report.json'), json);
    return { imagePath, entry: { run, checkpoint, label, reportSha256: fingerprint(json) } };
  };
  const home = make('home', '游客首页');
  const profile = make('profile', '个人中心 ~~选中态~~');
  const plan = join(root, '.ui-eval/receipt.json');
  const planFor = (scenes: (typeof home.entry)[], overrides = {}) => writeFileSync(plan, JSON.stringify({
    projectRoot: root, projectId: 'fixture', commit, reviewFocus: '检查选中态', scenes, ...overrides,
  }), { mode: 0o600 });
  planFor([home.entry, profile.entry]);
  const queue = () => queueVisualReceipt(h.admission, state, execution, plan, () => {});
  await assert.rejects(queue, /completed owner-private/);
  h.codex.complete(active.thread, active.turn);
  await active.running;
  await drain(h);
  await assert.rejects(queueVisualReceipt(h.admission, state, execution, plan, () => {
    h.admission.store.maintenance.quiesce();
  }), /paused/);
  h.admission.store.maintenance.resume();
  planFor([make('dirty', '临时改动', true).entry]);
  await assert.rejects(queue, /Invalid or foreign visual receipt report/);
  planFor([make('changed', '候选曾变化', false, 'inconclusive').entry]);
  await assert.rejects(queue, /Invalid or foreign visual receipt report/);
  planFor([home.entry, profile.entry]);
  git('remote', 'set-url', 'origin', 'https://example.test/foreign.git');
  await assert.rejects(queue, /Invalid or foreign visual receipt report/);
  git('remote', 'set-url', 'origin', repository);
  writeFileSync(home.imagePath, Buffer.concat([png, Buffer.from('changed')]));
  await assert.rejects(queue, /differs from its report/);
  writeFileSync(home.imagePath, png);
  const receipt = await queue();
  assert.deepEqual(await queue(), receipt);
  planFor([home.entry, profile.entry], { commit: 'f'.repeat(40) });
  await assert.rejects(queue, /candidate changed/);
  planFor([home.entry, profile.entry]);

  const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
  t.after(() => sdk.close());
  const uploads: Buffer[] = [];
  const ordinary: string[] = [];
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>(resolve => { releaseUpload = resolve; });
  let recalled = false;
  let contentRejected = false;
  let afterUpload = () => {};
  let standalone = false;
  const replies: { path: { message_id: string }; data: { msg_type: string; content: string; uuid: string } }[] = [];
  const updates: { path: { message_id: string }; data: { content: string } }[] = [];
  Object.assign(sdk, { client: { im: { v1: {
    image: { create: async ({ data }: { data: { image_type: string; image: ReadStream & { name: string } } }) => {
      assert.equal(data.image_type, 'message');
      assert.equal(data.image.name, 'screenshot.png');
      const chunks = [];
      for await (const chunk of data.image) chunks.push(Buffer.from(chunk));
      uploads.push(Buffer.concat(chunks));
      if (uploads.length === 1) await uploadGate;
      afterUpload();
      return { image_key: 'img_fixture_' + uploads.length };
    } },
    message: { create: async () => { standalone = true; return { code: 0 }; },
      patch: async (value: typeof updates[number]) => { updates.push(value); return { code: 0 }; }, reply: async (value: typeof replies[number]) => {
      if (recalled) return { code: 230011 };
      if (contentRejected) return { code: 230028 };
      if (value.data.uuid !== receipt.delivery) {
        ordinary.push(value.path.message_id);
        return { code: 0, data: { message_id: 'ordinary-reply' } };
      }
      replies.push(value);
      if (replies.length === 1) throw Error('fixture send outcome unavailable');
      return { code: 0, data: { message_id: 'visual-receipt' } };
    } },
  } } } });
  const quote = h.actor('继续检查图标。', { parentId: 'visual-receipt' });
  const databasePath = join(h.config.stateDirectory, 'transport/bridge.db');
  assert.equal(readFileSync(databasePath).includes(png.toString('base64')), true);
  const outbox = new Outbox(state, sdk);
  const upload = outbox.flushVisual();
  await until(() => uploads.length === 1);
  state.send(quote.chat, '常规回复', { replyTo: 'ordinary-trigger' });
  try {
    await outbox.flush();
    assert.deepEqual(ordinary, ['ordinary-trigger']);
  } finally { releaseUpload(); await upload; }
  assert.equal(state.confirmedAnswer(quote), undefined);
  assert.equal(readFileSync(databasePath).includes(png.toString('base64')), false);
  const db = new DatabaseSync(databasePath);
  try { db.prepare('UPDATE outbox SET next=0 WHERE id=?').run(receipt.delivery); }
  finally { db.close(); }
  await new Outbox(state, sdk).flushVisual();
  assert.deepEqual(uploads, [png, png]);
  assert.deepEqual(replies[0], replies[1]);
  assert.equal(replies[1]?.path.message_id, active.message.id);
  assert.equal(replies[1]?.data.uuid, receipt.delivery);
  assert.equal(replies[1]?.data.msg_type, 'interactive');
  const rendered = JSON.parse(replies[1]!.data.content);
  assert.equal(rendered.schema, '2.0');
  assert.equal(rendered.header.title.content, '微信 UI 验证 · 2/2 个场景通过');
  assert.equal(rendered.body.elements[1].content, '**待人工验收**');
  const gallery = rendered.body.elements.find((element: { tag: string }) => element.tag === 'column_set');
  assert.equal(gallery.tag, 'column_set');
  assert.equal(gallery.flex_mode, 'bisect');
  assert.deepEqual(gallery.columns.map(({ elements: [name, result, image] }: { elements: [
    { text: { tag: string; content: string } }, { text: { content: string } },
    { tag: string; img_key: string; scale_type: string; preview: boolean },
  ] }) => [name.text.tag, name.text.content, result.text.content, image.tag, image.img_key, image.scale_type, image.preview]), [
    ['plain_text', '游客首页', '通过 · 断言 4/4', 'img', 'img_fixture_1', 'fit_horizontal', true],
    ['plain_text', '个人中心 ~~选中态~~', '通过 · 断言 4/4', 'img', 'img_fixture_2', 'fit_horizontal', true],
  ]);
  assert.equal(state.confirmedAnswer(quote), execution);
  assert.equal(state.confirmedAnswer({ ...quote, user: 'someone-else' }), undefined);
  const button = rendered.body.elements.at(-1);
  assert.equal(button.text.content, '仅确认验收');
  assert.equal(button.width, 'fill');
  const click = { tenant: quote.tenant, chat: quote.chat, user: quote.user, message: 'visual-receipt', id: receipt.delivery, decision: 'accept' as const };
  const turns = h.codex.calls.filter(call => call.method === 'turn/start').length;
  h.setVisualUpdate((...args) => sdk.updateVisualReview(...args));
  assert.equal(h.interactions.visualReviewAction({ ...click, message: 'wrong-card' }), 'rejected');
  assert.equal(h.interactions.visualReviewAction({ ...click, user: 'ou_admin' }), 'rejected');
  assert.equal(h.interactions.visualReviewAction(click), 'accepted');
  assert.equal(h.interactions.visualReviewAction(click), 'duplicate');
  await until(() => updates.length === 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.path.message_id, 'visual-receipt');
  const renderedUpdate = JSON.parse(updates[0]!.data.content);
  assert.match(updates[0]!.data.content, /人工验收通过 · 待交付/);
  assert.deepEqual(renderedUpdate.body.elements.find((element: { tag: string }) => element.tag === 'column_set'), gallery);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, turns);
  unlinkSync(home.imagePath);
  assert.deepEqual(await queue(), receipt);
  writeFileSync(home.imagePath, png);
  assert.equal(state.pending(Date.now(), true).length, 0);
  planFor([home.entry]);
  const orphaned = await queue();
  recalled = true;
  await new Outbox(state, sdk).flushVisual();
  assert.equal(standalone, false);
  assert.deepEqual(await queue(), { ...orphaned, status: 'target-unavailable' });
  recalled = false;
  contentRejected = true;
  planFor([profile.entry]);
  const rejected = await queue();
  await new Outbox(state, sdk).flushVisual();
  assert.deepEqual(await queue(), { ...rejected, status: 'content-rejected' });
  contentRejected = false;
  state.send(quote.chat, 'Earlier blocked reply', { replyTo: 'ordinary-trigger' });
  planFor([profile.entry], { reviewFocus: '再核对颜色' });
  const expired = await queue();
  const expiryDb = new DatabaseSync(databasePath);
  expiryDb.prepare('UPDATE outbox SET next=? WHERE visual_images IS NULL').run(Date.now() + 60_000);
  expiryDb.prepare('UPDATE outbox SET visual_expires=0 WHERE id=?').run(expired.delivery);
  const uploadsBeforeExpiry = uploads.length;
  try { await new Outbox(state, sdk).flushVisual(); }
  finally {
    expiryDb.prepare('DELETE FROM outbox WHERE visual_images IS NULL').run();
    expiryDb.close();
  }
  assert.equal(uploads.length, uploadsBeforeExpiry);
  assert.deepEqual(await queue(), { ...expired, status: 'delivery-unconfirmed' });
  assert.equal(readFileSync(databasePath).includes(png.toString('base64')), false);
  assert.equal(state.pending(Date.now(), true).length, 0);

  planFor([home.entry, profile.entry], { reviewFocus: '核对短屏图标' });
  const interrupted = await queue();
  let now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  afterUpload = () => { now += 56 * 60_000; };
  try { await new Outbox(state, sdk).flushVisual(); }
  finally { afterUpload = () => {}; clock.mock.restore(); }
  assert.equal(uploads.length, uploadsBeforeExpiry + 1);
  assert.deepEqual(await queue(), { ...interrupted, status: 'delivery-unconfirmed' });
  assert.equal(h.interactions.receive(quote).status, 'task-reply');
  const taskReply = h.admission.store.taskReply(JSON.stringify([quote.tenant, quote.id]));
  assert.ok(taskReply?.followup);
  const followup = h.admission.store.request(taskReply.followup)!;
  assert.equal(followup.conversation, active.request.conversation);
  assert.match(followup.input, /"phase":"reviewed"/);

  h.interactions.receive(h.actor('/matter-new 发版核对'));
  const scope = { owner: ownerKey(active.message), project: h.admission.project };
  const alternate = h.admission.store.matters.focus(scope)!;
  const chooseSource = h.actor('发版核对：确认截图状态', { parentId: 'visual-receipt' });
  const chooseAlternate = h.actor('发版核对：检查版本说明', { parentId: 'visual-receipt' });
  for (const message of [chooseSource, chooseAlternate]) {
    assert.equal(h.interactions.receive(message).status, 'matter-choice');
    assert.equal(h.admission.store.requestForMessage(message), undefined);
  }
  await drain(h);
  await h.restart(true);
  for (const [message, choice] of [[chooseSource, 'default'], [chooseAlternate, alternate]] as const) {
    const sent = h.sent.find(item => item.options?.replyTo === message.id && item.options.matterCard)!;
    const card = sent.options!.matterCard!;
    assert.equal(h.interactions.matterAction({ ...card, event: randomUUID(), message: 'delivered-' + sent.id, choice }), 'accepted');
  }
  const same = h.admission.store.requestForMessage(chooseSource)!;
  assert.equal(h.admission.store.conversationThread(same.conversation), active.thread);
  assert.match(same.input, /"phase":"reviewed"/);
  const other = h.admission.store.requestForMessage(chooseAlternate)!;
  assert.equal(other.conversation, alternate);
  assert.equal(other.input, '检查版本说明');
});

test('managed visual submission can acknowledge validation slower than native controls', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'visual-control-')));
  writePrivate(join(root, fenceFile), { version: 1, role: 'pilot', root, data: root, operation: 'fixture' });
  const lease = await acquireRoot(root, 'pilot', root);
  const controller = await openRuntimeControl(lease, async request => {
    if (request.reference !== 'approved-plan') throw Error('Fixture rejection');
    await new Promise(resolve => setTimeout(resolve, 1600));
    return { delivery: 'fixture-receipt' };
  });
  t.after(async () => { await controller.close(true); await lease.release(); rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(manageRuntime(root, 'visual-receipt', 'task', 'wrong-plan'), /rejected by the gateway/);
  assert.deepEqual(await manageRuntime(root, 'visual-receipt', 'task', 'approved-plan'), { delivery: 'fixture-receipt' });
});

test('visual action reconciliation retries a failed result write without repeating the effect', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'visual-retry-result-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, 'adapter');
  const writes = join(root, 'writes');
  const script = '#!' + process.execPath + '\n' +
    'require("node:fs").appendFileSync(' + JSON.stringify(writes) + ',"merge\\n");\n' +
    'console.log(JSON.stringify({...JSON.parse(process.argv[2]),status:"merged",mergeCommit:"' + 'b'.repeat(40) + '"}));\n';
  writeFileSync(executable, script, { mode: 0o700 });
  const workflow = { executable, sha256: fingerprint(script), base: 'main' };
  const repository = 'example/project';
  const h = setup(t, undefined, undefined, [], { [repository]: workflow });
  h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const owner = h.actor('');
  const state = h.interactions.transport.state;
  const id = randomUUID();
  state.visualReviews.register(id, owner, 'fixture', { repository, commit: 'a'.repeat(40), pullRequest: 19, workflow });
  state.visualReviews.delivered(id, 'om_fixture', [{ caption: '首页', key: 'img_fixture' }]);
  const finish = state.visualReviews.finish.bind(state.visualReviews);
  let attempts = 0;
  t.mock.method(state.visualReviews, 'finish', (...args: Parameters<typeof finish>) => {
    if (++attempts === 1) throw Error('Injected transient store failure');
    finish(...args);
  });
  const click = { tenant: owner.tenant, chat: owner.chat, user: owner.user, message: 'om_fixture', id, decision: 'merge' as const };
  assert.equal(h.interactions.visualReviewAction(click), 'accepted');
  await h.interactions.flush();
  await until(() => attempts === 1);
  assert.equal(state.visualReviews.view(id)?.phase, 'merging');
  await h.interactions.flush();
  assert.equal(state.visualReviews.view(id)?.phase, 'merged');
  assert.equal(readFileSync(writes, 'utf8'), 'merge\n');
  assert.equal(h.interactions.visualReviewAction(click), 'duplicate');

  const revoked = randomUUID();
  state.visualReviews.register(revoked, owner, 'fixture', { repository, commit: 'a'.repeat(40), pullRequest: 20, workflow });
  state.visualReviews.delivered(revoked, 'om_revoked', [{ caption: '首页', key: 'img_fixture' }]);
  assert.equal(state.transaction(() => state.visualReviews.decide({ ...click, id: revoked, message: 'om_revoked' })), 'accepted');
  h.config.approvalUsers = ['ou_admin'];
  await h.restart(true);
  await drain(h);
  assert.equal(h.interactions.transport.state.visualReviews.view(revoked)?.phase, 'merge-blocked');
  assert.deepEqual(h.interactions.transport.state.visualReviews.view(revoked)?.result, { status: 'blocked', reason: 'authorization' });
  assert.equal(readFileSync(writes, 'utf8'), 'merge\n');
});

test('single-action review reports a conflict and asks about release only for a verified merge', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'visual-single-merge-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, 'adapter');
  const writes = join(root, 'writes');
  const repository = 'example/project';
  const commit = 'a'.repeat(40), mergeCommit = 'b'.repeat(40);
  const script = [
    '#!' + process.execPath,
    'const input = JSON.parse(process.argv[2]);',
    'if (input.action !== "merge" || input.manualRelease !== true) throw Error("Unexpected authority");',
    'if (input.pullRequest === 31) console.log(JSON.stringify({...input,status:"blocked",reason:"conflict"}));',
    'else if (input.pullRequest === 33) process.exit(1);',
    'else if (input.pullRequest === 34) console.log(JSON.stringify({...input,status:"blocked",reason:"stale-source"}));',
    'else if (input.pullRequest === 36) console.log(JSON.stringify({...input,status:"blocked",reason:"release-policy"}));',
    'else {',
    '  require("node:fs").appendFileSync(' + JSON.stringify(writes) + ', JSON.stringify(input) + "\\n");',
    '  console.log(JSON.stringify({...input,status:"merged",mergeCommit:"' + mergeCommit + '"}));',
    '}',
  ].join('\n');
  writeFileSync(executable, script, { mode: 0o700 });
  const workflow = { executable, sha256: fingerprint(script), base: 'main', manualRelease: true as const, uploadTarget: 'legacy-dev' };
  const h = setup(t, undefined, undefined, [], { [repository]: workflow });
  h.config.approvalUsers = ['ou_owner'];
  h.config.approvalChat = 'chat';
  const active = await h.launch();
  h.codex.complete(active.thread, active.turn);
  await active.running;
  await drain(h);
  const state = h.interactions.transport.state;
  const images = [{ caption: '侧栏', key: 'img_fixture' }];
  const body = 'Web UI 验收 · 1 张截图\n浏览器截图 · 候选\n核对侧栏';
  const register = (pullRequest: number) => {
    const binding = { repository, commit, pullRequest, workflow };
    const transport = h.interactions.transport.state;
    const { delivery: id } = transport.projectVisualReceipt(active.request, { evidence: String(pullRequest), body, images: [], binding });
    const message = 'om_card_' + pullRequest;
    transport.delivered(id, message, images);
    return { ...active.message, message, id, decision: 'merge' as const };
  };
  const buttons = (id: string) => visualReceiptCard(body, images, state.visualReviews.view(id)).body.elements
    .filter(element => element.tag === 'button').map(element => Reflect.get(element, 'text').content);
  const conflict = register(31);
  assert.deepEqual(buttons(conflict.id), ['通过并合并 PR']);
  assert.equal(h.interactions.visualReviewAction({ ...conflict, decision: 'accept' }), 'rejected');
  assert.equal(h.interactions.visualReviewAction(conflict), 'accepted');
  const waitFor = async (id: string, phase: string) => {
    await h.interactions.flush();
    await until(() => h.interactions.transport.state.visualReviews.view(id)?.phase === phase);
  };
  await waitFor(conflict.id, 'merge-blocked');
  assert.match(JSON.stringify(visualReceiptCard(body, images, state.visualReviews.view(conflict.id))), /PR 与目标分支有冲突/);
  assert.deepEqual(buttons(conflict.id), []);
  const notices = () => h.sent.filter(item => item.text.includes('接下来要部署或发版吗'));
  assert.equal(notices().length, 0);
  assert.equal(h.interactions.visualReviewAction(conflict), 'duplicate');
  const followup = h.actor('解决冲突', { parentId: conflict.message });
  h.interactions.receive(followup);
  const repair = h.admission.store.requestForMessage(followup)!;
  assert.equal(h.admission.store.conversationThread(repair.conversation), active.thread);
  assert.match(repair.input, /"reason":"conflict"/);

  const stale = register(34);
  assert.equal(h.interactions.visualReviewAction(stale), 'accepted');
  await waitFor(stale.id, 'merge-blocked');
  assert.match(JSON.stringify(visualReceiptCard(body, images, state.visualReviews.view(stale.id))), /PR 候选已更新/);
  const releasePolicy = register(36);
  assert.equal(h.interactions.visualReviewAction(releasePolicy), 'accepted');
  await waitFor(releasePolicy.id, 'merge-blocked');
  assert.match(JSON.stringify(visualReceiptCard(body, images, state.visualReviews.view(releasePolicy.id))), /无法与发布分开/);
  assert.equal(notices().length, 0);

  const success = register(32);
  assert.equal(h.interactions.visualReviewAction(success), 'accepted');
  assert.equal(h.interactions.visualReviewAction(success), 'duplicate');
  await waitFor(success.id, 'merged');
  assert.deepEqual(buttons(success.id), []);
  assert.equal(h.interactions.visualReviewAction({ ...success, decision: 'upload' }), 'rejected');
  assert.deepEqual(readFileSync(writes, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    { id: success.id, action: 'merge', repository, commit, pullRequest: 32, base: 'main', manualRelease: true },
  ]);
  await drain(h);
  assert.equal(notices().length, 1);
  assert.equal(notices()[0]!.options?.replyTo, success.message);
  assert.match(notices()[0]!.text, /example\/project PR #32/);
  const continuation = h.actor('上线', { parentId: 'delivered-' + notices()[0]!.id });
  h.interactions.receive(continuation);
  const release = h.admission.store.requestForMessage(continuation)!;
  assert.equal(h.admission.store.conversationThread(release.conversation), active.thread);
  assert.match(release.input, new RegExp(mergeCommit));

  const uncertain = register(33);
  assert.equal(h.interactions.visualReviewAction(uncertain), 'accepted');
  await waitFor(uncertain.id, 'merge-unknown');
  assert.equal(notices().length, 1);
  const inspection = { id: uncertain.id, action: 'merge', repository, commit, pullRequest: 33, base: 'main',
    evidence: 'Provider confirmed merge after a response loss', status: 'merged', mergeCommit };
  assert.equal(state.reconcileVisualOperation(uncertain.id, inspection).status, 'recorded');
  assert.equal(state.reconcileVisualOperation(uncertain.id, inspection).status, 'duplicate');
  await h.restart(true);
  await drain(h);
  assert.deepEqual(notices().map(notice => notice.options?.replyTo), [success.message, uncertain.message]);

  const retained = h.interactions.transport.state;
  const attempts: string[] = [];
  h.setSend(async (chat, text, id, options) => {
    if (text.includes('接下来要部署或发版吗')) {
      assert.ok(options?.deliverBefore && options.deliverBefore > Date.now());
      attempts.push(id);
      throw Error('Feishu accepted the message but its acknowledgment was lost');
    }
    h.sent.push({ chat, text, id, options });
    return 'delivered-' + id;
  });
  const lost = register(35);
  assert.equal(h.interactions.visualReviewAction(lost), 'accepted');
  await waitFor(lost.id, 'merged');
  await drain(h);
  await until(() => attempts.length === 1);
  retained.send(active.message.chat, '后续普通消息');
  await drain(h);
  assert.ok(h.sent.some(item => item.text === '后续普通消息'));
  const recordedEffects = readFileSync(writes, 'utf8');
  let now = Date.now() + 5_000;
  const clock = t.mock.method(Date, 'now', () => now);
  try {
    await h.restart(true);
    await drain(h);
    await until(() => attempts.length === 2);
    assert.equal(attempts[0], attempts[1]);
    now += 56 * 60_000;
    await drain(h);
    assert.equal(attempts.length, 2);
    const final = h.interactions.transport.state;
    assert.equal(final.visualReviews.view(lost.id)?.phase, 'merged');
    assert.equal(final.visualReviews.take(), undefined);
    assert.equal(final.pending(Date.now(), true).length, 0);
    assert.equal(readFileSync(writes, 'utf8'), recordedEffects);
    const database = new DatabaseSync(join(h.admission.stateDirectory, 'transport', 'bridge.db'), { readOnly: true });
    try {
      assert.equal(database.prepare('SELECT status FROM projected_control_notices WHERE id=?').get(attempts[0]!)?.status,
        'delivery-unconfirmed');
    } finally { database.close(); }
  } finally { clock.mock.restore(); }
});

for (const [name, reference] of [
  ['iOS candidate', 'ios:release-41@sha256:' + 'a'.repeat(64)],
  ['Web preview', 'https://preview.example.test/build/17?commit=' + 'b'.repeat(40)],
] as const) test('owner confirms the exact ' + name + ' checkpoint after reopening admission and resumes once', async t => {
  const h = setup(t);
  h.config.approvalUsers = ['ou_owner'];
  h.config.approvalChat = 'chat';
  const first = await h.launch();
  const wait = h.actor('/delivery-wait ' + first.request.execution + ' ' + reference);
  h.interactions.receive(wait);
  assert.equal(h.admission.store.deliveryCheckpoint(wait, first.request.project, first.request.execution), undefined);
  h.codex.complete(first.thread, first.turn);
  await first.running;

  const registered = h.actor(wait.text);
  h.interactions.receive(registered);
  const saved = h.admission.store.deliveryCheckpoint(registered, first.request.project, first.request.execution);
  assert.ok(saved);
  assert.deepEqual({ ...saved }, { execution: first.request.execution, reference, resumed: null });
  await h.restart(true);
  const before = h.admission.store.requests().length;
  const query = h.actor('/delivery ' + first.request.execution);
  h.interactions.receive(query);
  await drain(h);
  const view = h.sent.find(row => row.options?.replyTo === query.id);
  assert.ok(view);
  assert.ok(view.text.includes('等待确认这份证据'));
  assert.ok(view.text.includes(reference));
  const confirmationHeader = '/delivery-confirm ' + first.request.execution + ' ' + reference;
  const copyable = view.text.split('\n').find(line => line.startsWith('/delivery-confirm '));
  assert.equal(copyable, confirmationHeader);
  assert.doesNotMatch(view.text, /\n后续任务内容/);
  const waitReplacement = h.actor(wait.text + '-other');
  h.interactions.receive(waitReplacement);
  const followup = '  candidate: inspect\n    requested: Check the recorded candidate only';
  const confirm = (candidate = reference) => '/delivery-confirm ' + first.request.execution + ' ' + candidate + '\n' + followup;
  for (const malformed of [confirm(reference + '-other'), copyable!]) {
    h.interactions.receive(h.actor(malformed));
  }
  for (const overrides of [{ user: 'ou_admin' }, { chat: 'admin' }, { tenant: 'foreign' }, { chatType: 'group' }]) {
    assert.equal(h.interactions.receive(h.actor(confirm(), overrides)).status, 'ignored');
  }
  assert.equal(h.admission.store.requests().length, before);
  const action = h.actor(confirm());
  assert.equal(h.interactions.receive(action).status, 'task-reply');
  assert.equal(h.interactions.receive(action).status, 'ignored');
  h.interactions.receive(h.actor(confirm()));
  assert.equal(h.admission.store.requests().length, before + 1);
  await h.restart(true);
  await drain(h);
  const checkpoint = h.admission.store.deliveryCheckpoint(action, first.request.project, first.request.execution);
  assert.ok(checkpoint?.resumed);
  const continuation = h.admission.store.request(checkpoint.resumed)!;
  assert.equal(continuation.conversation, first.request.conversation);
  assert.equal(h.admission.store.conversationThread(continuation.conversation), first.thread);
  assert.ok(continuation.input.includes(reference));
  assert.ok(continuation.input.includes('\n' + followup + '\n\n'));
  const receipt = h.sent.filter(row => row.options?.replyTo === action.id && row.text.includes('已记录证据确认'));
  assert.equal(receipt.length, 1);
  const grant = h.admission.store.reserve(continuation.id, 2);
  assert.equal(grant.kind, 'start');
  if (grant.kind !== 'start') throw Error('Expected continuation reservation');
  h.codex.calls.length = 0;
  const running = h.native.run(grant.permit);
  await until(() => h.codex.calls.some(call => call.method === 'turn/start'));
  assert.equal(h.codex.calls.find(call => call.method === 'thread/resume')?.params.threadId, first.thread);
  const turns = h.codex.calls.filter(call => call.method === 'turn/start');
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.params.threadId, first.thread);
  assert.ok(JSON.stringify(turns[0]!.params.input).includes(reference));
  h.codex.complete(first.thread, 'turn-3');
  await running;
});

test('delivery confirmation waits for verifiable original journal evidence', async t => {
  const h = setup(t);
  h.config.approvalUsers = ['ou_owner'];
  h.config.approvalChat = 'chat';
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const reference = 'ios:release-42@sha256:example';
  const register = h.actor('/delivery-wait ' + first.request.execution + ' ' + reference);
  const journal = join(h.config.stateDirectory, 'executions', first.request.execution, 'bridge.db');
  const original = readFileSync(journal);
  unlinkSync(journal);
  h.interactions.receive(register);
  assert.equal(h.admission.store.deliveryCheckpoint(register, first.request.project, first.request.execution), undefined);
  writeFileSync(journal, original, { mode: 0o600 });
  h.interactions.receive(h.actor(register.text));
  unlinkSync(journal);
  const confirm = '/delivery-confirm ' + first.request.execution + ' ' + reference + '\nInspect the candidate';
  const attempt = h.actor(confirm);
  h.interactions.receive(attempt);
  assert.equal(h.admission.store.requests().length, 1);
  assert.equal(h.admission.store.deliveryCheckpoint(attempt, first.request.project, first.request.execution)?.resumed, null);
  writeFileSync(journal, original, { mode: 0o600 });
  assert.equal(h.interactions.receive(h.actor(confirm)).status, 'task-reply');
  assert.equal(h.admission.store.requests().length, 2);
});

test('delivery confirmation preserves the checkpoint when the original conversation no longer points at its thread', async t => {
  const h = setup(t);
  h.config.approvalUsers = ['ou_owner'];
  h.config.approvalChat = 'chat';
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const reference = 'web:preview@version-42';
  const wait = h.actor('/delivery-wait ' + first.request.execution + ' ' + reference);
  h.interactions.receive(wait);
  const db = new DatabaseSync(join(h.config.stateDirectory, 'handoff.db'));
  db.prepare('UPDATE conversations SET thread=? WHERE id=?').run('replacement-thread', first.request.conversation);
  db.close();
  const input = h.actor('/delivery-confirm ' + first.request.execution + ' ' + reference + '\nInspect the preview');
  h.interactions.receive(input);
  assert.equal(h.admission.store.requests().length, 1);
  assert.equal(h.admission.store.deliveryCheckpoint(input, first.request.project, first.request.execution)?.resumed, null);
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === input.id && row.text.includes('交付未续接')));
});

test('plain owner replies merge into the referenced queued request once and reach the eventual native turn', async t => {
  const h = setup(t);
  const original = h.actor('Inspect the release');
  const admitted = h.interactions.receive(original);
  assert.ok('request' in admitted);
  const unrelated = h.interactions.receive(h.actor('Independently check the staging site'));
  assert.ok('request' in unrelated);
  const first = h.actor('Also look at CI', { parentId: original.id });
  const second = h.actor('只看后端', { parentId: original.id });
  assert.equal(h.interactions.receive(first).status, 'task-reply');
  assert.equal(h.interactions.receive(second).status, 'task-reply');
  await h.restart();
  assert.equal(h.interactions.receive(first).status, 'ignored');
  assert.equal(h.admission.store.requests().length, 2);
  assert.equal(h.admission.store.request(unrelated.request.id)!.input, 'Independently check the staging site');
  await drain(h);
  for (const reply of [first, second]) {
    assert.equal(h.sent.filter(row => row.options?.replyTo === reply.id && row.text.includes('已补到原任务')).length, 1);
  }
  const reserved = h.admission.store.reserve(admitted.request.id, 10);
  assert.equal(reserved.kind, 'start');
  if (reserved.kind !== 'start') throw Error('Expected reservation');
  const running = h.native.run(reserved.permit);
  await until(() => h.codex.calls.some(call => call.method === 'turn/start'));
  const start = h.codex.calls.find(call => call.method === 'turn/start')!;
  assert.deepEqual(start.params.input, [{ type: 'text', text: 'Inspect the release\n\n用户补充要求：\nAlso look at CI\n\n用户补充要求：\n只看后端', text_elements: [] }]);
  assert.equal(h.admission.store.assignmentRuns(admitted.request.id).length, 1);
  h.codex.complete(String(start.params.threadId), 'turn-2');
  await running;
});

test('a reply after Worker reservation waits for the original native turn rather than rewriting input or starting another task', async t => {
  const h = setup(t);
  const message = h.actor('Begin the original task');
  const admitted = h.interactions.receive(message);
  assert.ok('request' in admitted);
  const worker = new PilotAdmission(h.config.stateDirectory, h.admission.scope);
  let grant;
  try { grant = worker.store.reserve(admitted.request.id, 41); }
  finally { worker.close(); }
  assert.equal(grant.kind, 'start');
  if (grant.kind !== 'start') throw Error('Expected reservation');
  const reply = h.actor('Include CI', { parentId: message.id });
  assert.equal(h.interactions.receive(reply).status, 'task-reply');
  await drain(h);
  assert.equal(h.admission.store.control(reply)?.status, 'received');
  assert.equal(h.admission.store.request(admitted.request.id)?.input, message.text);
  assert.equal(h.admission.store.requests().length, 1);
  const running = h.native.run(grant.permit);
  await until(() => h.codex.calls.some(call => call.method === 'turn/start'));
  await drain(h);
  const start = h.codex.calls.find(call => call.method === 'turn/start')!;
  const steers = h.codex.calls.filter(call => call.method === 'turn/steer');
  assert.equal(steers.length, 1);
  assert.equal(steers[0]!.params.threadId, start.params.threadId);
  assert.equal(steers[0]!.params.expectedTurnId, 'turn-2');
  h.codex.complete(String(start.params.threadId), 'turn-2');
  await running;
});

test('a plain reply to the active task uses the exact native turn and survives lost acknowledgement without another task', async t => {
  const h = setup(t);
  const task = await h.launch();
  const another = h.interactions.receive(h.actor('Do separate work without a reply'));
  assert.ok('request' in another);
  const original = h.native.relay.bind(h.native);
  h.native.relay = async (...args) => { await original(...args); throw Error('Response lost after dispatch'); };
  const reply = h.actor('Also check the CI conclusion', { parentId: task.message.id });
  assert.equal(h.interactions.receive(reply).status, 'task-reply');
  await drain(h);
  h.codex.complete(task.thread, task.turn);
  await task.running;
  await h.restart();
  await drain(h);
  const steers = h.codex.calls.filter(call => call.method === 'turn/steer');
  assert.equal(steers.length, 1);
  assert.equal(steers[0]!.params.threadId, task.thread);
  assert.equal(steers[0]!.params.expectedTurnId, task.turn);
  assert.deepEqual(steers[0]!.params.input, [{ type: 'text', text: 'Also check the CI conclusion', text_elements: [] }]);
  assert.equal(h.admission.store.control(reply)!.status, 'accepted');
  assert.equal(h.admission.store.requests().length, 2);
  assert.equal(h.sent.filter(row => row.options?.replyTo === reply.id && row.text.includes('已把补充要求传给当前任务')).length, 1);
  assert.ok(!h.sent.some(row => row.options?.replyTo === reply.id && row.text.includes('后续追问')));
});

test('a reply to an ended task queues a linked follow-up in the same thread and preserves the original native journal', async t => {
  const h = setup(t);
  const task = await h.launch();
  h.codex.complete(task.thread, task.turn);
  await task.running;
  await drain(h);
  const final = h.sent.find(row => row.options?.replyTo === task.message.id && row.text.includes('Done'))!;
  assert.ok(final);
  const journal = join(h.config.stateDirectory, 'executions', task.request.execution, 'bridge.db');
  const original = readFileSync(journal);
  const reply = h.actor('Explain why', { parentId: task.message.id });
  assert.equal(h.interactions.receive(reply).status, 'task-reply');
  assert.equal(h.interactions.receive(reply).status, 'ignored');
  const [initial, followup] = h.admission.store.requests();
  assert.equal(initial!.input, task.request.input);
  assert.equal(followup!.conversation, initial!.conversation);
  assert.match(followup!.input, /本次用户追问：\nExplain why/);
  const record = h.admission.store.taskReply(JSON.stringify([reply.tenant, reply.id]))!;
  assert.equal(record.request, initial!.id);
  assert.equal(record.followup, followup!.id);
  await h.restart();
  await drain(h);
  assert.equal(h.sent.filter(row => row.options?.replyTo === reply.id && row.text.includes('已排为原会话的后续追问')).length, 1);
  assert.deepEqual(readFileSync(journal), original);
  const reservation = h.admission.store.reserve(followup!.id, 11);
  assert.equal(reservation.kind, 'start');
  if (reservation.kind !== 'start') throw Error('Expected follow-up reservation');
  const running = h.native.run(reservation.permit);
  await until(() => h.codex.calls.filter(call => call.method === 'turn/start').length === 2);
  assert.equal(h.codex.calls.find(call => call.method === 'thread/resume')?.params.threadId, task.thread);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').at(-1)!.params.threadId, task.thread);
  await h.native.stop();
  await running;
});

test('a reply that misses its active turn becomes a follow-up only after definite rejection and settlement', async t => {
  const h = setup(t);
  const task = await h.launch();
  const nativeRequest = h.codex.request.bind(h.codex);
  h.codex.request = async <T>(method: string, params: unknown): Promise<T> => {
    const result = await nativeRequest<T>(method, params);
    if (method === 'turn/steer') {
      h.codex.complete(task.thread, task.turn);
      throw new SteerTargetEnded();
    }
    return result;
  };
  const reply = h.actor('Also tell me what is left', { parentId: task.message.id });
  assert.equal(h.interactions.receive(reply).status, 'task-reply');
  await drain(h);
  await task.running;
  await drain(h);
  assert.equal(h.admission.store.control(reply)?.status, 'rejected');
  assert.equal(h.admission.store.requests().length, 2);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 1);
  await h.restart();
  await drain(h);
  assert.equal(h.sent.filter(row => row.options?.replyTo === reply.id && row.text.includes('后续追问')).length, 1);
  assert.equal(h.admission.store.requests().length, 2);
});

test('a queued follow-up does not use a different native conversation if the thread changed before assignment', async t => {
  const h = setup(t);
  const task = await h.launch();
  h.codex.complete(task.thread, task.turn);
  await task.running;
  const reply = h.actor('Why?', { parentId: task.message.id });
  assert.equal(h.interactions.receive(reply).status, 'task-reply');
  const followup = h.admission.store.requests().at(-1)!;
  const next = h.interactions.receive(h.actor('Independent new task'));
  assert.ok('request' in next);
  const importRun = h.admission.store.reserve(next.request.id, 2);
  assert.equal(importRun.kind, 'start');
  if (importRun.kind !== 'start') throw Error('Expected an intervening reservation');
  h.admission.store.nativeSnapshot(importRun.permit, { thread: 'replacement-thread', turn: 'new-turn', generation: 'new-generation' });
  h.admission.terminal(importRun.permit, { status: 'completed', processSettled: true, reference: 'fixture/checkpoint' });
  assert.equal(h.admission.store.reserve(followup.id, 3).kind, 'blocked');
  assert.equal(h.admission.store.execution(followup.execution), undefined);
  await h.restart();
  await drain(h);
  assert.equal(h.admission.store.execution(followup.execution), undefined);
  assert.equal(h.sent.filter(row => row.options?.replyTo === reply.id && row.text.includes('会话在等待期间发生变化')).length, 1);
});

test('a quoted reply with possibly applied effects remains lookup-only after original completion', async t => {
  const h = setup(t);
  const task = await h.launch();
  const request = h.codex.request.bind(h.codex);
  h.codex.request = async <T>(method: string, params: unknown): Promise<T> => {
    const result = await request<T>(method, params);
    if (method === 'turn/steer') throw Error('Codex did not confirm whether the input was applied');
    return result;
  };
  const reply = h.actor('One more detail', { parentId: task.message.id });
  assert.equal(h.interactions.receive(reply).status, 'task-reply');
  await drain(h);
  h.codex.complete(task.thread, task.turn);
  await task.running;
  await h.restart();
  await drain(h);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 1);
  assert.equal(h.admission.store.requests().length, 1);
  assert.equal(h.admission.store.control(reply)?.status, 'unknown');
  assert.ok(h.sent.some(row => row.options?.replyTo === reply.id && row.text.includes('未确认成功')));
});

test('a private quote respects owner, chat, explicit commands, withdrawal and unmatched references', async t => {
  const h = setup(t);
  h.config.approvalUsers = ['ou_owner'];
  h.config.approvalChat = 'chat';
  const original = h.actor('Do the planned task');
  const admitted = h.interactions.receive(original);
  assert.ok('request' in admitted);
  for (const actor of [{ user: 'ou_intruder' }, { tenant: 'other' }, { chat: 'other-chat' }]) {
    assert.equal(h.interactions.receive(h.actor('Different actor', { parentId: original.id, ...actor })).status, 'ignored');
  }
  assert.equal(h.interactions.receive(h.actor('/queue', { parentId: original.id })).status, 'queue');
  assert.equal(h.interactions.receive(h.actor('/withdraw', { parentId: original.id })).status, 'withdrawn');
  const reply = h.actor('Please add CI', { parentId: original.id });
  assert.equal(h.interactions.receive(reply).status, 'task-reply');
  assert.equal(h.admission.store.requests().length, 1);
  assert.equal(h.admission.store.request(admitted.request.id)!.input, original.text);
  assert.equal(h.interactions.receive(h.actor('Ordinary message with an unrelated quote', { parentId: 'unknown-original' })).status, 'accepted');
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === reply.id && row.text.includes('无法接收补充')));
});

test('private card callbacks preserve delivered identity and original native target through lost IPC acknowledgment and restart', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const task = await h.launch();
  h.codex.ask('card-native', 'item/commandExecution/requestApproval', { threadId: task.thread, turnId: task.turn, command: 'echo bounded-card' });
  await drain(h);
  const delivered = h.sent.find(row => row.options?.approval)!; assert.ok(delivered);
  const p = delivered.options!.approval!;
  const click: ApprovalClick = { event: randomUUID(), tenant: 'tenant', user: 'ou_owner', chat: 'chat', message: 'delivered-' + delivered.id, id: p.id, decision: 'approve' };
  for (const change of [{ user: 'ou_admin' }, { tenant: 'other' }, { chat: 'admin' }, { message: 'another-card' }]) assert.equal(h.interactions.cardAction({ ...click, ...change }), 'rejected');
  let relayCount = 0; const relay = h.native.relay.bind(h.native);
  h.native.relay = async (...args) => { relayCount++; await relay(...args); throw Error('ack lost'); };
  assert.equal(h.interactions.cardAction(click), 'accepted');
  const command = { ...h.actor('/approve ' + p.prompt), id: 'card/' + click.event };
  assert.deepEqual(h.admission.store.control(command)!.target, p.target);
  assert.equal(h.interactions.cardAction(click), 'duplicate');
  await drain(h); await h.restart(); await drain(h);
  assert.equal(relayCount, 1); assert.deepEqual(h.codex.replies, [{ id: 'card-native', result: { decision: 'accept' } }]);
  assert.equal(h.admission.store.control(command)!.status, 'sent');
  assert.deepEqual(h.cardUpdates.map(({ message, view }) => ({ message, view })), [{ message: click.message, view: 'approved' }]);
  assert.ok(h.sent.some(row => row.text.includes('已批准这一步') && row.options?.replyTo === click.message));
  assert.equal(h.interactions.cardAction({ ...click, event: randomUUID(), decision: 'reject' }), 'rejected');
  h.codex.complete(task.thread, task.turn); await task.running; await drain(h);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('native card projection redacts transport secrets in sends and updates without changing the sealed journal', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const task = await h.launch();
  h.codex.ask('private-card', 'item/commandExecution/requestApproval', { threadId: task.thread, turnId: task.turn,
    command: 'echo fixture-private-secret', reason: 'Inspect fixture-private-secret' });
  const source = await h.native.projection(task.request.execution);
  const p = source.messages.find(row => row.approval)!.approval!; assert.ok(p.action.includes('fixture-private-secret'));
  await drain(h);
  const sent = h.sent.find(row => row.options?.approval)!; assert.ok(sent);
  assert.ok(!JSON.stringify(sent).includes('fixture-private-secret')); assert.equal(sent.options!.approval!.id, p.id);
  const click: ApprovalClick = { event: randomUUID(), tenant: 'tenant', user: 'ou_owner', chat: 'chat', message: 'delivered-' + sent.id, id: p.id, decision: 'reject' };
  assert.equal(h.interactions.cardAction(click), 'accepted'); await drain(h);
  assert.equal(h.cardUpdates.length, 1); assert.ok(!JSON.stringify(h.cardUpdates).includes('fixture-private-secret'));
  h.codex.complete(task.thread, task.turn); await task.running;
  const path = join(h.config.stateDirectory, 'executions', task.request.execution, 'bridge.db'); const before = readFileSync(path);
  await drain(h); assert.deepEqual(readFileSync(path), before); assert.equal(h.codex.replies.length, 1);
  assert.ok(h.sent.some(row => row.text.includes('Done'))); assert.equal(h.interactions.transport.state.drainStatus().outbox, 0);
});

test('lost control acknowledgement is lookup-only and gateway restart retains original execution and actor', async t => {
  const h = setup(t); const task = await h.launch();
  h.interactions.receive(h.actor('/status')); await h.interactions.flush();
  assert.ok(h.sent.some(row => row.text.includes('当前项目：pilot')));
  const original = h.native.relay.bind(h.native);
  h.native.relay = async (...args) => { await original(...args); throw new Error('Acknowledgement lost'); };
  const message = h.actor('/steer 保留中文 👩🏽‍💻\n  indented', { parentId: task.message.id });
  assert.equal(h.interactions.receive(message).status, 'control');
  await h.interactions.flush();
  assert.ok(['unknown', 'accepted'].includes(h.admission.store.control(message)!.status));
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 1);
  assert.deepEqual(h.codex.calls.find(call => call.method === 'turn/steer')!.params.input, [{ type: 'text', text: '保留中文 👩🏽‍💻\n  indented', text_elements: [] }]);
  await h.restart(); await h.interactions.flush();
  assert.equal(h.admission.store.control(message)!.status, 'accepted');
  assert.equal(h.interactions.receive({ ...message, text: '/stop' }).status, 'duplicate');
  assert.equal(h.interactions.receive(h.actor('/stop', { user: 'ou_intruder' })).status, 'ignored');
  assert.equal(h.interactions.receive(h.actor('/stop', { parentId: 'another-users-message' })).status, 'rejected');
  await h.interactions.flush();
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 1);
  assert.ok(!h.codex.calls.some(call => call.method === 'turn/interrupt'));
  h.codex.complete(task.thread, task.turn); await task.running; await drain(h);
  assert.ok(h.sent.some(row => row.text.includes('Done') && row.options?.replyTo === task.message.id));
  assert.equal(h.reactions.has(task.message.id), false);
});

test('native approvals and expired prompts are never replayed after acknowledgement loss', async t => {
  const h = setup(t); const task = await h.launch();
  h.codex.ask('approval', 'item/commandExecution/requestApproval', { threadId: task.thread, turnId: task.turn, command: 'echo fixture' });
  await drain(h);
  const prompt = h.sent.find(row => row.chat === 'admin' && row.text.includes('/approve'))!;
  const token = prompt.text.match(/请求 ([a-f0-9]{8})/)![1];
  assert.equal(h.interactions.receive(h.actor('/approve ' + token, { chat: 'admin', user: 'ou_intruder' })).status, 'ignored');
  const original = h.native.relay.bind(h.native);
  h.native.relay = async (...args) => { await original(...args); throw new Error('Lost approval acknowledgement'); };
  const message = h.actor(' \t/approve ' + token, { chat: 'admin', user: 'ou_admin' });
  h.interactions.receive(message); await h.interactions.flush();
  assert.equal(h.codex.replies.length, 1);
  await h.restart(); await drain(h);
  assert.equal(h.admission.store.control(message)!.status, 'sent');
  assert.equal(h.codex.replies.length, 1);
  h.codex.complete(task.thread, task.turn); await task.running; await drain(h);
  const late = h.actor('/approve ' + token, { chat: 'admin', user: 'ou_admin' });
  assert.equal(h.interactions.receive(late).status, 'rejected');
  assert.equal(h.codex.replies.length, 1);
});

test('uncertain dispatch with no native record never retries its approval', async t => {
  const h = setup(t); const task = await h.launch();
  const message = h.actor('/approve absent', { chat: 'admin', user: 'ou_admin' });
  h.interactions.receive(message);
  let attempts = 0;
  h.native.relay = async () => { attempts++; throw new Error('No confirmed native receipt'); };
  await h.interactions.flush(); await h.restart(); await drain(h);
  assert.equal(attempts, 1);
  assert.equal(h.admission.store.control(message)!.status, 'unknown');
  assert.equal(h.codex.replies.length, 0);
  h.codex.complete(task.thread, task.turn); await task.running;
});

test('leading whitespace controls retain original receipts through native decisions and stop', async t => {
  const h = setup(t); const task = await h.launch();
  const status = h.actor(' \t/status');
  h.interactions.receive(status); await h.interactions.flush();
  assert.equal(h.admission.store.control(status)!.status, 'accepted');
  h.codex.ask('decline-whitespace', 'item/commandExecution/requestApproval', { threadId: task.thread, turnId: task.turn, command: 'echo fixture' });
  await drain(h);
  const prompt = h.sent.find(row => row.chat === 'admin' && row.text.includes('/reject'))!;
  const token = prompt.text.match(/请求 ([a-f0-9]{8})/)![1];
  const decision = h.actor(' /reject ' + token, { chat: 'admin', user: 'ou_admin' });
  h.interactions.receive(decision); await drain(h);
  assert.equal(h.admission.store.control(decision)!.status, 'sent');
  assert.deepEqual(h.codex.replies, [{ id: 'decline-whitespace', result: { decision: 'decline' } }]);
  const saved = readJournal(join(h.admission.stateDirectory, 'executions', task.request.execution, 'bridge.db'), db =>
    db.prepare('SELECT message,status FROM relayed_controls WHERE origin=?').get(JSON.stringify([decision.tenant, decision.id])) as { message: string; status: string });
  assert.deepEqual(JSON.parse(saved.message), decision);
  assert.equal(saved.status, 'sent');
  assert.equal(h.interactions.receive({ ...decision, text: '/approve ' + token }).status, 'duplicate');
  await drain(h); assert.equal(h.codex.replies.length, 1);
  const stop = h.actor('\n \t/stop');
  h.interactions.receive(stop); await task.running; await drain(h);
  assert.equal(h.admission.store.control(stop)!.status, 'stopping');
  assert.equal(h.admission.store.execution(task.request.execution)!.status, 'interrupted');
});

test('sealed final delivery survives gateway outage, retries with the same UUID and independently cleans reactions', async t => {
  const h = setup(t); const task = await h.launch();
  await h.interactions.close();
  h.codex.complete(task.thread, task.turn, 'completed', 'Verified fixture-private-secret final result');
  const report = await task.running;
  await h.restart();
  const attempts: string[] = [];
  h.setSend(async (_chat, text, id) => { if (text.includes('final result')) { attempts.push(id); throw new Error('Transport acknowledgement lost'); } return 'message'; });
  await h.interactions.flush();
  assert.equal(h.reactions.has(task.message.id), false);
  assert.equal(attempts.length, 1);
  await h.restart();
  h.setSend(async (chat, text, id, options) => { attempts.push(id); h.sent.push({ chat, text, id, options }); return 'reply-' + id; });
  // Advance only delivery retry eligibility; native history stays untouched.
  const pending = h.interactions.transport.state.pending(Number.MAX_SAFE_INTEGER);
  assert.equal(pending.length, 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 });
  await drain(h);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(h.sent.filter(row => row.text.includes('final result')).length, 1);
  assert.ok(!h.sent.some(row => row.text.includes('fixture-private-secret')));
  assert.equal(h.interactions.transport.state.referencedTask('reply-' + attempts[1], JSON.stringify(['tenant', 'ou_owner', 'chat'])), task.request.execution);
  assert.equal(h.native.evidence(task.request.execution).databaseHash, report.databaseHash);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('a prompt that expires while another chat is sending is suppressed at the native boundary', async t => {
  const h = setup(t); const task = await h.launch();
  h.codex.ask('approval', 'item/commandExecution/requestApproval', { threadId: task.thread, turnId: task.turn, command: 'echo fixture' });
  h.interactions.transport.state.send('chat', 'Fixture blocking reply');
  await h.interactions.transport.sync();
  // Queue an unrelated local reply first, then make its network request slow.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  h.setSend(async (chat, text, id, options) => {
    if (first) { first = false; await gate; }
    h.sent.push({ chat, text, id, options }); return 'reply';
  });
  const flushing = h.interactions.transport.flush();
  await until(() => !first);
  h.codex.complete(task.thread, task.turn); await task.running;
  release(); await flushing; await drain(h);
  assert.ok(!h.sent.some(row => row.chat === 'admin' && row.text.includes('/approve')));
});

test('polling a newly reserved assignment does not revoke its launch window', async t => {
  const h = setup(t);
  const admitted = h.interactions.receive(h.actor('New assignment')); assert.ok('request' in admitted);
  const grant = h.admission.store.reserve(admitted.request.id, 1); assert.equal(grant.kind, 'start');
  if (grant.kind !== 'start') throw new Error('Missing grant');
  await h.interactions.flush();
  assert.equal(h.admission.store.execution(grant.permit.execution)!.status, 'active');
  const running = h.native.run(grant.permit);
  await until(() => h.codex.calls.some(call => call.method === 'turn/start'));
  const call = h.codex.calls.find(call => call.method === 'turn/start')!;
  h.codex.complete(String(call.params.threadId), 'turn-2');
  await running;
});

test('an in-flight native control stays unconfirmed until its RPC acknowledges', async t => {
  const h = setup(t); const task = await h.launch();
  const request = h.codex.request.bind(h.codex);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  h.codex.request = async <T>(method: string, params: unknown): Promise<T> => {
    const result = request<T>(method, params);
    if (method === 'turn/steer') await gate;
    return result;
  };
  const message = h.actor('/steer Continue only after this constraint');
  h.interactions.receive(message); await h.interactions.flush();
  assert.equal(h.admission.store.control(message)!.status, 'unknown');
  assert.ok(!h.sent.some(row => row.text.includes('已把补充要求传给当前任务')));
  await h.interactions.flush();
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 1);
  release();
  await new Promise(resolve => setImmediate(resolve)); await drain(h);
  assert.equal(h.admission.store.control(message)!.status, 'accepted');
  h.codex.complete(task.thread, task.turn); await task.running; await drain(h);
  assert.ok(h.sent.some(row => row.text.includes('已把补充要求传给当前任务')));
});

test('a stop racing completed work preserves the observed completed outcome', async t => {
  const h = setup(t); const task = await h.launch();
  const request = h.codex.request.bind(h.codex);
  h.codex.request = async <T>(method: string, params: unknown): Promise<T> => {
    if (method === 'turn/interrupt') {
      h.codex.complete(task.thread, task.turn, 'completed', 'Finished before stop');
      return {} as T;
    }
    return request<T>(method, params);
  };
  const message = h.actor('/stop'); h.interactions.receive(message);
  await h.interactions.flush(); await task.running; await drain(h);
  assert.equal(h.native.evidence(task.request.execution).outcome.status, 'completed');
  assert.ok(h.sent.some(row => row.text === 'Finished before stop'));
  assert.ok(!h.sent.some(row => row.text.includes('已停止当前')));
});

test('reaction removal failure survives a restart without repeating the final answer', async t => {
  const h = setup(t); const task = await h.launch();
  h.setRemove(async () => { throw new Error('Reaction removal unavailable'); });
  h.codex.complete(task.thread, task.turn, 'completed', 'One final answer'); await task.running;
  await drain(h);
  assert.ok(h.reactions.has(task.message.id));
  assert.equal(h.sent.filter(row => row.text === 'One final answer').length, 1);
  await h.restart();
  h.setRemove(async message => { h.reactions.delete(message); });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 });
  await drain(h);
  assert.equal(h.reactions.size, 0);
  assert.equal(h.sent.filter(row => row.text === 'One final answer').length, 1);
});

test('a stale native generation cannot dispatch a control and dispatch records survive final sealing', async t => {
  const h = setup(t); const task = await h.launch();
  const message = h.actor('/steer Stale generation');
  const rejected = await h.native.relay(task.request.execution, message, { generation: 'stale', thread: task.thread, turn: task.turn });
  assert.equal(rejected, 'rejected');
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 0);
  h.codex.complete(task.thread, task.turn); await task.running;
  assert.equal(await h.native.controlResult(task.request.execution, message), 'rejected');
});

test('an unrouted source request removes its receipt reaction and reports that it never started', async t => {
  const h = setup(t);
  const message = h.actor('A request that cannot be routed');
  const result = h.interactions.receive(message); assert.ok('request' in result);
  await h.interactions.flush(); assert.ok(h.reactions.has(message.id));
  h.admission.store.routed(result.request.id, false);
  await drain(h); await h.restart(); await drain(h);
  assert.equal(h.reactions.has(message.id), false);
  assert.equal(h.sent.filter(row => row.text.includes('没有进入预期的调度规则')).length, 1);
  assert.equal(h.codex.calls.length, 0);
});

test('steady synchronization skips retained settled rows but recovers an unprojected admission', async t => {
  const h = setup(t);
  const history = new Set<string>();
  for (let index = 0; index < 10; index++) {
    const message = h.actor('Historical task');
    const result = h.interactions.receive(message); assert.ok('request' in result);
    history.add(result.request.id);
    h.admission.store.routed(result.request.id, false);
  }
  await drain(h);
  assert.equal(h.sent.filter(row => row.text.includes('没有进入预期的调度规则')).length, history.size);
  const lookup = t.mock.method(h.admission.store, 'request');
  const incoming = h.actor('Admitted before a gateway interruption');
  const saved = h.admission.store.accept(incoming, incoming.text, h.admission.project);
  assert.ok('request' in saved);
  await h.restart();
  await drain(h);
  assert.ok(h.reactions.has(incoming.id));
  assert.equal(lookup.mock.calls.filter(call => history.has(call.arguments[0])).length, 0);
  assert.equal(h.sent.filter(row => row.text.includes('没有进入预期的调度规则')).length, history.size);
});

test('a settled pre-start cancellation still produces truthful human feedback', async t => {
  const h = setup(t);
  const result = h.interactions.receive(h.actor('Not started')); assert.ok('request' in result);
  const grant = h.admission.store.reserve(result.request.id, 1); assert.equal(grant.kind, 'start');
  if (grant.kind !== 'start') throw new Error('Missing grant');
  await h.native.stop();
  assert.equal((await h.native.run(grant.permit)).outcome.status, 'interrupted');
  await drain(h);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.equal(h.sent.filter(row => row.text.includes('没有启动模型任务')).length, 1);
});

test('a stalled source publisher does not block controls for the active native execution', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = setup(t, () => gate);
  try {
    const task = await h.launch();
    const message = h.actor('/steer This control bypasses source publication');
    h.interactions.receive(message); await h.interactions.flush();
    assert.equal(h.admission.store.control(message)!.status, 'accepted');
    assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 1);
    h.codex.complete(task.thread, task.turn); await task.running;
  } finally { release(); }
});

test('a slow human send cannot delay a newly admitted live control', async t => {
  const h = setup(t); const task = await h.launch();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let sending = false;
  h.interactions.transport.state.send('chat', 'Slow human transport');
  h.setSend(async () => { sending = true; await gate; return 'reply'; });
  const flushing = h.interactions.flush();
  try {
    await until(() => sending);
    const message = h.actor('/steer Apply this before the human delivery finishes');
    h.interactions.receive(message);
    await until(() => h.admission.store.control(message)!.status === 'accepted');
    assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 1);
  } finally { release(); await flushing; }
  h.codex.complete(task.thread, task.turn); await task.running;
});

test('assigned group execution and quoted steering preserve scoped context and separate image inputs across gateway restart', async t => {
  const calls: { session: Parameters<ContextPort['context']>[0]; source: Parameters<ContextPort['context']>[1]; limit: number }[] = [];
  const h = setup(t, async () => {}, { context: async (session, source, limit) => {
    calls.push({ session, source, limit });
    return { status: 'available', messages: [{ sender: 'Member', type: 'image', text: source.parentId!, quoted: true }],
      note: 'Scoped references', images: [{ messageIndex: 0, label: 'Reference image', url: 'data:image/png;base64,aGVsbG8=' }] };
  } });
  h.config.enableGroups = true; h.config.groupContextMessages = 12; h.config.groupContextImages = 2;
  const message = h.actor('Inspect this reference', { chatType: 'group', createTime: 12345, parentId: 'initial-quote' });
  const admitted = h.interactions.receive(message); assert.ok('request' in admitted);
  await h.interactions.flush();
  await until(() => Boolean(h.admission.store.reference(admitted.request.execution, message)));
  await h.restart();
  const grant = h.admission.store.reserve(admitted.request.id, 1); assert.equal(grant.kind, 'start');
  if (grant.kind !== 'start') throw new Error('Missing grant');
  const running = h.native.run(grant.permit);
  await until(() => h.codex.calls.some(call => call.method === 'turn/start'));
  const input = h.codex.calls.find(call => call.method === 'turn/start')!.params.input as { type: string; text?: string; url?: string }[];
  assert.ok(input[0]!.text!.includes('initial-quote'));
  assert.ok(!input[0]!.text!.includes('base64'));
  assert.equal(input.find(item => item.type === 'image')!.url, 'data:image/png;base64,aGVsbG8=');
  assert.equal(calls.length, 1); assert.equal(calls[0]!.limit, 12);
  assert.equal(calls[0]!.session.chat, message.chat); assert.equal(calls[0]!.session.user, message.user);
  assert.equal(calls[0]!.source.id, message.id); assert.equal(calls[0]!.source.createTime, 12345);
  const supplement = h.actor(' \t/steer Use this quoted detail', { chatType: 'group', createTime: 12346, parentId: 'steering-quote' });
  assert.equal(h.interactions.receive(supplement).status, 'control'); await h.interactions.flush();
  const steer = h.codex.calls.find(call => call.method === 'turn/steer')!.params.input as typeof input;
  assert.ok(steer[0]!.text!.includes('steering-quote')); assert.ok(steer.some(item => item.type === 'image'));
  assert.equal(calls[1]!.limit, 0); assert.equal(calls[1]!.source.id, supplement.id);
  const retire = t.mock.method(h.admission.store, 'retireReferences', () => { throw new Error('interrupted after projection'); });
  h.codex.complete('thread-1', 'turn-2'); const report = await running;
  await h.interactions.transport.sync();
  assert.equal(h.interactions.transport.state.projectedFinal(admitted.request.execution), true);
  assert.ok(h.admission.store.reference(admitted.request.execution, message)!.context);
  retire.mock.restore();
  await h.restart(); await drain(h);
  assert.equal(h.admission.store.reference(admitted.request.execution, message)!.context, null);
  assert.equal(h.admission.store.reference(admitted.request.execution, supplement)!.context, null);
  assert.equal((await h.native.run(grant.permit)).checkpoint, report.checkpoint);
});

test('restart completes a legacy scheduled group request reference under its retained event', async t => {
  const referenced: string[] = [];
  const h = setup(t, undefined, { context: async (_session, message) => {
    referenced.push(message.id);
    return { status: 'available', messages: [], note: 'Recovered reference' };
  } });
  h.config.enableGroups = true;
  const message = h.actor('Legacy scheduled group task', { chatType: 'group', parentId: 'original-quote' });
  const saved = h.admission.store.accept(message, message.text, h.admission.project);
  assert.ok('request' in saved);
  h.admission.store.rememberEvent(saved.request.id, 42);
  h.admission.store.routed(saved.request.id, true);
  assert.equal(h.admission.store.reference(saved.request.execution, message), undefined);
  await h.restart();
  await drain(h);
  assert.deepEqual(referenced, [message.id]);
  assert.equal(h.admission.store.reference(saved.request.execution, message)?.context?.note, 'Recovered reference');
  assert.equal(h.admission.store.submission(saved.request.id)?.event, 42);
  assert.equal(h.admission.store.submission(saved.request.id)?.status, 'scheduled');
  assert.equal(h.admission.store.execution(saved.request.execution), undefined);
});

test('a slow quoted group reference cannot block stop or steer a completed native turn', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let fetching = false;
  const h = setup(t, async () => {}, { context: async () => { fetching = true; await gate; return { status: 'available', messages: [], note: 'Quote' }; } });
  h.config.enableGroups = true; const task = await h.launch();
  const supplement = h.actor('/steer Read this quote', { chatType: 'group', parentId: 'slow-quote' });
  h.interactions.receive(supplement); await until(() => fetching);
  h.interactions.receive(h.actor('/stop'));
  await until(() => h.codex.calls.some(call => call.method === 'turn/interrupt'));
  release(); await task.running; await drain(h);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 0);
  assert.equal(h.admission.store.control(supplement)!.status, 'rejected');
});

test('sealed uncertain group execution retains its reference snapshot and project guard', async t => {
  const h = setup(t, async () => {}, { context: async () => ({ status: 'available', messages: [{ sender: 'Member', type: 'text', text: 'Retained quote', quoted: true }], note: 'Exact quote' }) });
  h.config.enableGroups = true;
  const message = h.actor('Inspect this quote', { chatType: 'group', parentId: 'retained-quote' });
  const admitted = h.interactions.receive(message); assert.ok('request' in admitted);
  await h.interactions.flush(); await until(() => Boolean(h.admission.store.reference(admitted.request.execution, message)));
  const grant = h.admission.store.reserve(admitted.request.id, 1); assert.equal(grant.kind, 'start');
  if (grant.kind !== 'start') throw new Error('Missing grant');
  const running = h.native.run(grant.permit);
  await until(() => h.codex.calls.some(call => call.method === 'turn/start'));
  h.codex.exit(); assert.equal((await running).outcome.status, 'unknown'); await drain(h);
  assert.equal(h.admission.store.unsettled().length, 1);
  assert.equal(h.admission.store.reference(admitted.request.execution, message)!.context!.messages[0]!.text, 'Retained quote');
});

test('workspace gateway identifies its idle mode and explains task-based target selection', async t => {
  const h = setup(t); h.config.projectRouting = 'workspace';
  h.interactions.receive(h.actor('/status')); await drain(h);
  assert.ok(h.sent.some(row => row.text.includes('当前：通用工作区')));
  const selection = h.actor('/project another-repository');
  h.interactions.receive(selection); h.interactions.receive(selection); await drain(h);
  assert.equal(h.sent.filter(row => row.options?.replyTo === selection.id).length, 1);
  assert.ok(h.sent.some(row => row.text.includes('直接说明任务')));
  assert.equal(h.admission.store.requests().length, 0);
  assert.equal(h.codex.calls.length, 0);
});

async function unknownForRecovery(t: TestContext) {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const task = await h.launch(); h.codex.exit();
  const report = await task.running; assert.equal(report.outcome.status, 'unknown'); await drain(h);
  return { h, task, report };
}

test('owner-private inspected recovery retains unknown, pause and blocked work without native replay', async t => {
  const { h, task, report } = await unknownForRecovery(t);
  const calls = h.codex.calls.length;
  h.interactions.receive(h.actor(' /status')); await drain(h);
  assert.ok(h.sent.some(row => row.text.includes('/recover 查看检查条件')));
  const inspect = h.actor(' \t/recover'); assert.equal(h.interactions.receive(inspect).status, 'recovery'); await drain(h);
  const prompt = h.sent.find(row => row.options?.replyTo === inspect.id)!;
  assert.ok(prompt.text.includes(task.request.execution)); assert.ok(prompt.text.includes('后代进程'));
  assert.ok(!prompt.text.includes(task.request.input));
  const blocked = h.interactions.receive(h.actor('Do not replay this blocked request')); assert.ok('request' in blocked); assert.equal(blocked.status, 'blocked');
  h.admission.store.maintenance.quiesce();
  const confirm = h.actor('/recover ' + task.request.execution + ' fixture processes stopped; inspected file and external effects');
  assert.equal(h.interactions.receive(confirm).status, 'recovery'); await drain(h);
  assert.equal(h.admission.store.unsettled().length, 0); assert.equal(h.admission.store.execution(task.request.execution)!.status, 'unknown');
  assert.equal(h.admission.store.maintenance.paused, true);
  const receipt = h.admission.store.recoveries()[0]!;
  assert.equal(receipt.actor, JSON.stringify(['tenant', 'ou_owner', 'chat']));
  assert.equal(receipt.origin, JSON.stringify(['tenant', confirm.id])); assert.ok(receipt.evidence.includes(report.checkpoint));
  assert.equal(h.admission.store.reserve(blocked.request.id, 2).kind, 'blocked');
  assert.equal(h.codex.calls.length, calls); assert.equal(h.codex.replies.length, 0);
  assert.ok(h.sent.some(row => row.options?.replyTo === confirm.id && row.text.includes('原任务仍为结果未确认')));
  h.admission.store.maintenance.resume();
  const fresh = h.interactions.receive(h.actor('Fresh authorized remaining work')); assert.ok('request' in fresh);
  assert.equal(h.admission.store.reserve(fresh.request.id, 3).kind, 'start');
  assert.equal(h.admission.store.conversationThread(fresh.request.conversation), task.thread);
  assert.equal(h.interactions.receive(confirm).status, 'duplicate');
  assert.equal(h.interactions.receive({ ...confirm, text: '/recover ' + fresh.request.execution + ' changed input' }).status, 'duplicate');
  h.interactions.receive(h.actor(confirm.text)); await drain(h);
  assert.equal(h.admission.store.unsettled()[0]!.id, fresh.request.execution);
  assert.equal(h.admission.store.recoveries().length, 1);
});

test('recovery excludes other users, tenants, chats, groups and non-administrator owners', async t => {
  const { h, task } = await unknownForRecovery(t); const count = h.sent.length;
  const text = '/recover ' + task.request.execution + ' fixture inspection';
  for (const fields of [{ user: 'ou_admin' }, { tenant: 'other' }, { chat: 'other' }, { chatType: 'group' as const }]) {
    assert.equal(h.interactions.receive(h.actor(text, fields)).status, 'ignored');
  }
  h.config.approvalUsers = ['ou_admin']; assert.equal(h.interactions.receive(h.actor(text)).status, 'ignored');
  h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'other'; assert.equal(h.interactions.receive(h.actor(text)).status, 'ignored');
  h.config.approvalChat = 'chat'; h.config.allowedUsers = []; assert.equal(h.interactions.receive(h.actor(text)).status, 'ignored');
  h.config.allowedUsers = ['ou_owner'];
  assert.equal(h.interactions.receive(h.actor(text, { unsupported: true })).status, 'rejected');
  assert.equal(h.interactions.receive(h.actor('/recover ' + 'x'.repeat(30_000))).status, 'rejected');
  await drain(h); assert.equal(h.sent.length, count); assert.equal(h.admission.store.recoveries().length, 0);
  assert.equal(h.admission.store.unsettled().length, 1);
});

test('missing or mutated sealed evidence and empty inspection references leave the guard held', async t => {
  const { h, task } = await unknownForRecovery(t);
  const folder = join(h.admission.stateDirectory, 'executions', task.request.execution);
  for (const name of ['native-result.json', 'bridge.db']) {
    const path = join(folder, name), original = readFileSync(path);
    if (name === 'native-result.json') unlinkSync(path); else writeFileSync(path, Buffer.concat([original, Buffer.from('changed')]));
    h.interactions.receive(h.actor('/recover ' + task.request.execution + ' fixture inspection')); await drain(h);
    assert.equal(h.admission.store.unsettled().length, 1); assert.equal(h.admission.store.recoveries().length, 0);
    writeFileSync(path, original);
  }
  for (const suffix of ['', '   ', 'x'.repeat(1801)]) {
    h.interactions.receive(h.actor('/recover ' + task.request.execution + ' ' + suffix)); await drain(h);
    assert.equal(h.admission.store.recoveries().length, 0);
  }
  assert.ok(h.sent.some(row => row.text.includes('恢复条件尚未满足')));
});

test('an authenticated reachable native owner prevents remote recovery', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const task = await h.launch(); h.admission.store.ownerUnconfirmed(task.request.execution);
  h.interactions.receive(h.actor('/recover ' + task.request.execution + ' fixture inspection')); await drain(h);
  assert.equal(h.admission.store.unsettled().length, 1); assert.equal(h.admission.store.recoveries().length, 0);
  h.codex.complete(task.thread, task.turn); await task.running; await drain(h);
});

test('unstarted admitted backlog prevents remote guard release', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const task = await h.launch(); const queued = h.interactions.receive(h.actor('Already admitted next work')); assert.ok('request' in queued);
  h.codex.exit(); await task.running; await drain(h);
  h.interactions.receive(h.actor('/recover')); await drain(h);
  assert.ok(h.sent.some(row => row.text.includes('核对队列')));
  h.interactions.receive(h.actor('/recover ' + task.request.execution + ' fixture inspection')); await drain(h);
  assert.equal(h.admission.store.recoveries().length, 0); assert.equal(h.admission.store.unsettled().length, 1);
  assert.equal(h.admission.store.execution(queued.request.execution), undefined);
});

test('gateway restart repairs committed recovery notice once without repeating its decision', async t => {
  const { h, task } = await unknownForRecovery(t);
  const confirm = h.actor('/recover ' + task.request.execution + ' inspected fixture effects');
  h.interactions.receive(confirm); await until(() => h.admission.store.recoveries().length === 1);
  const original = h.interactions.transport.state.projectRecoveryNotice.bind(h.interactions.transport.state);
  let lost = true;
  h.interactions.transport.state.projectRecoveryNotice = (...args) => { if (lost) { lost = false; throw new Error('Gateway lost before notice projection'); } original(...args); };
  await assert.rejects(h.interactions.flush());
  assert.equal(h.admission.store.unsettled().length, 0);
  await h.restart(); await drain(h);
  const notices = h.sent.filter(row => row.options?.replyTo === confirm.id && row.text.includes('解除该任务'));
  assert.equal(notices.length, 1); assert.equal(h.admission.store.recoveries().length, 1);
  await h.restart(); await drain(h); assert.equal(h.sent.filter(row => row.options?.replyTo === confirm.id).length, 1);
  assert.equal(h.interactions.receive(confirm).status, 'duplicate');
});

test('uncommitted maintenance messages are not replayed on restart and task identities cannot become decisions', async t => {
  const { h, task } = await unknownForRecovery(t);
  const pending = h.actor('/recover ' + task.request.execution + ' inspected fixture effects');
  h.interactions.transport.state.remember(pending); // Crash after receipt, before any decision.
  await h.restart(); await drain(h);
  assert.equal(h.interactions.receive(pending).status, 'duplicate');
  assert.equal(h.admission.store.recoveries().length, 0); assert.equal(h.admission.store.unsettled().length, 1);
  h.interactions.receive({ ...task.message, text: pending.text }); await drain(h);
  assert.equal(h.admission.store.recoveries().length, 0); assert.equal(h.admission.store.unsettled().length, 1);
});

test('a concurrent inspected local recovery cannot let a remote decision release a newer guard', async t => {
  const { h, task } = await unknownForRecovery(t);
  const checkpoint = await h.native.recoveryCheckpoint(task.request.execution);
  let release!: () => void, checking = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.native.recoveryCheckpoint = async () => { checking = true; await gate; return checkpoint; };
  h.interactions.receive(h.actor('/recover ' + task.request.execution + ' inspected fixture effects'));
  await until(() => checking);
  h.admission.store.reconcileLocal('fixture-maintenance', task.request.execution, 'independent inspected recovery');
  const fresh = h.interactions.receive(h.actor('Fresh next work')); assert.ok('request' in fresh);
  assert.equal(h.admission.store.reserve(fresh.request.id, 2).kind, 'start');
  release(); await drain(h);
  assert.equal(h.admission.store.unsettled()[0]!.id, fresh.request.execution);
  assert.equal(h.admission.store.recoveries().length, 1);
  assert.equal(h.admission.store.recoveries()[0]!.actor, 'local-runtime-operator');
});

test('sealed recovery retains a native conversation when no earlier snapshot reached admission', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const snapshot = h.admission.store.nativeSnapshot.bind(h.admission.store);
  h.admission.store.nativeSnapshot = () => {}; // Simulate the owner checkpoint landing before any admission reference update.
  const task = await h.launch(); h.codex.exit(); await task.running; await drain(h);
  h.admission.store.nativeSnapshot = snapshot;
  assert.equal(h.admission.store.conversationThread(task.request.conversation), null);
  h.interactions.receive(h.actor('/recover ' + task.request.execution + ' inspected fixture processes and effects')); await drain(h);
  assert.equal(h.admission.store.unsettled().length, 0);
  assert.equal(h.admission.store.conversationThread(task.request.conversation), task.thread);
});

test('closing materializes a committed recovery notice before the restarted gateway polls', async t => {
  const { h, task } = await unknownForRecovery(t);
  const confirm = h.actor('/recover ' + task.request.execution + ' inspected fixture processes and effects');
  h.interactions.receive(confirm); await until(() => h.admission.store.recoveries().length === 1);
  assert.equal(h.interactions.transport.state.pending().some(row => row.replyTo === confirm.id), false);
  await h.restart();
  assert.ok(h.interactions.transport.state.pending().some(row => row.replyTo === confirm.id && row.body.includes('解除该任务')));
  await drain(h);
  assert.equal(h.sent.filter(row => row.options?.replyTo === confirm.id).length, 1);
});

test('incident preview reports native and scheduler facts without changing admission or a sealed journal', async t => {
  const { createServer } = await import('node:http'); const { SourceOutbox, AutoloopSource } = await import('../src/handoff/source.js');
  const { FeishuRecovery } = await import('../src/handoff/recovery.js');
  const { h, task } = await unknownForRecovery(t); h.admission.store.rememberEvent(task.request.id, 3); h.admission.store.routed(task.request.id, true);
  const methods: string[] = [];
  const server = createServer((request, response) => { methods.push(request.method + ' ' + request.url); response.end(JSON.stringify({ event: 3, routed: ['pilot'], paused: [], runs: [{ run: 1, rule: 'pilot', state: 'done' }] })); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as import('node:net').AddressInfo).port;
  const source = new SourceOutbox(h.admission, new AutoloopSource('http://127.0.0.1:' + port, 'fixture-key'));
  const recovery = new FeishuRecovery(h.admission, h.config, h.native, source, h.interactions.transport.state);
  const admissionPath = join(h.admission.stateDirectory, 'handoff.db'), journalPath = join(h.admission.stateDirectory, 'executions', task.request.execution, 'bridge.db');
  const beforeAdmission = readFileSync(admissionPath), beforeJournal = readFileSync(journalPath), nativeCalls = h.codex.calls.length;
  const snapshot = h.admission.store.nativeSnapshot; h.admission.store.nativeSnapshot = () => { throw new Error('Diagnostic attempted a reference write'); };
  const query = h.actor('/recover'); assert.equal(recovery.receive(query).status, 'recovery'); await recovery.idle(); h.admission.store.nativeSnapshot = snapshot;
  const report = h.interactions.transport.state.pending().find(row => row.replyTo === query.id)!.body;
  assert.match(report, /核查快照/); assert.match(report, /任务结果：未确认/); assert.match(report, /封存日志：已核实完整/);
  assert.match(report, /Hub 调度轮次：已核实，已结束/); assert.match(report, /任务进程登记：无法核实/); assert.match(report, /业务副作用：无法自动核实/);
  assert.doesNotMatch(report, /Inspect this assigned task|fixture-private-secret/); assert.ok(!report.includes(h.admission.directory));
  assert.deepEqual(methods, ['GET /v1/events/3']); assert.deepEqual(readFileSync(admissionPath), beforeAdmission); assert.deepEqual(readFileSync(journalPath), beforeJournal);
  assert.equal(h.codex.calls.length, nativeCalls); assert.equal(h.admission.store.unsettled().length, 1); assert.equal(h.admission.store.recoveries().length, 0);
});

test('unauthorized diagnostic views cannot trigger native or source probes', async t => {
  const { h } = await unknownForRecovery(t); let probes = 0;
  h.native.diagnostics = async () => { probes++; throw new Error('Must not probe'); };
  for (const override of [{ user: 'ou_admin' }, { tenant: 'other' }, { chat: 'other' }, { chatType: 'group' }]) assert.equal(h.interactions.receive(h.actor('/recover', override)).status, 'ignored');
  await drain(h); assert.equal(probes, 0);
});

test('live native diagnostic IPC does not mutate its journal or preserve admission references', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = setup(t); const task = await h.launch(); h.admission.store.ownerUnconfirmed(task.request.execution);
  const path = join(h.admission.stateDirectory, 'executions', task.request.execution, 'bridge.db');
  const before = readFileSync(path); const admission = readFileSync(join(h.admission.stateDirectory, 'handoff.db')); const count = h.codex.calls.length;
  const report = await h.native.diagnostics(task.request.execution);
  assert.equal(report.connection, 'reachable'); assert.equal(report.sealed, false); assert.equal(report.recoveryEligible, false);
  assert.deepEqual(readFileSync(path), before); assert.deepEqual(readFileSync(join(h.admission.stateDirectory, 'handoff.db')), admission); assert.equal(h.codex.calls.length, count);
  h.codex.complete(task.thread, task.turn); t.mock.timers.tick(10); await task.running;
});

test('invalid or cross-bound process metadata stays unverified without hiding valid sealed evidence', async t => {
  const { h, task } = await unknownForRecovery(t); const path = join(h.admission.stateDirectory, 'executions', task.request.execution, 'native-processes.json');
  for (const body of ['invalid json', JSON.stringify({ version: 1, binding: 'other-request', owner: null, native: null, descendants: [] })]) {
    writeFileSync(path, body); const report = await h.native.diagnostics(task.request.execution);
    assert.equal(report.sealed, true); assert.equal(report.sealedOutcome, 'unknown'); assert.equal(report.processes, null);
    assert.equal(h.admission.store.unsettled().length, 1); assert.equal(h.admission.store.recoveries().length, 0);
  }
});

test('diagnostic blocked count includes active routing blocks and omits completed queue dispositions', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const task = await h.launch();
  const routedBlock = h.interactions.receive(h.actor('Source routing rejected')); assert.ok('request' in routedBlock);
  h.admission.store.routed(routedBlock.request.id, false);
  const combined = h.interactions.receive(h.actor('Queued before uncertain outcome')); assert.ok('request' in combined);
  const cancelled = h.interactions.receive(h.actor('Hub cancelled before grant')); assert.ok('request' in cancelled);
  h.admission.store.rememberEvent(cancelled.request.id, 22);
  h.admission.store.routed(cancelled.request.id, true);
  h.admission.store.settleUnstartedSource(cancelled.request.id, 22, 5, 'cancelled');
  h.codex.exit(); await task.running;
  assert.equal(h.admission.store.reserve(combined.request.id, 2).kind, 'blocked'); h.admission.store.routed(combined.request.id, false);
  const guardBlock = h.interactions.receive(h.actor('Blocked after uncertain outcome')); assert.equal(guardBlock.status, 'blocked');
  const query = h.actor('/recover'); h.interactions.receive(query); await drain(h);
  const report = h.sent.find(row => row.options?.replyTo === query.id)!.text;
  assert.match(report, /已接收未执行：0；已阻断：3/);
  assert.ok('request' in guardBlock);
  assert.equal(h.interactions.receive(h.actor('/withdraw ' + guardBlock.request.execution)).status, 'withdrawn');
  const after = h.actor('/recover'); h.interactions.receive(after); await drain(h);
  assert.match(h.sent.find(row => row.options?.replyTo === after.id)!.text, /已接收未执行：0；已阻断：2/);
  assert.equal(h.admission.store.unsettled()[0]!.id, task.request.execution);
});

test('owner-private queue view is bounded, content-free and does not mutate admission or invoke native work', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const requests = Array.from({ length: 12 }, (_, i) => h.interactions.receive(h.actor('Private command and path fixture-private-secret ' + i, { createTime: String(1000 + i) })));
  h.admission.store.accept(h.actor('Foreign secret', { user: 'ou_other' }), 'Foreign secret', h.admission.project);
  const first = requests[0]!; assert.ok('request' in first);
  const view = h.actor(' \t/queue');
  const before = readFileSync(join(h.admission.stateDirectory, 'handoff.db'));
  for (const changes of [{ user: 'ou_other' }, { tenant: 'other' }, { chat: 'other' }, { chatType: 'group' as const }]) assert.equal(h.interactions.receive({ ...view, ...changes, id: randomUUID() }).status, 'ignored');
  assert.equal(h.interactions.receive(view).status, 'queue');
  const reply = h.interactions.transport.state.pending().find(row => row.replyTo === view.id)!;
  assert.match(reply.body, /12 个（显示前 10 个）/); assert.equal((reply.body.match(/\/withdraw [0-9a-f-]{36}/g) ?? []).length, 10);
  assert.match(reply.body, /^### 任务队列/); assert.match(reply.body, /```\n\/withdraw /);
  assert.ok(reply.body.includes(first.request.execution)); assert.doesNotMatch(reply.body, /Private command|Foreign secret|fixture-private-secret/);
  assert.deepEqual(readFileSync(join(h.admission.stateDirectory, 'handoff.db')), before); assert.equal(h.codex.calls.length, 0);
  assert.equal(h.interactions.receive({ ...view, text: '/withdraw ' + first.request.execution }).status, 'duplicate');
  h.config.approvalUsers = ['ou_admin']; assert.equal(h.interactions.receive(h.actor('/queue')).status, 'ignored');
  assert.equal(h.admission.store.withdrawals().length, 0);
});

test('quoted exact withdrawal retires queued feedback while preserving the actual active native turn and maintenance pause', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat'; const active = await h.launch();
  const queued = h.interactions.receive(h.actor('Queued request')); assert.ok('request' in queued); await h.interactions.flush();
  h.admission.store.maintenance.quiesce(); const decision = h.actor(' /withdraw', { parentId: queued.request.message.id });
  assert.equal(h.interactions.receive(decision).status, 'withdrawn'); await drain(h);
  assert.equal(h.admission.store.withdrawals().length, 1); assert.equal(h.admission.store.withdrawals()[0]!.actor, JSON.stringify(['tenant', 'ou_owner', 'chat']));
  assert.equal(h.admission.store.execution(queued.request.execution), undefined); assert.equal(h.admission.store.drainStatus().queued, 0);
  assert.equal(h.admission.store.unsettled()[0]!.id, active.request.execution); assert.equal(h.admission.store.maintenance.paused, true);
  assert.equal(h.reactions.has(queued.request.message.id), false);
  assert.equal(h.codex.calls.filter(row => row.method === 'turn/start').length, 1); assert.equal(h.codex.calls.some(row => row.method === 'turn/interrupt'), false);
  const notice = h.sent.filter(row => row.options?.replyTo === decision.id && row.text.includes('已撤回尚未开始')); assert.equal(notice.length, 1);
  assert.equal(h.interactions.receive({ ...decision, text: 'Must not become a new request' }).status, 'ignored');
  await h.restart(); await drain(h); assert.equal(h.sent.filter(row => row.id === notice[0]!.id).length, 1);
  assert.equal(h.admission.store.reserve(queued.request.id, 9).kind, 'withdrawn');
  h.codex.complete(active.thread, active.turn); await active.running; await drain(h);
});

test('withdrawal requires an exact owned unstarted request and cannot use a conflicting quote or stale authority', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat'; const active = await h.launch();
  const one = h.interactions.receive(h.actor('one')), two = h.interactions.receive(h.actor('two')); assert.ok('request' in one && 'request' in two);
  for (const message of [h.actor('/withdraw'), h.actor('/withdraw not-an-id'), h.actor('/withdraw ' + active.request.execution),
    h.actor('/withdraw ' + one.request.execution, { parentId: two.request.message.id }), h.actor('/withdraw', { parentId: 'foreign-message' }),
    h.actor('/withdraw ' + randomUUID()), h.actor('/withdraw ' + one.request.execution + ' and another')]) {
    assert.equal(h.interactions.receive(message).status, 'rejected');
  }
  assert.equal(h.admission.store.withdrawals().length, 0);
  h.codex.complete(active.thread, active.turn); await active.running;
  assert.equal(h.interactions.receive(h.actor('/withdraw ' + active.request.execution)).status, 'rejected');
  assert.equal(h.interactions.receive(h.actor('/withdraw ' + one.request.execution.toUpperCase())).status, 'withdrawn');
  assert.equal(h.interactions.receive(h.actor('/withdraw ' + one.request.execution)).status, 'withdrawn');
  assert.equal(h.admission.store.withdrawals().length, 1); assert.equal(h.admission.store.request(two.request.id)!.blocked, null);
});

test('committed withdrawal notices repair after projection interruption and retry delivery under one identity', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat';
  const task = h.interactions.receive(h.actor('queued')); assert.ok('request' in task);
  const project = h.interactions.transport.state.projectWithdrawalNotice.bind(h.interactions.transport.state);
  h.interactions.transport.state.projectWithdrawalNotice = () => { throw new Error('Interrupted projection'); };
  const decision = h.actor('/withdraw ' + task.request.execution);
  assert.equal(h.interactions.receive(decision).status, 'withdrawn');
  assert.equal(h.admission.store.withdrawals().length, 1); assert.equal(h.interactions.transport.state.withdrawalNoticeProjected(JSON.stringify([decision.tenant, decision.id])), false);
  h.interactions.transport.state.projectWithdrawalNotice = project;
  const attempted: string[] = [];
  h.setSend(async (_chat, text, id) => { if (text.includes('已撤回尚未开始')) { attempted.push(id); throw new Error('Lost acknowledgement'); } return 'ack'; });
  await drain(h); assert.equal(attempted.length, 1); await h.restart();
  h.setSend(async (chat, text, id, options) => { h.sent.push({ chat, text, id, options }); return 'ack-' + id; });
  const { DatabaseSync } = await import('node:sqlite'); const db = new DatabaseSync(join(h.admission.stateDirectory, 'transport/bridge.db'));
  db.prepare('UPDATE outbox SET next=0').run(); db.close(); await drain(h);
  assert.equal(h.sent.filter(row => row.id === attempted[0]).length, 1); assert.equal(h.admission.store.withdrawals().length, 1);
  assert.equal(h.codex.calls.length, 0); assert.equal(h.admission.store.unsettled().length, 0); assert.equal(h.reactions.size, 0);
});

test('pilot English help is local, deduplicated and available while paused; retired controls cannot schedule or decide', async t => {
  const h = setup(t); h.config.approvalUsers = ['ou_owner']; h.config.approvalChat = 'chat'; h.admission.store.maintenance.quiesce();
  const help = h.actor(' \t/help');
  assert.equal(h.interactions.receive({ ...help, user: 'other' }).status, 'ignored');
  assert.equal(h.interactions.receive(help).status, 'help'); assert.equal(h.interactions.receive(help).status, 'duplicate');
  await drain(h); const body = h.sent.find(row => row.options?.replyTo === help.id)!.text;
  for (const token of ['/steer', '/approve', '/reject', '/answer', '/recover', '/queue', '/withdraw', '/status details']) assert.ok(body.includes(token));
  assert.ok(!body.includes('/notify') && !body.includes('/clear')); assert.equal(h.admission.store.requests().length, 0); assert.equal(h.codex.calls.length, 0);
  h.admission.store.maintenance.resume();
  for (const text of ['/恢复', '/队列', '/撤回 ' + randomUUID(), '/批准 missing', '/回答 missing answer', '/补充 text']) {
    const message = h.actor(text); assert.equal(h.interactions.receive(message).status, 'rejected');
    await drain(h); assert.ok(h.sent.some(row => row.options?.replyTo === message.id && row.text.includes('/help')));
  }
  assert.equal(h.admission.store.requests().length, 0); assert.equal(h.admission.store.controls().length, 0);
  assert.equal(h.admission.store.recoveries().length, 0); assert.equal(h.admission.store.withdrawals().length, 0); assert.equal(h.codex.calls.length, 0);
});

async function completeRequest(h: ReturnType<typeof setup>, id: string, run: number) {
  const issued = h.admission.store.reserve(id, run);
  assert.equal(issued.kind, 'start');
  if (issued.kind !== 'start') throw Error('Expected assignment');
  const count = h.codex.calls.filter(call => call.method === 'turn/start').length;
  const running = h.native.run(issued.permit);
  const turns = () => h.codex.calls.filter(call => call.method === 'turn/start');
  await until(() => turns().length > count);
  const params = turns().at(-1)!.params;
  const thread = String(params.threadId);
  const sequence = h.codex.calls.filter(call => ['thread/start', 'turn/start'].includes(call.method)).length;
  h.codex.complete(thread, 'turn-' + sequence);
  await running;
  return params;
}

test('switching matters starts separate native threads and quoting the older task resumes its original thread', async t => {
  const h = setup(t);

  const newRefund = h.actor('/matter-new 退款调查');
  h.interactions.receive(newRefund);
  await drain(h);
  const card = h.sent.find(item => item.options?.replyTo === newRefund.id)!;
  const matter = card.options!.matterCard!;
  assert.equal(matter.title, '退款调查');
  const initial = h.actor('只查询当前退款积压');
  const a = h.interactions.receive(initial);
  assert.ok('request' in a);
  const threadA = (await completeRequest(h, a.request.id, 101)).threadId;
  await drain(h);
  const answerA = h.sent.find(row => row.options?.replyTo === initial.id && row.text === 'Done')!;
  assert.ok(answerA);
  assert.equal(h.sent.filter(row => row.options?.replyTo === initial.id && row.text.includes('**事项** · 退款调查')).length, 1);

  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  const b = h.interactions.receive(h.actor('检查待发布版本'));
  assert.ok('request' in b);
  assert.notEqual(a.request.conversation, b.request.conversation);
  assert.equal(a.request.project, b.request.project);
  const threadB = (await completeRequest(h, b.request.id, 102)).threadId;
  assert.notEqual(threadA, threadB);

  await h.restart();
  const quote = h.actor('再看微信渠道', { parentId: initial.id });
  assert.equal(h.interactions.receive(quote).status, 'task-reply');
  const followup = h.admission.store.requestForMessage(quote)!;
  assert.equal(followup.conversation, a.request.conversation);
  assert.equal((await completeRequest(h, followup.id, 103)).threadId, threadA);
  const answerQuote = h.actor('刚才那个方案呢？', { parentId: 'delivered-' + answerA.id });
  for (const actor of [{ ...answerQuote, user: 'ou_admin' }, { ...answerQuote, chat: 'other' }, { ...answerQuote, tenant: 'other' }]) {
    assert.equal(h.interactions.receive(actor).status, 'ignored');
    assert.equal(h.interactions.transport.state.confirmedAnswer(actor), undefined);
  }
  assert.equal(h.interactions.receive(answerQuote).status, 'task-reply');
  const answerFollowup = h.admission.store.requestForMessage(answerQuote)!;
  assert.equal(answerFollowup.conversation, a.request.conversation);
  assert.equal((await completeRequest(h, answerFollowup.id, 104)).threadId, threadA);
  assert.equal(h.interactions.receive(answerQuote).status, 'ignored');
  await drain(h);
  assert.equal(h.sent.filter(row => row.options?.replyTo === answerQuote.id && row.text.includes('**续接事项** · 退款调查')).length, 1);
  const receipt = h.sent.find(row => row.options?.replyTo === initial.id && row.text.includes('**事项** · 退款调查'))!;
  assert.doesNotMatch(receipt.text, /\/task /, 'the task owner lacks the maintenance role in this fixture');
  assert.equal(h.interactions.transport.state.confirmedAnswer(h.actor('再看看', { parentId: 'delivered-' + receipt.id })), undefined);
  const plain = h.actor('继续刚才的处理');
  assert.equal(h.interactions.receive(plain).status, 'matter-choice');
  assert.deepEqual(h.admission.store.matters.held(plain, h.admission.project)?.choices, [b.request.conversation, a.request.conversation]);
  assert.equal(h.admission.store.requestForMessage(plain), undefined);
  assert.equal(h.admission.store.matters.focus({ owner: ownerKey(plain), project: h.admission.project }), b.request.conversation);
  const cardReply = h.interactions.receive(h.actor('只查询最近的发布记录', { parentId: 'delivered-' + card.id }));
  assert.ok('request' in cardReply);
  assert.equal(cardReply.request.conversation, a.request.conversation);
  const explicit = h.interactions.receive(h.actor('Solura 发版：检查发布清单'));
  assert.ok('request' in explicit);
  const next = h.interactions.receive(h.actor('接着'));
  assert.ok('request' in next);
  assert.equal(next.request.conversation, b.request.conversation);
  assert.equal(h.codex.calls.filter(call => call.method === 'thread/start').length, 2);
});

test('a long titled request gets one complete receipt with progress and a separate final reply', async t => {
  const h = setup(t);
  h.config.approvalUsers = ['ou_owner'];
  h.config.approvalChat = 'chat';
  const instruction = 'Example Admin 侧栏顺序：请在 example/example-admin 把记录查询菜单移到成员管理之后。请给出验收结果。';
  const original = h.actor('换个话题。' + instruction);
  const accepted = h.interactions.receive(original);
  assert.ok('request' in accepted);
  assert.equal(accepted.request.input, instruction);
  await drain(h);
  const receipts = () => h.sent.filter(row => row.options?.replyTo === original.id && row.text.startsWith('### 已接单'));
  assert.equal(receipts().length, 1);
  assert.match(receipts()[0]!.text, /\*\*新事项\*\* · Example Admin 侧栏顺序\n/);
  assert.match(receipts()[0]!.text, /执行结果会另发在同一条任务消息的回复里/);
  assert.ok(receipts()[0]!.text.includes('/task ' + accepted.request.execution));
  assert.equal(h.interactions.transport.state.confirmedAnswer(h.actor('查一下', { parentId: 'delivered-' + receipts()[0]!.id })), undefined);
  const query = h.actor('/task ' + accepted.request.execution);
  assert.equal(h.interactions.receive(query).status, 'task-view');
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === query.id && row.options.taskView?.execution === accepted.request.execution));
  assert.equal(h.admission.store.requests().length, 1);
  await completeRequest(h, accepted.request.id, 115);
  await h.restart(true);
  assert.equal(h.interactions.receive(original).status, 'duplicate');
  await drain(h);
  assert.equal(receipts().length, 1);
  assert.equal(h.sent.filter(row => row.options?.replyTo === original.id && row.text === 'Done').length, 1);
});

test('topic headings retain their wording and ignore colons in time and file references', async t => {
  const h = setup(t);
  const subjects = [
    { input: '检查 10:30 的退款批次。请整理异常', title: '10 30 的退款批次' },
    { input: '请比较 src/config.ts:120 和 src/config.ts:145', title: '请比较 src/config.ts 120 和 src/config.ts 145' },
    { input: '检查 10：30 的出库批次', title: '10 30 的出库批次' },
    { input: '请比较 src/layout.ts：20 和 src/layout.ts：45', title: '请比较 src/layout.ts 20 和 src/layout.ts 45' },
    { input: 'Release checks: verify the candidate commit', title: 'Release checks' },
    { input: '10:30 批次复核：请整理所有异常。', title: '10 30 批次复核' },
    { input: 'src/layout.ts：20 核对: verify the heading', title: 'src/layout.ts 20 核对' },
    { input: '检查：请核对今晚的出库记录。', title: '请核对今晚的出库记录' },
    { input: '研究: 请核对本地报告。', title: '请核对本地报告' },
    { input: 'Status https://example.com: verify alerts', title: 'Status 链接' },
    { input: '状态 https://example.com：核对通知', title: '状态 链接' },
  ];
  for (const { input, title } of subjects) {
    const original = h.actor('换个话题。' + input);
    const accepted = h.interactions.receive(original);
    assert.ok('request' in accepted);
    assert.equal(accepted.request.input, input);
    await drain(h);
    assert.ok(h.sent.some(row => row.options?.replyTo === original.id && row.text.includes('**新事项** · ' + title + '\n')), input);
  }
});

test('generic lead-ins keep separate matter subjects routable without a duplicate-title prompt', t => {
  const h = setup(t);
  for (const { firstSubject, secondSubject, followupText } of [
    { firstSubject: '退款批次', secondSubject: '出库记录', followupText: '检查出库记录' },
    { firstSubject: '检查报告', secondSubject: '研究报告', followupText: '研究报告：请更新' },
  ]) {
    const firstMessage = h.actor('换个话题。请检查：' + firstSubject);
    const first = h.interactions.receive(firstMessage);
    const second = h.interactions.receive(h.actor('换个话题。请检查：' + secondSubject));
    assert.ok('request' in first && 'request' in second);
    assert.notEqual(first.request.conversation, second.request.conversation);
    const scope = { owner: ownerKey(firstMessage), project: h.admission.project };
    assert.equal(h.admission.store.matters.named(scope, firstSubject)?.id, first.request.conversation);
    assert.equal(h.admission.store.matters.named(scope, secondSubject)?.id, second.request.conversation);
    const followup = h.interactions.receive(h.actor(followupText));
    assert.ok('request' in followup, followupText + ' should match one subject');
    assert.equal(followup.request.conversation, second.request.conversation, followupText);
  }
});

test('an explicit new topic admits its first request once and preserves the older quote and PR binding', async t => {
  const h = setup(t, undefined, undefined, ['other']);
  h.interactions.receive(h.actor('/matter-new 小程序底栏'));
  const oldMessage = h.actor('验收旧底栏');
  const old = h.interactions.receive(oldMessage);
  assert.ok('request' in old);
  const oldThread = (await completeRequest(h, old.request.id, 110)).threadId;
  const pr = 'https://github.com/example/weapp/pull/201';
  h.interactions.receive(h.actor('/matter-bind ' + pr));
  await drain(h);
  const oldAnswer = h.sent.find(row => row.options?.replyTo === oldMessage.id && row.text === 'Done')!;
  const parentId = 'delivered-' + oldAnswer.id;
  const fresh = h.actor('换个话题，帮我看看小程序登录页。当前 PR：' + pr, { parentId });
  const result = h.interactions.receive(fresh);
  assert.ok('request' in result && result.status === 'accepted');
  assert.notEqual(result.request.conversation, old.request.conversation);
  assert.equal(result.request.project, old.request.project);
  assert.equal(result.request.input, '帮我看看小程序登录页。当前 PR：' + pr);
  assert.equal(result.request.message.parentId, parentId);
  assert.equal(h.admission.store.taskReply(JSON.stringify([fresh.tenant, fresh.id])), undefined);
  const scope = { owner: ownerKey(fresh), project: h.admission.project };
  assert.equal(h.admission.store.matters.bound(scope, 'example/weapp/pull/201'), old.request.conversation);
  assert.equal(h.admission.store.matters.focus(scope), result.request.conversation);
  const newThread = (await completeRequest(h, result.request.id, 111)).threadId;
  assert.notEqual(newThread, oldThread);
  await h.restart(true);
  assert.equal(h.interactions.receive(fresh).status, 'duplicate');
  const plain = h.interactions.receive(h.actor('游客模式呢？'));
  assert.ok('request' in plain);
  assert.equal(plain.request.conversation, result.request.conversation);
  const oldQuote = h.actor('接着检查底栏', { parentId: oldMessage.id });
  assert.equal(h.interactions.receive(oldQuote).status, 'task-reply');
  assert.equal(h.admission.store.requestForMessage(oldQuote)?.conversation, old.request.conversation);
  const foreign = h.actor('新对话：other：查看发布');
  assert.deepEqual(h.interactions.receive(foreign), { status: 'rejected', reason: 'outside_pilot' });
  assert.equal(h.admission.store.requestForMessage(foreign), undefined);
  for (const body of ['换个话题', '开个新话题，/stop']) {
    const empty = h.actor(body);
    assert.equal(h.interactions.receive(empty).status, 'matter-choice');
    assert.equal(h.admission.store.requestForMessage(empty), undefined);
  }
  assert.equal(h.admission.store.matters.focus(scope), result.request.conversation);
  await drain(h);
  assert.equal(h.sent.filter(row => row.options?.replyTo === fresh.id && row.text.includes('**新事项** · 小程序登录页')).length, 1);
  const sameTitle = h.interactions.receive(h.actor(fresh.text));
  assert.ok('request' in sameTitle);
  assert.notEqual(sameTitle.request.conversation, result.request.conversation);
  const title = h.admission.store.matters.owned(scope, result.request.conversation)!.title;
  assert.equal(h.admission.store.matters.owned(scope, sameTitle.request.conversation)?.title, title + ' (2)');

  h.interactions.receive(h.actor('/matter-new 新任务'));
  const exact = h.interactions.receive(h.actor('新任务：检查发布'));
  assert.ok('request' in exact);
  assert.equal(exact.request.input, '检查发布');
  assert.equal(exact.request.conversation, h.admission.store.matters.named(scope, '新任务')?.id);
  const conflict = h.actor('新任务：再核对', { parentId });
  assert.equal(h.interactions.receive(conflict).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(conflict), undefined);
  assert.deepEqual(h.admission.store.matters.held(conflict, scope.project)?.choices, [old.request.conversation, exact.request.conversation]);

  const decomposed = h.interactions.receive(h.actor('换个话题，研究 Cafe\u0301 界面'));
  assert.ok('request' in decomposed);
  const composed = h.interactions.receive(h.actor('Café 界面：看按钮'));
  assert.ok('request' in composed);
  assert.equal(composed.request.conversation, decomposed.request.conversation);
  const nfcTitle = h.interactions.receive(h.actor('换个话题，研究 Café 界面'));
  assert.ok('request' in nfcTitle);
  assert.equal(h.admission.store.matters.owned(scope, nfcTitle.request.conversation)?.title, 'Café 界面 (2)');
});

test('a prior-message question inherits focus despite shared title words and preserves explicit routing', async t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new 验收发版 F5E2'));
  const previous = h.interactions.receive(h.actor('给发版任务设置验收口令'));
  assert.ok('request' in previous);
  const pr = 'https://github.com/example/release/pull/65';
  h.interactions.receive(h.actor('/matter-bind ' + pr));

  const fresh = h.interactions.receive(h.actor('换个话题，话题路由验收 A65\n请记住验收口令'));
  assert.ok('request' in fresh);
  const question = '上一条的验收口令是什么？只回复口令，不调用工具。';
  for (const input of [question, '　' + question]) {
    const continued = h.interactions.receive(h.actor(input));
    assert.ok('request' in continued);
    assert.equal(continued.request.conversation, fresh.request.conversation);
  }

  const scope = { owner: ownerKey(fresh.request.message), project: h.admission.project };
  const additive = h.actor('上一条里的登录页也看看');
  assert.equal(h.interactions.receive(additive).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(additive), undefined);
  assert.equal(h.admission.store.matters.held(additive, scope.project)?.choices[0], fresh.request.conversation);

  const comparison = h.actor('上一条里提到验收发版 F5E2和话题路由验收 A65，分别看下');
  assert.equal(h.interactions.receive(comparison).status, 'matter-choice');
  assert.deepEqual(h.admission.store.matters.held(comparison, scope.project)?.choices,
    [fresh.request.conversation, previous.request.conversation]);

  const explicit = h.interactions.receive(h.actor('上一条里请核对 ' + pr));
  assert.ok('request' in explicit);
  assert.equal(explicit.request.conversation, previous.request.conversation);
  assert.equal(h.admission.store.matters.focus(scope), fresh.request.conversation);

  const followup = h.actor(question);
  assert.equal(h.interactions.receive(followup).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(followup), undefined);
  assert.deepEqual(h.admission.store.matters.held(followup, scope.project)?.choices,
    [fresh.request.conversation, previous.request.conversation]);
});

test('a direct read of one known-address PR only opens and binds the first request', async t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new 退款调查'));
  const start = h.actor('帮我查一下 https://github.com/Org/solura-app/pull/42 的 CI 为什么没跑');
  const first = h.interactions.receive(start);
  assert.ok('request' in first && first.status === 'accepted');
  const scope = { owner: ownerKey(start), project: h.admission.project };
  assert.equal(h.admission.store.matters.bound(scope, 'org/solura-app/pull/42'), first.request.conversation);
  assert.equal(h.admission.store.matters.owned(scope, first.request.conversation)?.title, 'solura-app PR #42');
  assert.equal(h.interactions.receive(start).status, 'duplicate');
  const thread = (await completeRequest(h, first.request.id, 112)).threadId;
  h.interactions.receive(h.actor('/matter-new 小程序登录'));
  const current = h.admission.store.matters.focus(scope);
  const same = h.actor('检查 Org/solura-app 的 PR #42 的最近状态');
  const resumed = h.interactions.receive(same);
  assert.ok('request' in resumed);
  assert.equal(resumed.request.conversation, first.request.conversation);
  assert.equal(h.admission.store.matters.focus(scope), current);
  assert.equal((await completeRequest(h, resumed.request.id, 113)).threadId, thread);
  for (const text of ['这个问题的背景见 https://github.com/Org/solura-app/pull/41',
    '检查 https://github.com/Org/solura-app/pull/41，顺手合并',
    'Review https://github.com/Org/solura-app/pull/41 and close it',
    'Review https://github.com/Org/solura-app/pull/41$draft']) {
    const ordinary = h.interactions.receive(h.actor(text));
    assert.ok('request' in ordinary);
    assert.equal(ordinary.request.conversation, current);
  }
  assert.equal(h.admission.store.matters.bound(scope, 'org/solura-app/pull/41'), undefined);
  const multiple = h.actor('查一下 https://github.com/Org/solura-app/pull/41 和 https://github.com/Org/solura-app/pull/42 的 CI');
  assert.equal(h.interactions.receive(multiple).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(multiple), undefined);
  const mergeStatus = h.interactions.receive(h.actor('检查 https://github.com/Org/solura-app/pull/43 的合并状态'));
  assert.ok('request' in mergeStatus);
  assert.equal(h.admission.store.matters.bound(scope, 'org/solura-app/pull/43'), mergeStatus.request.conversation);
  assert.notEqual(mergeStatus.request.conversation, current);
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === start.id && row.text.includes('**新事项** · solura-app PR #42')));
  assert.ok(h.sent.some(row => row.options?.replyTo === same.id && row.text.includes('**续接事项** · solura-app PR #42')));
});

test('an additive subject offers the current topic or a fresh start with the same held input', async t => {
  const h = setup(t);
  const create = h.actor('/matter-new 小程序底栏');
  h.interactions.receive(create);
  const scope = { owner: ownerKey(create), project: h.admission.project };
  const previous = h.admission.store.matters.focus(scope)!;
  const message = h.actor('登录页也看看');
  assert.equal(h.interactions.receive(message).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(message), undefined);
  await h.restart(true);
  await drain(h);
  const delivery = h.sent.find(row => row.options?.replyTo === message.id)!;
  const card = delivery.options!.matterCard!;
  assert.deepEqual(card.choices.map(choice => choice.id), [previous, NEW_MATTER_CHOICE]);
  assert.deepEqual(card.choices.map(choice => choice.label), ['本条发给 · 小程序底栏', '用这条消息开新话题']);
  const click = { id: card.id, event: randomUUID(), chat: card.chat, tenant: card.tenant, user: card.user,
    message: 'delivered-' + delivery.id, choice: NEW_MATTER_CHOICE };
  assert.equal(h.interactions.matterAction({ ...click, user: 'ou_admin' }), 'rejected');
  assert.equal(h.interactions.matterAction({ ...click, event: randomUUID(), message: 'wrong-card' }), 'rejected');
  assert.equal(h.interactions.matterAction(click), 'accepted');
  const request = h.admission.store.requestForMessage(message)!;
  assert.equal(request.message.id, message.id);
  assert.equal(request.input, message.text);
  assert.notEqual(request.conversation, previous);
  assert.equal(h.admission.store.matters.focus(scope), request.conversation);
  await h.restart(true);
  assert.equal(h.interactions.matterAction({ ...click, event: randomUUID() }), 'rejected');
  assert.equal(h.interactions.receive(message).status, 'duplicate');
  assert.equal(h.admission.store.requests().length, 1);
  await drain(h);
  assert.equal(h.sent.filter(row => row.options?.replyTo === message.id && row.text.includes('**新事项** ·')).length, 1);
  const other = h.actor('搜索页也看看');
  assert.equal(h.interactions.receive(other).status, 'matter-choice');
  await drain(h);
  const otherDelivery = h.sent.find(row => row.options?.replyTo === other.id)!;
  const otherCard = otherDelivery.options!.matterCard!;
  h.interactions.receive(h.actor('/matter-new 新的当前事项'));
  const latest = h.admission.store.matters.focus(scope);
  assert.equal(h.interactions.matterAction({ ...click, id: otherCard.id, message: 'delivered-' + otherDelivery.id,
    event: randomUUID(), choice: request.conversation }), 'accepted');
  assert.equal(h.admission.store.requestForMessage(other)?.conversation, request.conversation);
  assert.equal(h.admission.store.matters.focus(scope), latest);
});

function setupMatterIntent(t: TestContext, classify: MatterIntentClassifier, firstTask = '商家退款复查') {
  const h = setup(t, undefined, undefined, [], {}, false, classify);
  const seed = h.actor('换个话题，' + firstTask);
  const routed = h.interactions.receive(seed);
  assert.ok('request' in routed && routed.request);
  const scope = { owner: ownerKey(seed), project: h.admission.project };
  return { h, seed, current: routed.request.conversation, scope };
}

test('semantic routing holds the message, continues a matching request and opens an independent matter once', async t => {
  const classified: MatterIntentInput[] = [];
  let decide!: (intent: MatterIntent) => void;
  const { h, current, scope } = setupMatterIntent(t, (input, signal) => {
    classified.push(input);
    return new Promise(resolve => {
      decide = resolve;
      signal.addEventListener('abort', () => resolve('ask'), { once: true });
    });
  });
  const related = h.actor('退款结果为什么晚了？');
  assert.equal(h.interactions.receive(related).status, 'matter-routing');
  assert.equal(h.interactions.receive(related).status, 'duplicate');
  const concurrent = h.actor('给首页做个对照分析');
  assert.equal(h.interactions.receive(concurrent).status, 'matter-choice');
  await drain(h);
  assert.equal(classified.length, 1);
  assert.equal(classified[0]?.current.title, '商家退款复查');
  assert.equal(h.admission.store.requestForMessage(related), undefined);
  assert.equal(h.admission.store.requestForMessage(concurrent), undefined);
  assert.ok(h.sent.some(row => row.options?.replyTo === concurrent.id && row.options.matterCard));
  assert.ok(!h.sent.some(row => row.options?.replyTo === related.id));
  decide('continue');
  await until(() => Boolean(h.admission.store.requestForMessage(related)));
  assert.equal(h.admission.store.requestForMessage(related)?.conversation, current);

  const unrelated = h.actor('帮我看看小程序首页加载为什么慢');
  assert.equal(h.interactions.receive(unrelated).status, 'matter-routing');
  await until(() => classified.length === 2);
  decide('new');
  await until(() => Boolean(h.admission.store.requestForMessage(unrelated)));
  const request = h.admission.store.requestForMessage(unrelated)!;
  assert.equal(request.input, unrelated.text);
  assert.notEqual(request.conversation, current);
  assert.equal(h.admission.store.matters.focus(scope), request.conversation);
  await h.restart(true);
  assert.equal(h.interactions.receive(unrelated).status, 'duplicate');
  await drain(h);
  assert.equal(classified.length, 2);
  assert.equal(h.admission.store.requests().length, 3);
  const receipts = h.sent.filter(row => row.options?.replyTo === unrelated.id && row.text.startsWith('### 已接单'));
  assert.equal(receipts.length, 1);
  assert.match(receipts[0]!.text, /\*\*新事项\*\*/u);
});

test('an inconclusive semantic decision is held until an authenticated Feishu selection', async t => {
  let calls = 0;
  const { h, current } = setupMatterIntent(t, async () => { calls++; return 'ask'; });
  const message = h.actor('顺便看看首页');
  assert.equal(h.interactions.receive(message).status, 'matter-routing');
  await drain(h);
  assert.equal(h.admission.store.requestForMessage(message), undefined);
  const sent = h.sent.find(row => row.options?.replyTo === message.id);
  const card = sent?.options?.matterCard;
  assert.ok(sent && card);
  assert.deepEqual(card.choices.map(choice => choice.id), [current, NEW_MATTER_CHOICE]);
  const click = { id: card.id, event: randomUUID(), chat: card.chat, tenant: card.tenant, user: card.user,
    message: 'delivered-' + sent.id, choice: NEW_MATTER_CHOICE };
  assert.equal(h.interactions.matterAction({ ...click, user: 'ou_admin' }), 'rejected');
  assert.equal(h.interactions.matterAction(click), 'accepted');
  const request = h.admission.store.requestForMessage(message)!;
  assert.notEqual(request.conversation, current);
  assert.equal(request.input, message.text);
  await h.restart(true);
  assert.equal(h.interactions.matterAction({ ...click, event: randomUUID() }), 'rejected');
  assert.equal(h.interactions.receive(message).status, 'duplicate');
  assert.equal(h.admission.store.requests().length, 2);
  assert.equal(calls, 1);
});

test('unresolved semantic routing recovers a held choice without inference or native admission replay', async t => {
  let signal: AbortSignal | undefined;
  let calls = 0;
  const { h } = setupMatterIntent(t, (_input, job) => {
    calls++;
    signal = job;
    return new Promise(resolve => job.addEventListener('abort', () => resolve('new'), { once: true }));
  });
  const message = h.actor('画一下小程序首页原型');
  assert.equal(h.interactions.receive(message).status, 'matter-routing');
  await until(() => calls === 1);
  const held = h.admission.store.matters.held(message, h.admission.project)!;
  h.interactions.stopMatterRouting();
  await drain(h);
  assert.ok(signal?.aborted);
  assert.equal(h.admission.store.requestForMessage(message), undefined);
  assert.ok(!h.sent.some(row => row.options?.replyTo === message.id));
  await h.restart(true);
  assert.ok(signal?.aborted);
  await drain(h);
  assert.equal(h.admission.store.requestForMessage(message), undefined);
  assert.equal(h.interactions.receive(message).status, 'matter-choice');
  await drain(h);
  const cards = h.sent.filter(row => row.options?.replyTo === message.id);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.options?.matterCard?.id, held.id);
  assert.equal(calls, 1);
});

test('the last other matter offers a choice and its excerpt preserves the work below a generic heading', async t => {
  const classified: MatterIntentInput[] = [];
  const h = setup(t, undefined, undefined, [], {}, false, async input => { classified.push(input); return 'ask'; });
  const prior = h.actor('换个话题，请按下面要求处理\n测一遍首页首屏的资源加载时间');
  const current = h.actor('换个话题，商家退款复查');
  assert.equal(h.interactions.receive(prior).status, 'accepted');
  assert.equal(h.interactions.receive(current).status, 'accepted');
  const pending = h.actor('首屏刚才那个怎么样了？');
  assert.equal(h.interactions.receive(pending).status, 'matter-routing');
  await drain(h);
  const card = h.sent.find(row => row.options?.replyTo === pending.id)?.options?.matterCard;
  assert.equal(classified[0]?.recent?.title, '请按下面要求处理');
  assert.equal(classified[0]?.recent?.lastRequest, '请按下面要求处理 测一遍首页首屏的资源加载时间');
  assert.deepEqual(card?.choices.map(choice => choice.id), [
    h.admission.store.requestForMessage(current)!.conversation, h.admission.store.requestForMessage(prior)!.conversation, NEW_MATTER_CHOICE,
  ]);
  assert.equal(h.admission.store.requestForMessage(pending), undefined);
});

test('a stale semantic verdict offers the newly selected matter on the original message', async t => {
  let decide: ((intent: MatterIntent) => void) | undefined;
  const h = setup(t, undefined, undefined, [], {}, false, (_input, signal) => new Promise(resolve => {
    decide = resolve;
    signal.addEventListener('abort', () => resolve('ask'), { once: true });
  }));
  const create = h.actor('/matter-new 发版复查');
  assert.equal(h.interactions.receive(create).status, 'matter-view');
  const scope = { owner: ownerKey(create), project: h.admission.project };
  const destination = h.admission.store.matters.focus(scope)!;
  assert.equal(h.interactions.receive(h.actor('换个话题，商家退款复查')).status, 'accepted');
  const pending = h.actor('请再检查一次上次的记录');
  assert.equal(h.interactions.receive(pending).status, 'matter-routing');
  await until(() => Boolean(decide));
  const held = h.admission.store.matters.held(pending, h.admission.project)!;
  assert.ok(!held.choices.includes(destination));

  const list = h.actor('/matters');
  h.interactions.receive(list);
  await drain(h);
  const selector = h.sent.find(row => row.options?.replyTo === list.id)!;
  const selectable = selector.options!.matterCard!;
  assert.ok(selectable.choices.some(choice => choice.id === destination));
  const switchFocus = { tenant: list.tenant, chat: list.chat, user: list.user, message: 'delivered-' + selector.id,
    id: selectable.id, event: randomUUID(), choice: destination };
  assert.equal(h.interactions.matterAction(switchFocus), 'accepted');
  decide!('new');
  await drain(h);
  assert.equal(h.admission.store.requestForMessage(pending), undefined);
  const fallback = h.sent.find(row => row.options?.replyTo === pending.id)!;
  assert.equal(fallback.options!.matterCard!.id, held.id);
  assert.ok(fallback.options!.matterCard!.choices.some(choice => choice.id === destination));

  const consume = { ...switchFocus, message: 'delivered-' + fallback.id, id: held.id, event: randomUUID() };
  assert.equal(h.interactions.matterAction(consume), 'accepted');
  await h.restart(true);
  assert.equal(h.interactions.matterAction({ ...consume, event: randomUUID() }), 'rejected');
  assert.equal(h.admission.store.requestForMessage(pending)?.conversation, destination);
  assert.equal(h.admission.store.requests().length, 2);
});

test('semantic routing defers when selection, ordinary history or admission changes during inference', async t => {
  for (const change of ['selection', 'history', 'quoted supplement', 'long queued supplement', 'NUL queued supplement', 'maintenance'] as const) {
    await t.test(change, async child => {
      let decide: ((intent: MatterIntent) => void) | undefined;
      const firstTask = change === 'long queued supplement' ? '商家退款复查\n' + '甲'.repeat(180)
        : change === 'NUL queued supplement' ? '商家退款复查\n前缀\u0000后缀' : undefined;
      const { h, seed, current, scope } = setupMatterIntent(child, (_input, signal) => new Promise(resolve => {
        decide = resolve;
        signal.addEventListener('abort', () => resolve('ask'), { once: true });
      }), firstTask);
      const pending = h.actor('帮我分析首页加载过程');
      assert.equal(h.interactions.receive(pending).status, 'matter-routing');
      await until(() => Boolean(decide));
      if (change === 'selection') {
        h.interactions.receive(h.actor('/matter-new 上线'));
        assert.ok(h.admission.store.matters.select(scope, current));
      } else if (change === 'history') {
        assert.equal(h.interactions.receive(h.actor('商家退款复查：检查另一个订单')).status, 'accepted');
      } else if (change.endsWith('supplement')) {
        const supplement = h.actor('也核对小程序首页加载对退款链接的影响', { parentId: seed.id });
        assert.equal(h.interactions.receive(supplement).status, 'task-reply');
        assert.ok(h.admission.store.requestForMessage(seed)?.input.includes(supplement.text));
        assert.equal(h.admission.store.requests().length, 1);
      } else {
        h.admission.store.maintenance.quiesce();
        h.admission.store.maintenance.resume();
      }
      decide!('new');
      await drain(h);
      assert.equal(h.admission.store.requestForMessage(pending), undefined);
      assert.equal(h.admission.store.matters.focus(scope), current);
      assert.ok(h.sent.some(row => row.options?.replyTo === pending.id && row.options.matterCard));
    });
  }
});

test('a failed classifier offers a choice while explicit routing, original quotes and controls skip it', async t => {
  let calls = 0;
  const { h, seed, current } = setupMatterIntent(t, async () => { calls++; throw Error('Classifier unavailable'); });
  assert.equal(h.interactions.receive(h.actor('/status')).status === 'matter-routing', false);
  assert.equal(h.interactions.receive(h.actor('补充一下，关注退款时间', { parentId: seed.id })).status, 'task-reply');
  const explicit = h.actor('商家退款复查：核对订单');
  assert.equal(h.interactions.receive(explicit).status, 'accepted');
  assert.equal(h.admission.store.requestForMessage(explicit)?.conversation, current);
  assert.equal(calls, 0);

  const pending = h.actor('检查下小程序首页劣化');
  assert.equal(h.interactions.receive(pending).status, 'matter-routing');
  await drain(h);
  assert.equal(h.admission.store.requestForMessage(pending), undefined);
  assert.ok(h.sent.some(row => row.options?.replyTo === pending.id && row.options.matterCard));
  assert.equal(calls, 1);
});

test('the first vague follow-up after a switch waits for the prior or current matter', async t => {
  const h = setup(t);
  const original = h.interactions.receive(h.actor('先检查退款方案'));
  assert.ok('request' in original);
  h.interactions.receive(h.actor('/matter-new 退款调查'));
  const backToDefault = h.actor('刚才那个？');
  assert.equal(h.interactions.receive(backToDefault).status, 'matter-choice');
  const a = h.interactions.receive(h.actor('退款调查：收集微信渠道错误'));
  assert.ok('request' in a, 'an explicit title bypasses the ambiguous follow-up guard');
  h.interactions.receive(h.actor('/matter-new 周五 复盘'));
  h.interactions.receive(h.actor('/matter-new 周五 值班'));
  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  const scope = { owner: ownerKey(backToDefault), project: h.admission.project };
  const release = h.admission.store.matters.focus(scope)!;
  const other = h.interactions.receive(h.actor('退款调查：继续核对退款资料'));
  assert.ok('request' in other);
  assert.equal(other.request.conversation, a.request.conversation);
  for (const text of [
    '刚才那个改一下', '刚才那个改成周五，时间不变', '刚才那个修改成周五',
    '刚才那个改到周五', '刚才那个改回周五', '刚才那个改在周五',
    '刚才那个改成几何图标，颜色不变',
    '刚才那个改成多重验证，其他不变',
    '刚才那个改成多快好省，其他不变',
    '刚才那个改成周五后，照常提醒我',
    '就按刚才那个方案改吧。', '就按刚才那个方案改吧，时间改成周五', '就按刚才那个方案改成周五',
  ]) {
    const correction = h.actor(text);
    assert.equal(h.interactions.receive(correction).status, 'matter-choice');
    assert.equal(h.admission.store.requestForMessage(correction), undefined);
    assert.deepEqual(h.admission.store.matters.held(correction, h.admission.project)?.choices, [release, a.request.conversation]);
  }
  await drain(h);
  const vague = h.actor('刚才那个改成周五');
  assert.equal(h.interactions.receive(vague).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(vague), undefined);
  assert.deepEqual(h.admission.store.matters.held(vague, h.admission.project)?.choices, [release, a.request.conversation]);
  await h.restart();
  await drain(h);
  const defaultMessage = h.sent.find(row => row.options?.replyTo === backToDefault.id)!;
  const defaultCard = defaultMessage.options!.matterCard!;
  assert.ok(defaultCard.choices.some(choice => choice.id === 'default'));
  const card = h.sent.find(row => row.options?.replyTo === vague.id)!;
  const view = card.options!.matterCard!;
  assert.deepEqual(view.choices.map(choice => choice.id), [release, a.request.conversation]);
  const count = h.admission.store.requests().length;
  const click = { id: view.id, event: randomUUID(), tenant: view.tenant, user: view.user, chat: view.chat,
    message: 'delivered-' + card.id, choice: a.request.conversation };
  assert.equal(h.interactions.matterAction(click), 'accepted');
  assert.equal(h.interactions.matterAction(click), 'accepted');
  assert.equal(h.admission.store.requestForMessage(vague)?.conversation, a.request.conversation);
  assert.equal(h.admission.store.requestForMessage(vague)?.input, vague.text);
  assert.equal(h.admission.store.requests().length, count + 1);
  assert.equal(h.interactions.receive(vague).status, 'duplicate');
  const keepGoing = h.interactions.receive(h.actor('继续上一步'));
  assert.ok('request' in keepGoing);
  assert.equal(keepGoing.request.conversation, a.request.conversation);
  await drain(h);
  assert.equal(h.sent.filter(row => row.options?.replyTo === vague.id && row.text.includes('**事项** · 退款调查')).length, 1);
  assert.equal(h.interactions.matterAction({ ...click, id: defaultCard.id, event: randomUUID(),
    message: 'delivered-' + defaultMessage.id, choice: 'default' }), 'accepted');
  assert.equal(h.admission.store.requestForMessage(backToDefault)?.conversation, original.request.conversation);
  await drain(h);
  assert.equal(h.sent.filter(row => row.options?.replyTo === backToDefault.id && row.text.includes('**事项** · 默认对话')).length, 1);
  assert.equal(h.codex.calls.length, 0);
});

test('an edit stays in focus when recent work agrees and replacement terms match other matters', t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new 周五 复盘'));
  h.interactions.receive(h.actor('/matter-new 周五 值班'));
  h.interactions.receive(h.actor('/matter-new QA'));
  h.interactions.receive(h.actor('/matter-new CI'));
  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  const current = h.interactions.receive(h.actor('核对发版日程'));
  assert.ok('request' in current);
  for (const text of [
    '刚才那个改成周五，时间不变',
    '刚才那个改成周五，任何时间都可以',
    '刚才那个改成「周五是否值班」，时间不变',
    '刚才那个改成周五，参考 https://example.com/docs?version=2',
    '刚才那个改成周五，参考 https://example.com/docs?from=QA&to=CI',
    '刚才那个改成周五，参考 https://example.com/docs?from=(QA)&to=CI',
    '刚才那个改成周五，参考 https://example.com/docs?names=QA,CI',
    '刚才那个改成周五，参考 https://example.com/?names=all,中文,QA,CI&mode=preview',
    '刚才那个改成周五，参考 https://example.com/?names=all，QA,CI&mode=preview',
    '刚才那个改成周五，参考 https://example.com/?names=all（说明）QA,CI&mode=preview',
    '刚才那个改成周五，参考（https://example.com/?names=all（说明）QA,CI&mode=preview）',
    "刚才那个改成周五，参考 'https://example.com/?name=O'Reilly，QA,CI'，时间不变",
    '刚才那个改成周五，参考‘https://example.com/?name=O’Reilly，QA,CI’，时间不变',
    '刚才那个改成周五，参考 https://example.com/?names=all,周五复盘,周五值班&mode=preview',
    '刚才那个改成周五，参考 [网页](https://example.com/docs?from=((QA))&to=CI)。',
    '刚才那个改成周五，参考 [议题](https://example.com/docs?names=all,中文,QA,CI)',
    '刚才那个改成周五，参考 [议题](https://example.com/docs?names=all，中文,QA,CI)',
    '刚才那个改成周五，参考 [议题](https://example.com/docs?names=all\\)QA,CI)',
    '刚才那个改成周五，参考 <https://example.com/docs?names=all，中文,QA,CI>',
    '刚才那个改成周五，参考 [议题](<https://example.com/docs?names=all)QA,CI>)',
    '刚才那个改成周五，参考 `https://example.com/docs?names=all，中文,QA,CI`',
    '刚才那个改成周五，时间还是不变',
    '刚才那个改成周五，还是周五的时间',
    '刚才那个改成周五，参考【https://example.com/docs?names=all，中文,QA,CI】',
    '刚才那个改成周五，参考 [网页]( https://example.com/docs?names=all，中文,QA,CI )',
    '刚才那个改成周五，参考 [网页](https://example.com/docs?names=all，中文,QA,CI "链接标题")',
    '刚才那个改成周五，参考 [网页](<https://example.com/docs?names=all，中文,QA,CI> "QA 和 CI")',
    '刚才那个改成周五，参考 [网页](<https://example.com/?q=x QA,CI&mode=preview>)',
    '刚才那个改成周五，参考 [网页](<https://example.com/?q=x\\>QA,CI&mode=preview>)',
    '刚才那个改成“周五为什么值班？”，时间不变',
  ]) {
    const edit = h.interactions.receive(h.actor(text));
    assert.ok('request' in edit);
    assert.equal(edit.request.conversation, current.request.conversation);
  }
});

test('removing a quoted reference preserves adjacent partial matter names as prose', t => {
  const h = setup(t);
  for (const title of ['Alpha work', 'Beta work', '文档整理']) h.interactions.receive(h.actor('/matter-new ' + title));
  assert.ok('request' in h.interactions.receive(h.actor('整理当前说明')));
  for (const text of [
    "参考 'https://example.com/?q=x'Alpha和Beta都要同步,'备注'",
    "参考 'https://example.com/?q=x'Alpha和Beta都要同步（'备注'）",
    "参考 'https://example.com/?q=x'Alpha和Beta都要同步、'备注'",
    '参考‘https://example.com/?q=x’Alpha和Beta都要同步（‘备注’）',
  ]) {
    const edit = h.actor('刚才那个改成周五，' + text);
    assert.equal(h.interactions.receive(edit).status, 'matter-choice');
    assert.equal(h.admission.store.requestForMessage(edit), undefined);
    const scope = { owner: ownerKey(edit), project: h.admission.project };
    const held = h.admission.store.matters.held(edit, scope.project)!;
    assert.deepEqual(held.choices.map(id => h.admission.store.matters.owned(scope, id)?.title).sort(), ['Alpha work', 'Beta work']);
  }
});

test('a description in an additive request preserves the option to start a new matter', t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new 小程序底栏'));
  const initial = h.interactions.receive(h.actor('核对底栏布局'));
  assert.ok('request' in initial);
  const additive = h.actor('刚刚那个改成蓝色的登录页也看看');
  assert.equal(h.interactions.receive(additive).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(additive), undefined);
  assert.deepEqual(h.admission.store.matters.held(additive, h.admission.project)?.choices,
    [initial.request.conversation, NEW_MATTER_CHOICE]);
});

test('an edit counts overlapping matter names only when they have separate mentions', t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new 退款'));
  h.interactions.receive(h.actor('/matter-new 退款调查'));
  h.interactions.receive(h.actor('/matter-new ALPHA'));
  h.interactions.receive(h.actor('/matter-new Alpha'));
  h.interactions.receive(h.actor('/matter-new Beta'));
  h.interactions.receive(h.actor('/matter-new 旧日程'));
  assert.ok('request' in h.interactions.receive(h.actor('先检查旧日程')));
  h.interactions.receive(h.actor('/matter-new 新日程'));
  const checkChoices = (text: string, expected: string[]) => {
    const edit = h.actor(text);
    assert.equal(h.interactions.receive(edit).status, 'matter-choice');
    const scope = { owner: ownerKey(edit), project: h.admission.project };
    const held = h.admission.store.matters.held(edit, scope.project)!;
    assert.deepEqual(held.choices.map(id => h.admission.store.matters.owned(scope, id)?.title).sort(), expected.sort());
  };
  checkChoices('刚才那个改成退款调查', ['旧日程', '新日程']);
  checkChoices('刚才那个改成退款调查和退款的共同计划', ['退款', '退款调查']);
  checkChoices('刚才那个改成 Alpha2 和 Beta2 的共同计划', ['旧日程', '新日程']);
  checkChoices('刚才那个改成Alpha和Beta的共同计划', ['Alpha', 'Beta']);
  checkChoices('刚才那个改成 Alpha 和 Beta 的多重验证计划', ['Alpha', 'Beta']);
  checkChoices('刚才那个改成 Alpha 的排班', ['旧日程', '新日程']);
  checkChoices('刚才那个改成 Alpha 和 ALPHA 的共同计划', ['Alpha', 'ALPHA']);
  checkChoices('刚才那个改成 alpha 和 Beta 的共同计划', ['旧日程', '新日程']);
  h.interactions.receive(h.actor('/matter-new 程序'));
  h.interactions.receive(h.actor('/matter-new 程序员 招聘'));
  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  checkChoices('刚才那个改成周五，程序员和发版都要同步', ['程序员 招聘', 'Solura 发版']);
  checkChoices('刚才那个改成周五，程序、程序员和发版都要同步', ['程序', '程序员 招聘', 'Solura 发版']);
  h.interactions.receive(h.actor('/matter-new 老程'));
  checkChoices('刚才那个改成周五，老程序员和发版都要同步', ['程序员 招聘', 'Solura 发版']);
  checkChoices('刚才那个改成周五，老程、程序员和发版都要同步', ['老程', '程序员 招聘', 'Solura 发版']);
  h.interactions.receive(h.actor("/matter-new O'Reilly"));
  h.interactions.receive(h.actor("/matter-new D'Angelo"));
  checkChoices("刚才那个改成周五，O'Reilly 和 D'Angelo 都要同步", ["O'Reilly", "D'Angelo"]);
  checkChoices("刚才那个改成周五，'O'Reilly' 和 'D'Angelo' 都要同步", ["O'Reilly", "D'Angelo"]);
  h.interactions.receive(h.actor('/matter-new O’Reilly'));
  h.interactions.receive(h.actor('/matter-new D’Angelo'));
  checkChoices('刚才那个改成周五，‘O’Reilly’ 和 ‘D’Angelo’ 都要同步', ['O’Reilly', 'D’Angelo']);
  h.interactions.receive(h.actor('/matter-new Team “QA”'));
  h.interactions.receive(h.actor('/matter-new Team “CI”'));
  checkChoices('刚才那个改成周五，Team “QA” 和 Team “CI” 都要同步', ['Team “QA”', 'Team “CI”']);
  checkChoices("刚才那个改成周五，参考 'https://example.com/?q=x'Alpha和Beta都要同步", ['Alpha', 'Beta']);
  checkChoices('刚才那个改成周五，参考‘https://example.com/?q=x’Alpha和Beta都要同步', ['Alpha', 'Beta']);
  checkChoices("刚才那个改成周五，参考 'https://example.com/?q=x'Alpha和Beta都要同步，'备注'", ['Alpha', 'Beta']);
  checkChoices('刚才那个改成周五，参考‘https://example.com/?q=x’Alpha和Beta都要同步，‘备注’', ['Alpha', 'Beta']);
  checkChoices("刚才那个改成周五，参考 'https://example.com/?q=x'Alpha和Beta都要同步,'备注'", ['Alpha', 'Beta']);
  checkChoices('刚才那个改成周五，参考‘https://example.com/?q=x’Alpha和Beta都要同步,‘备注’', ['Alpha', 'Beta']);
  const addressed = h.interactions.receive(h.actor('退款调查：刚才那个改成退款和退款调查的共同计划'));
  assert.ok('request' in addressed);
  const scope = { owner: ownerKey(addressed.request.message), project: h.admission.project };
  assert.equal(h.admission.store.matters.owned(scope, addressed.request.conversation)?.title, '退款调查');
});

test('a question about a previous change can still match two named matters', t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new 退款调查'));
  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  h.interactions.receive(h.actor('/matter-new 消息通知'));
  h.interactions.receive(h.actor('/matter-new QA'));
  h.interactions.receive(h.actor('/matter-new CI'));
  h.interactions.receive(h.actor('/matter-new 文档整理'));
  const current = h.interactions.receive(h.actor('整理当前说明'));
  assert.ok('request' in current);
  const checkCandidates = (text: string) => {
    const question = h.actor(text);
    assert.equal(h.interactions.receive(question).status, 'matter-choice');
    assert.equal(h.admission.store.requestForMessage(question), undefined);
    const scope = { owner: ownerKey(question), project: h.admission.project };
    const held = h.admission.store.matters.held(question, scope.project)!;
    assert.deepEqual(held.choices.map(id => h.admission.store.matters.owned(scope, id)?.title).sort(),
      ['Solura 发版', '退款调查'].sort());
  };
  checkCandidates('刚才那个改动会同时影响退款调查和 Solura 发版吗？');
  checkCandidates('刚才那个改成周五的改动会同时影响退款和发版吗？');
  checkCandidates('刚才那个改成周五的改动会同时影响退款和发版吗');
  checkCandidates('刚才那个改成周五是否会影响退款和发版，请确认。');
  checkCandidates('刚才那个改成周五的改动为什么影响退款和发版');
  checkCandidates('刚才那个改成周五的改动对退款和发版各有什么影响');
  checkCandidates('刚才那个改成周五的改动对退款和发版各有何影响');
  checkCandidates('刚才那个改成周五后，退款和发版分别由谁跟进');
  checkCandidates('刚才那个改成周五后，退款和发版分别受哪些影响');
  checkCandidates('刚才那个改成周五后，退款和发版分别受何影响');
  checkCandidates('刚才那个改成周五后，退款和发版会否受影响');
  checkCandidates('刚才那个改成周五后，退款和发版有无影响');
  checkCandidates('刚才那个改成周五后，退款和发版难道都要推迟');
  checkCandidates('刚才那个改成周五后，退款和发版得推迟几天');
  checkCandidates('刚才那个改成周五后，退款和发版的安排如何');
  checkCandidates('刚才那个改成周五后，退款和发版会受到多大影响');
  checkCandidates('刚才那个改成周五后，退款和发版的截止时间相隔多长时间');
  checkCandidates('刚才那个改成周五后，退款和发版为何都要延期');
  checkCandidates('刚才那个改成周五后，退款和发版一起做可行不');
  checkCandidates('刚才那个改成周五后，退款和发版分别需要跟进');
  checkCandidates('刚才那个改成周五后退款和发版分别需要跟进');
  checkCandidates('刚才那个改成周五的改动对退款和发版分别有什么影响');
  checkCandidates('刚才那个改成周五，参考 https://example.com/details：退款和发版会否受影响');
  checkCandidates('刚才那个改成周五，参考（https://example.com/details：退款和发版分别由谁跟进？');
  checkCandidates('刚才那个改成周五还是周六更适合退款和发版');
  checkCandidates('刚才那个改成退款的周五时段还是发版的周六时段');
  checkCandidates('刚才那个改成周五，分别更新退款和发版的日程');
  checkCandidates('刚才那个改成周五，发版和「退款调查」都要同步');
  checkCandidates('刚才那个改成周五，参考 [网页](https://example.com/docs?mode=2 "说明")，发版和「退款调查」都要同步');
  checkCandidates('刚才那个改成退款的周五时段或发版的周六时段');
  checkCandidates('刚才那个改成退款的周五时段，或改成发版的周六时段');
  checkCandidates('刚才那个改成周五，参考 https://example.com/details,退款和发版会否受影响');
  checkCandidates('刚才那个改成周五，参考 https://example.com/details?v=2 退款和发版会否受影响');
  checkCandidates('刚才那个改成周五，参考 https://example.com/?names=all（说明）QA,CI&mode=preview 退款和发版都要同步');
  checkCandidates('刚才那个改成周五，参考 https://example.com/?names=one）QA,CI&mode=preview 退款和发版都要同步');
  checkCandidates("刚才那个改成周五，参考 https://example.com/?name=O'Reilly&teams=QA,CI 退款和发版都要同步");
  checkCandidates("刚才那个改成周五，参考 'https://example.com/?name=O%27Reilly&teams=QA,CI' 退款和发版都要同步");
  checkCandidates("刚才那个改成周五，参考 'https://example.com/?name=O'Reilly&teams=QA,CI' 退款和发版都要同步");
  checkCandidates('刚才那个改成周五，参考‘https://example.com/?q=x’，退款和发版都要同步');
  checkCandidates('刚才那个改成周五，参考‘https://example.com/?name=O’Reilly&teams=QA,CI’，退款和发版都要同步');
  checkCandidates("刚才那个改成周五，参考 'https://example.com/?authors=writers'&teams=QA,CI' 退款和发版都要同步");
  checkCandidates('刚才那个改成周五，参考‘https://example.com/?authors=writers’&teams=QA,CI’，退款和发版都要同步');
  checkCandidates('刚才那个改成周五 (https://example.com/docs?from=(x)&to=y)为什么影响退款和发版');
  checkCandidates('刚才那个改成周五能不能同时照顾退款和发版');
  checkCandidates('刚才那个改成周五的改动会同时影响退款和发版吗？请解释一下。');
  assert.ok('request' in h.interactions.receive(h.actor('消息通知：核对一下回执')));
  checkCandidates('刚才那个改动会同时影响退款调查和 Solura 发版吗？');
  checkCandidates('刚才那个改成周五的改动会同时影响退款调查和 Solura 发版吗？');
  const three = h.actor('刚才那个改成周五，退款调查、Solura 发版和通知都要同步');
  assert.equal(h.interactions.receive(three).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(three), undefined);
  const scope = { owner: ownerKey(three), project: h.admission.project };
  const held = h.admission.store.matters.held(three, scope.project)!;
  assert.deepEqual(held.choices.map(id => h.admission.store.matters.owned(scope, id)?.title).sort(),
    ['退款调查', 'Solura 发版', '消息通知'].sort());
});

test('short continuation follows ordinary admission history through empty switches and specialized work', t => {
  const h = setup(t);
  const initial = h.interactions.receive(h.actor('先查退款积压'));
  assert.ok('request' in initial);
  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  h.interactions.receive(h.actor('/matter-new 消息通知'));
  h.interactions.receive(h.actor('/matter-new 文档整理'));
  const scope = { owner: ownerKey(initial.request.message), project: h.admission.project };
  const selected = h.admission.store.matters.focus(scope)!;
  const request = h.admission.receiveVerification(h.actor('/verify fixture inspect'), 'Inspect', { profile: 'fixture', definition: {
    projectRoot: h.admission.directory, engineRoot: h.admission.directory, projectId: 'fixture', suite: 'smoke',
    engineRevision: '0'.repeat(40), cliHash: '0'.repeat(64), libraryHash: '0'.repeat(64), timeoutMs: 1000,
    policyFiles: { 'ui-eval/project.json': '0'.repeat(64), 'ui-eval/engine.json': '0'.repeat(64), 'ui-eval/integrations/smoke.json': '0'.repeat(64) },
  } });
  assert.ok('request' in request);
  const first = h.actor('照之前那个做。');
  assert.equal(h.interactions.receive(first).status, 'matter-choice');
  assert.deepEqual(h.admission.store.matters.held(first, scope.project)?.choices, [selected, 'default']);

  const explicit = h.interactions.receive(h.actor('文档整理：核对导航'));
  assert.ok('request' in explicit);
  const specialized = h.admission.receiveVerification(h.actor('/verify fixture recheck'), 'Recheck', { profile: 'fixture',
    definition: h.admission.store.verification(request.request.execution)!.definition });
  assert.ok('request' in specialized);
  const next = h.interactions.receive(h.actor('继续。'));
  assert.ok('request' in next);
  assert.equal(next.request.conversation, selected);
});

test('conflicting answer titles and PRs wait for a verified choice and keep the chosen conversation after restart', async t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new 退款调查'));
  const active = await h.launch();
  h.codex.complete(active.thread, active.turn, 'completed', 'Refund-only evidence');
  await active.running;
  await drain(h);
  const answer = h.sent.find(row => row.options?.replyTo === active.message.id && row.text === 'Refund-only evidence')!;
  const parentId = 'delivered-' + answer.id;

  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  const release = h.admission.store.matters.focus({ owner: ownerKey(active.message), project: h.admission.project })!;
  const pr = 'https://github.com/example/release/pull/7';
  h.interactions.receive(h.actor('/matter-bind ' + pr));
  const titleConflict = h.actor('Solura 发版：核对放行条件', { parentId });
  const prConflict = h.actor('查一下 ' + pr, { parentId });
  const originalTask = h.actor(titleConflict.text, { parentId: active.message.id });
  const rejectedConflict = h.actor('Solura 发版：' + 'x'.repeat(29_980), { parentId });
  const count = h.admission.store.requests().length;

  for (const message of [titleConflict, prConflict, rejectedConflict]) {
    assert.equal(h.interactions.receive(message).status, 'matter-choice');
    assert.deepEqual(h.admission.store.matters.held(message, h.admission.project)?.choices, [active.request.conversation, release]);
    assert.equal(h.admission.store.requestForMessage(message), undefined);
  }
  await drain(h);
  await h.restart();
  assert.equal(h.interactions.receive(prConflict).status, 'matter-choice');
  assert.equal(h.admission.store.requests().length, count);

  const click = (message: typeof titleConflict, choice: string) => {
    const row = h.sent.find(item => item.options?.replyTo === message.id && item.options.matterCard)!;
    const card = row.options!.matterCard!;
    return { id: card.id, event: randomUUID(), tenant: card.tenant, user: card.user, chat: card.chat,
      message: 'delivered-' + row.id, choice };
  };
  const refused = click(rejectedConflict, active.request.conversation);
  assert.equal(h.interactions.matterAction(refused), 'accepted');
  assert.equal(h.admission.store.requestForMessage(rejectedConflict), undefined);
  assert.equal(h.admission.store.taskReply(JSON.stringify([rejectedConflict.tenant, rejectedConflict.id]))?.kind, 'rejected');
  assert.equal(h.admission.store.matters.focus({ owner: ownerKey(active.message), project: h.admission.project }), release);
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === rejectedConflict.id && row.text.includes('追问内容过长')));

  const source = click(titleConflict, active.request.conversation);
  assert.equal(h.interactions.matterAction({ ...source, event: randomUUID(), user: 'ou_admin' }), 'rejected');
  assert.equal(h.interactions.matterAction(source), 'accepted');
  const followup = h.admission.store.requestForMessage(titleConflict)!;
  assert.equal(followup.conversation, active.request.conversation);
  assert.equal(h.admission.store.conversationThread(followup.conversation), active.thread);
  assert.match(followup.input, /^本次用户追问：\n核对放行条件\n/);
  assert.match(followup.input, /Inspect this assigned task/);
  assert.equal(followup.message.text, titleConflict.text);

  const target = click(prConflict, release);
  assert.equal(h.interactions.matterAction(target), 'accepted');
  const admitted = h.admission.store.requestForMessage(prConflict)!;
  assert.equal(admitted.conversation, release);
  assert.equal(admitted.input, prConflict.text);
  assert.equal(h.admission.store.taskReply(JSON.stringify([prConflict.tenant, prConflict.id])), undefined);
  await h.restart();
  assert.equal(h.interactions.matterAction(source), 'accepted', 'the original callback result is retained');
  assert.equal(h.interactions.matterAction(refused), 'accepted');
  assert.equal(h.interactions.matterAction({ ...refused, event: randomUUID(), choice: release }), 'rejected');
  assert.equal(h.interactions.matterAction({ ...target, event: randomUUID(), choice: active.request.conversation }), 'rejected');
  assert.equal(h.admission.store.requests().length, count + 2);
  assert.equal(h.admission.store.matters.focus({ owner: ownerKey(active.message), project: h.admission.project }), release);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 1);

  const sourceTurn = await completeRequest(h, followup.id, 2);
  assert.equal(sourceTurn.threadId, active.thread);
  assert.deepEqual(sourceTurn.input, [{ type: 'text', text: followup.input, text_elements: [] }]);
  const targetTurn = await completeRequest(h, admitted.id, 3);
  assert.notEqual(targetTurn.threadId, active.thread);
  assert.deepEqual(targetTurn.input, [{ type: 'text', text: prConflict.text, text_elements: [] }]);

  assert.equal(h.interactions.receive(originalTask).status, 'task-reply', 'an exact original-task reply still wins');
  assert.equal(h.admission.store.requestForMessage(originalTask)?.conversation, active.request.conversation);
});

test('an ordinary answer becomes a reply anchor only when its Feishu delivery is confirmed', async t => {
  const h = setup(t, undefined, undefined, ['other']);
  h.interactions.receive(h.actor('/matter-new 退款调查'));
  const active = await h.launch();
  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  const attempted: string[] = [];
  let confirmed = false;
  h.setSend(async (chat, text, id, options) => {
    h.sent.push({ chat, text, id, options });
    if (text !== 'Refund answer before confirmation') return 'delivered-' + id;
    attempted.push(id);
    return confirmed ? 'refund-answer-message' : undefined;
  });
  h.codex.complete(active.thread, active.turn, 'completed', 'Refund answer before confirmation');
  await active.running;
  await drain(h);
  const early = h.actor('这个呢？', { parentId: 'refund-answer-message' });
  assert.equal(h.interactions.transport.state.confirmedAnswer(early), undefined);
  assert.equal(h.interactions.receive(early).status, 'matter-choice');
  const first = attempted[0];
  assert.ok(first);
  const transport = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'));
  try {
    transport.exec(`CREATE TRIGGER fail_answer_binding BEFORE INSERT ON task_messages WHEN NEW.ordinary_answer=1
      BEGIN SELECT RAISE(ABORT,'fixture answer binding failure'); END;`);
    confirmed = true;
    transport.exec('UPDATE outbox SET next=0');
    await drain(h);
    assert.equal(h.interactions.transport.state.confirmedAnswer(early), undefined);
    assert.ok(transport.prepare('SELECT 1 FROM outbox WHERE id=?').get(first));
    transport.exec('DROP TRIGGER fail_answer_binding');
    transport.exec('UPDATE outbox SET next=0');
    await h.restart();
    await drain(h);
    assert.ok(attempted.length >= 3 && attempted.every(id => id === first));
    assert.equal(h.interactions.transport.state.confirmedAnswer(early), active.request.execution);
    assert.equal(h.interactions.receive(early).status, 'matter-choice');
    assert.equal(h.admission.store.requestForMessage(early), undefined);
    const outside = h.actor('other: check release', { parentId: 'refund-answer-message' });
    assert.deepEqual(h.interactions.receive(outside), { status: 'rejected', reason: 'outside_pilot' });
    h.interactions.receive(h.actor('/matter-new other'));
    assert.equal(h.interactions.receive(outside).status, 'ignored');
    assert.equal(h.admission.store.requestForMessage(outside), undefined);
    const conflictingAlias = h.actor(outside.text, { parentId: 'refund-answer-message' });
    assert.deepEqual(h.interactions.receive(conflictingAlias), { status: 'rejected', reason: 'outside_pilot' });
    assert.equal(h.admission.store.requestForMessage(conflictingAlias), undefined);
    const fresh = h.actor('这个呢？', { parentId: 'refund-answer-message' });
    assert.equal(h.interactions.receive(fresh).status, 'task-reply');
    assert.equal(h.admission.store.requestForMessage(fresh)?.conversation, active.request.conversation);
    let failedReaction = false;
    h.setAdd(async message => {
      assert.equal(message, fresh.id);
      failedReaction = true;
      throw Error('fixture reaction unavailable');
    });
    await drain(h);
    assert.equal(failedReaction, true);
    const notices = h.sent.filter(row => row.options?.replyTo === fresh.id);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.text, /续接事项\*\* · 退款调查/);
  } finally { transport.close(); }
});

test('withdrawal does not change the admission history of a matter switch', async t => {
  for (const withdrawPrior of [true, false]) {
    const h = setup(t);
    h.config.approvalUsers = ['ou_owner'];
    h.config.approvalChat = 'chat';
    h.interactions.receive(h.actor('/matter-new 退款调查'));
    const prior = h.interactions.receive(h.actor('查询退款的积压情况'));
    assert.ok('request' in prior);
    h.interactions.receive(h.actor('/matter-new Solura 发版'));
    const scope = { owner: ownerKey(prior.request.message), project: h.admission.project };
    const selected = h.admission.store.matters.focus(scope)!;
    if (withdrawPrior) {
      assert.equal(h.interactions.receive(h.actor('/withdraw ' + prior.request.execution)).status, 'withdrawn');
    } else {
      const current = h.interactions.receive(h.actor('检查本次发布的构建记录'));
      assert.ok('request' in current);
      assert.equal(h.interactions.receive(h.actor('/withdraw ' + current.request.execution)).status, 'withdrawn');
    }
    await h.restart();
    const question = h.actor('继续上一步');
    const routed = h.interactions.receive(question);
    if (withdrawPrior) {
      assert.equal(routed.status, 'matter-choice');
      assert.deepEqual(h.admission.store.matters.held(question, scope.project)?.choices, [selected, prior.request.conversation]);
    } else {
      assert.ok('request' in routed);
      assert.equal(routed.request.conversation, selected);
    }
  }
});

test('confirming the current matter resolves its vague-follow-up guard across restart', async t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new 退款调查'));
  assert.ok('request' in h.interactions.receive(h.actor('查询退款记录')));
  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  const latest = h.interactions.receive(h.actor('退款调查：核对退款明细'));
  assert.ok('request' in latest);
  assert.equal(h.interactions.receive(h.actor('那就继续。')).status, 'matter-choice');
  const list = h.actor('/matters');
  h.interactions.receive(list);
  await drain(h);
  const message = h.sent.find(row => row.options?.replyTo === list.id)!;
  const card = message.options!.matterCard!;
  const current = card.choices.find(choice => choice.label === '当前 · Solura 发版')!;
  const click = { id: card.id, event: randomUUID(), tenant: card.tenant, user: card.user, chat: card.chat,
    message: 'delivered-' + message.id, choice: current.id };
  assert.equal(h.interactions.matterAction(click), 'accepted');
  await h.restart();
  const followup = h.interactions.receive(h.actor('继续上一步'));
  assert.ok('request' in followup);
  assert.equal(followup.request.conversation, current.id);
});

test('a confirmed no-answer status is not an ordinary answer anchor', async t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new 退款调查'));
  const active = await h.launch();
  h.codex.notify('turn/completed', { threadId: active.thread, turn: { id: active.turn, status: 'completed' } });
  await active.running;
  await drain(h);
  const message = h.sent.find(row => row.options?.replyTo === active.message.id && row.text.includes('没有拿到最终答复'))!;
  assert.ok(message);
  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  const quote = h.actor('刚才那个呢？', { parentId: 'delivered-' + message.id });
  assert.equal(h.interactions.transport.state.confirmedAnswer(quote), undefined);
  assert.equal(h.interactions.receive(quote).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(quote), undefined);
});

test('registered PRs take precedence and an ambiguous input is published once after a confirmed choice', async t => {
  const h = setup(t);
  const a = h.actor('/matter-new Solura 发版');
  const b = h.actor('/matter-new Go Global 发版');
  h.interactions.receive(a);
  h.interactions.receive(h.actor('/matter-bind https://github.com/Org/solura-app/pull/9'));
  h.interactions.receive(b);
  h.interactions.receive(h.actor('/matter-bind https://github.com/Org/backend/pull/7'));
  await drain(h);
  const aCard = h.sent.find(item => item.options?.replyTo === a.id)!;
  const bCard = h.sent.find(item => item.options?.replyTo === b.id)!;
  const aView = aCard.options!.matterCard!, bView = bCard.options!.matterCard!;
  const click = (row: typeof aCard, choice: string, event = randomUUID()) => ({
    id: row.options!.matterCard!.id, choice, event, message: 'delivered-' + row.id,
    chat: h.admission.scope.chat, user: h.admission.scope.operator, tenant: h.admission.scope.tenant,
  });
  for (const text of [
    '检查 https://github.com/org/Solura-app/pull/9/files?diff=split',
    'Review https://github.com/Org/solura-app/pull/9/files?filter=bug,ui&label=$triage#focus!diff',
    'Review https://github.com/Org/solura-app/pull/9?filter=bug,https://github.com/Org/backend/pull/7?diff=split&ui=1',
    'Review https://github.com/Org/solura-app/pull/9.',
    'Check https://github.com/Org/solura-app/pull/9, focusing on CI.',
    '检查 https://github.com/Org/solura-app/pull/9,再看 CI',
    '检查 https://github.com/Org/solura-app/pull/9的 CI',
    '检查这个 PR（https://github.com/Org/solura-app/pull/9）',
    '检查这个 PR（https://github.com/Org/solura-app/pull/9/）',
    '检查「https://github.com/Org/solura-app/pull/9」的 CI',
    '检查 [对应 PR](https://github.com/Org/solura-app/pull/9)',
    'Review https://github.com/Org/solura-app/pull/9—check CI',
    '检查 **https://github.com/Org/solura-app/pull/9**',
    '检查 _https://github.com/Org/solura-app/pull/9_',
  ]) {
    const direct = h.interactions.receive(h.actor(text));
    assert.ok('request' in direct);
    assert.equal(direct.request.conversation, aView.anchor);
  }
  await drain(h);
  for (const text of [
    '检查 https://github.com/Org/solura-app/pull/9/comment',
    '检查 https://github.com/Org/solura-app/pull/9/详情',
    '检查 https://github.com/Org/solura-app/pull/9/_详情',
    '检查 https://github.com/Org/solura-app/pull/9/files_详情',
    '检查 https://github.com/Org/solura-app/pull/9/~',
    '检查 https://github.com/Org/solura-app/pull/9/✅',
    '检查 https://github.com/Org/solura-app/pull/2/../9',
    '检查 https://example.test/Org/solura-app/pull/9',
  ]) {
    const unrelated = h.interactions.receive(h.actor(text));
    assert.ok('request' in unrelated);
    assert.equal(unrelated.request.conversation, bView.anchor);
  }
  for (const text of [
    'Review (https://github.com/Org/solura-app/pull/9?diff=split),(https://github.com/Org/backend/pull/7)',
    'Review https://github.com/Org/solura-app/pull/9?diff=split, https://github.com/Org/backend/pull/7',
  ]) {
    const ambiguous = h.actor(text);
    assert.equal(h.interactions.receive(ambiguous).status, 'matter-choice');
    assert.equal(h.admission.store.requestForMessage(ambiguous), undefined);
    assert.deepEqual(h.admission.store.matters.held(ambiguous, h.admission.project)?.choices, [aView.anchor, bView.anchor]);
  }
  await drain(h);

  const deferred = h.actor('昨天那个发版再查一下');
  assert.equal(h.interactions.receive(deferred).status, 'matter-choice');
  assert.equal(h.interactions.receive(deferred).status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(deferred), undefined);
  await drain(h);
  const cards = h.sent.filter(item => item.options?.replyTo === deferred.id);
  assert.equal(cards.length, 1);
  const choice = cards[0]!;
  const selected = click(choice, aView.anchor!);
  assert.deepEqual(choice.options!.matterCard!.choices.map(c => c.id).sort(), [aView.anchor, bView.anchor].sort());
  const displayed = matterCard(choice.options!.matterCard!).body.elements[1]!;
  assert.equal(displayed.tag, 'button');
  assert.ok('behaviors' in displayed);
  const platform = { schema: '2.0', app_id: 'fixture', host: 'im_message', event_id: selected.event,
    tenant_key: selected.tenant, operator: { tenant_key: selected.tenant, open_id: selected.user },
    context: { open_chat_id: selected.chat, open_message_id: selected.message },
    action: { tag: 'button', value: displayed.behaviors![0]!.value } };
  assert.equal(normalizeMatterClick(platform, 'fixture')?.id, selected.id);
  assert.equal(normalizeMatterClick(platform, 'other-app'), undefined);
  await h.restart();
  assert.equal(h.interactions.matterAction({ ...selected, event: randomUUID(), user: 'ou_admin' }), 'rejected');
  assert.equal(h.interactions.matterAction({ ...selected, event: randomUUID(), message: 'other-message' }), 'rejected');
  assert.equal(h.interactions.matterAction({ ...selected, event: randomUUID(), choice: 'default' }), 'rejected');
  assert.equal(h.admission.store.requestForMessage(deferred), undefined);
  const pausedClick = { ...selected, event: randomUUID() };
  h.admission.store.maintenance.quiesce();
  assert.equal(h.interactions.matterAction(pausedClick), 'rejected');
  h.admission.store.maintenance.resume();
  assert.equal(h.interactions.matterAction(pausedClick), 'rejected');
  assert.equal(h.admission.store.requestForMessage(deferred), undefined);
  assert.equal(h.interactions.matterAction(selected), 'accepted');
  assert.equal(h.admission.store.requestForMessage(deferred)?.conversation, aView.anchor);
  const switched = click(bCard, bView.anchor!);
  assert.equal(h.interactions.matterAction(switched), 'accepted');
  assert.equal(h.interactions.matterAction({ ...selected, event: randomUUID(), choice: bView.anchor! }), 'rejected');
  const next = h.interactions.receive(h.actor('检查这个版本的构建配置'));
  assert.ok('request' in next);
  assert.equal(next.request.conversation, bView.anchor);
  const count = h.admission.store.requests().length;
  assert.equal(h.interactions.receive(deferred).status, 'duplicate');
  assert.equal(h.admission.store.requests().length, count);
  assert.equal(h.codex.calls.length, 0);
});

test('previous admission state keeps the default thread and request foreign keys on the matter schema', t => {
  const root = mkdtempSync(join(tmpdir(), 'matter-schema-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scope: PilotScope = { installation: 'fixture', tenant: 'tenant', operator: 'ou_owner', chat: 'chat',
    projects: { pilot: root }, pilot: 'pilot', hubInstance: 'hub', source: 'fixture', rule: 'pilot', agent: 'native', agentUse: 'bridge-native' };
  const actor = { tenant: 'tenant', user: 'ou_owner', chat: 'chat', chatType: 'p2p' as const, id: 'original', text: 'original input' };
  const registry = new PilotAdmission(root, scope);
  const project = registry.project; registry.close();
  // Build the old database independently with the legacy unique constraint.
  const oldRoot = join(root, 'old'); mkdirSync(oldRoot);
  const file = join(oldRoot, 'handoff.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE conversations(id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,
      thread TEXT,last_execution TEXT,UNIQUE(owner,project));
    CREATE TABLE requests(id TEXT PRIMARY KEY,execution TEXT NOT NULL UNIQUE,conversation TEXT NOT NULL REFERENCES conversations(id),
      project TEXT NOT NULL,origin TEXT NOT NULL UNIQUE,message TEXT NOT NULL,input TEXT NOT NULL,blocked TEXT);
  `);
  old.prepare('INSERT INTO conversations VALUES (?,?,?,?,?)').run('previous-conversation', ownerKey(actor), project, 'previous-thread', null);
  old.prepare('INSERT INTO requests VALUES (?,?,?,?,?,?,?,NULL)').run('previous-request', 'previous-execution',
    'previous-conversation', project, JSON.stringify([actor.tenant, actor.id]), JSON.stringify(actor), actor.text);
  old.close();
  const admitted = new PilotAdmission(oldRoot, scope);
  t.after(() => admitted.close());
  assert.equal(admitted.store.requestForMessage(actor)?.conversation, 'previous-conversation');
  assert.equal(admitted.store.conversationThread('previous-conversation'), 'previous-thread');
  const named = admitted.store.matters.create({ owner: ownerKey(actor), project }, { ...actor, id: 'new-matter' }, '退款');
  const b = admitted.receive({ ...actor, id: 'named-request' }, named.id);
  const a = admitted.receive({ ...actor, id: 'default-request' });
  assert.ok('request' in b && 'request' in a);
  assert.equal(a.request.conversation, 'previous-conversation');
  assert.equal(b.request.conversation, named.id);
  assert.equal(admitted.store.conversationThread(named.id), null);
  assert.equal(admitted.store.reserve(a.request.id, 80).kind, 'start');
  assert.equal(admitted.store.reserve(b.request.id, 81).kind, 'busy');
  const inspect = new DatabaseSync(file, { readOnly: true });
  try { assert.deepEqual(inspect.prepare('PRAGMA foreign_key_check').all(), []); }
  finally { inspect.close(); }
});

test('gateway restart projects a held clarification that had no transport receipt', async t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new First'));
  h.interactions.receive(h.actor('/matter-new Second'));
  await drain(h);
  const message = h.actor('Which one?');
  const scope = { owner: ownerKey(message), project: h.admission.project };
  const choices = h.admission.store.matters.list(scope, 2).map(m => m.id);
  const held = h.admission.store.matters.hold(scope, message, choices);
  await h.restart();
  await drain(h);
  const matches = h.sent.filter(item => item.options?.replyTo === message.id);
  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.options?.matterCard?.id, held.id);
  assert.equal(h.admission.store.requestForMessage(message), undefined);
  assert.equal(h.admission.store.matters.unprojected().length, 0);
});

test('maintained matter commands and overflowing inputs cannot reroute on redelivery', async t => {
  const h = setup(t);
  const actor = h.actor('');
  const scope = { owner: ownerKey(actor), project: h.admission.project };
  const store = h.admission.store.matters;
  h.interactions.receive(h.actor('/matter-new Solura 发版'));
  const before = store.focus(scope);
  const canceledCreate = h.actor('/matter-new Deferred release');
  const canceledBind = h.actor('/matter-bind https://github.com/fixture/repo/pull/75');
  h.admission.store.maintenance.quiesce();
  h.interactions.receive(canceledCreate);
  h.interactions.receive(canceledBind);
  await drain(h);
  await h.restart();
  h.admission.store.maintenance.resume();
  h.interactions.receive(canceledCreate);
  h.interactions.receive(canceledBind);
  assert.equal(store.focus(scope), before);
  assert.equal(store.named(scope, 'Deferred release'), undefined);
  assert.equal(store.bound(scope, 'fixture/repo/pull/75'), undefined);
  for (let i = 1; i < 7; i++) h.interactions.receive(h.actor('/matter-new Project' + i + ' 发版'));
  const overflow = h.actor('确认发版 https://github.com/fixture/repo/pull/75');
  assert.equal(h.interactions.receive(overflow).status, 'matter-choice');
  h.interactions.receive(h.actor('/matter-bind https://github.com/fixture/repo/pull/75'));
  const routed = h.interactions.receive(overflow);
  assert.equal(routed.status, 'matter-choice');
  assert.equal(h.admission.store.requestForMessage(overflow), undefined);
  assert.ok('request' in h.interactions.receive(h.actor(overflow.text)), 'only the fresh message uses the new binding');
});

test('a committed matter creation produces its original card after a transport write failure and restart', async t => {
  const h = setup(t);
  const message = h.actor('/matter-new 退款调查');
  const transport = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'));
  try {
    transport.exec(`CREATE TRIGGER fail_card BEFORE INSERT ON outbox WHEN NEW.matter_card IS NOT NULL
      BEGIN SELECT RAISE(ABORT,'fixture transport failure'); END;`);
    assert.throws(() => h.interactions.receive(message), /fixture transport failure/);
    const scope = { owner: ownerKey(message), project: h.admission.project };
    const original = h.admission.store.matters.named(scope, '退款调查')!;
    assert.ok(original);
    assert.equal(h.admission.store.matters.unprojectedNotices().length, 1);
    transport.exec('DROP TRIGGER fail_card');
    h.interactions.receive(h.actor('/matter-new Solura 发版'));
    const later = h.admission.store.matters.focus(scope);
    await h.restart();
    await drain(h);
    const messages = h.sent.filter(m => m.options?.replyTo === message.id);
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.options?.matterCard?.anchor, original.id);
    assert.equal(h.admission.store.matters.focus(scope), later);
    assert.equal(h.admission.store.matters.unprojectedNotices().length, 0);
  } finally { transport.close(); }
});

test('matter card delivery retains its idempotency key until the platform ID and outbox settlement commit', async t => {
  const h = setup(t);
  const sends: string[] = [];
  let missing = true;
  h.setSend(async (_chat, _text, id) => {
    sends.push(id);
    return missing ? undefined : 'platform-id';
  });
  const transport = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'));
  const pending = () => transport.prepare('SELECT id FROM outbox WHERE matter_card IS NOT NULL').get() as { id: string } | undefined;
  try {
    h.interactions.receive(h.actor('/matter-new 退款调查'));
    await h.interactions.flush();
    const first = pending()?.id;
    assert.ok(first);
    assert.deepEqual(sends, [first]);
    missing = false;
    transport.exec(`CREATE TRIGGER fail_binding BEFORE UPDATE OF message ON matter_cards
      BEGIN SELECT RAISE(ABORT,'fixture bind failure'); END;`);
    transport.exec('UPDATE outbox SET next=0');
    await h.interactions.flush();
    assert.equal(pending()?.id, first);
    assert.equal((transport.prepare('SELECT message FROM matter_cards').get() as { message: string | null }).message, null);
    transport.exec('DROP TRIGGER fail_binding');
    transport.exec('UPDATE outbox SET next=0');
    await h.restart();
    await h.interactions.flush();
    assert.deepEqual(sends, [first, first, first]);
    assert.equal(pending(), undefined);
    assert.equal((transport.prepare('SELECT message FROM matter_cards').get() as { message: string | null }).message, 'platform-id');
  } finally { transport.close(); }
});

test('an unresolved card reply is held while another matter is selected', async t => {
  const h = setup(t);
  const newB = h.actor('/matter-new Solura 发版');
  h.interactions.receive(newB); await drain(h);
  const b = h.sent.find(row => row.options?.replyTo === newB.id)!;
  const newA = h.actor('/matter-new 退款调查');
  const transport = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'));
  let acknowledge = false;
  try {
    h.setSend(async (chat, text, id, options) => {
      h.sent.push({ chat, text, id, options });
      return options?.replyTo === newA.id ? acknowledge ? 'visible-a-card' : undefined : 'delivered-' + id;
    });
    h.interactions.receive(newA); await h.interactions.flush();
    assert.equal(h.interactions.matterAction({ id: b.options!.matterCard!.id, event: randomUUID(), tenant: b.options!.matterCard!.tenant,
      user: b.options!.matterCard!.user, chat: b.chat, message: 'delivered-' + b.id, choice: b.options!.matterCard!.anchor! }), 'accepted');
    const unclear = h.actor('补充：检查发布记录', { parentId: 'visible-a-card' });
    assert.equal(h.interactions.receive(unclear).status, 'matter-choice');
    const rejected = h.actor('补充：先检查发布入口', { parentId: 'visible-a-card' });
    // Also preserve a legacy refusal that was only recorded in the transport ledger.
    assert.equal(h.interactions.transport.state.remember(rejected), true);
    assert.equal(h.admission.store.requestForMessage(unclear), undefined);
    acknowledge = true;
    transport.exec('UPDATE outbox SET next=0');
    await drain(h);
    assert.equal(h.interactions.receive(unclear).status, 'matter-choice');
    assert.equal(h.admission.store.requestForMessage(unclear), undefined);
    assert.equal(h.interactions.receive(rejected).status, 'duplicate');
    assert.equal(h.admission.store.requestForMessage(rejected), undefined);
    const fresh = h.interactions.receive(h.actor('补充：检查发布入口', { parentId: 'visible-a-card' }));
    assert.ok('request' in fresh);
    assert.equal(fresh.request.conversation,
      h.admission.store.matters.named({ owner: ownerKey(newA), project: h.admission.project }, '退款调查')!.id);
  } finally { transport.close(); }
});

test('a late parent cannot convert a held or refused reply into a quoted-task supplement', async t => {
  for (const number of [2, 7]) {
    const h = setup(t);
    for (let i = 1; i <= number; i++) h.interactions.receive(h.actor('/matter-new Project' + i + ' 发版'));
    const parent = h.actor('Project1 发版：检查发布内容');
    const early = h.actor('确认发版', { parentId: parent.id });
    assert.equal(h.interactions.receive(early).status, 'matter-choice');
    const scope = { owner: ownerKey(early), project: h.admission.project };
    const saved = number === 2 ? h.admission.store.matters.held(early, scope.project) : h.admission.store.matters.notice(early);
    assert.ok(saved);
    const admitted = h.interactions.receive(parent);
    assert.ok('request' in admitted);
    await h.restart();
    assert.equal(h.interactions.receive(early).status, 'matter-choice');
    assert.equal(h.admission.store.requestForMessage(early), undefined);
    assert.equal(h.admission.store.taskReply(JSON.stringify([early.tenant, early.id])), undefined);
    assert.equal(h.admission.store.request(admitted.request.id)?.input, '检查发布内容');
  }
});

test('an exact matter address can use a project alias as its name without changing the canonical project', async t => {
  const h = setup(t, undefined, undefined, ['backend', 'other']);
  const newMatter = h.actor('/matter-new backend');
  h.interactions.receive(newMatter);
  const original = h.actor('backend: check release');
  const routed = h.interactions.receive(original);
  assert.ok('request' in routed);
  assert.equal(routed.request.input, 'check release');
  assert.equal(routed.request.conversation,
    h.admission.store.matters.named({ owner: ownerKey(newMatter), project: h.admission.project }, 'backend')!.id);
  assert.equal(routed.request.project, h.admission.project);
  const duplicate = h.interactions.receive(original);
  assert.equal(duplicate.status, 'duplicate');
  assert.ok('request' in duplicate);
  assert.equal(duplicate.request.id, routed.request.id);
  assert.equal(h.admission.store.retained(original), false);
  h.interactions.receive(h.actor('/matter-new Solura Release'));
  h.interactions.receive(h.actor('/matter-new Backend Release'));
  const refused = h.actor('other: check release');
  assert.deepEqual(h.interactions.receive(refused), { status: 'rejected', reason: 'outside_pilot' });
  assert.equal(h.admission.store.retained(refused), true);
  assert.equal(h.admission.store.matters.held(refused, h.admission.project), undefined);
  assert.equal(h.admission.store.matters.notice(refused), undefined);
  await drain(h);
  assert.equal(h.sent.some(row => row.options?.replyTo === refused.id), false);
  h.interactions.receive(h.actor('/matter-new other'));
  assert.equal(h.interactions.receive(refused).status, 'ignored');
  assert.equal(h.admission.store.requestForMessage(refused), undefined);
  assert.equal(h.admission.store.requests().length, 1);
  assert.ok('request' in h.interactions.receive(h.actor(refused.text)));

  const lostProjection = h.actor('backend: read CI');
  const transport = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'));
  try {
    transport.exec(`CREATE TRIGGER fail_task_projection BEFORE INSERT ON projected_tasks
      BEGIN SELECT RAISE(ABORT,'fixture task projection failure'); END;`);
    assert.throws(() => h.interactions.receive(lostProjection), /fixture task projection failure/);
    const admitted = h.admission.store.requestForMessage(lostProjection)!;
    assert.equal(admitted.conversation, routed.request.conversation);
    transport.exec('DROP TRIGGER fail_task_projection');
    const repaired = h.interactions.receive(lostProjection);
    assert.ok('request' in repaired && repaired.status === 'duplicate');
    assert.equal(repaired.request.id, admitted.id);
    assert.equal(h.admission.store.retained(lostProjection), false);
    assert.ok(transport.prepare('SELECT 1 FROM projected_tasks WHERE execution=?').get(admitted.execution));
  } finally { transport.close(); }
});

test('a referenced matter card and a conflicting exact address require a confirmed choice', async t => {
  const h = setup(t);
  const a = h.actor('/matter-new 退款调查'), b = h.actor('/matter-new Solura 发版');
  h.interactions.receive(a);
  h.interactions.receive(b);
  h.interactions.receive(h.actor('/matter-bind https://github.com/fixture/release/pull/17'));
  await drain(h);
  const cardA = h.sent.find(item => item.options?.replyTo === a.id)!;
  const cardB = h.sent.find(item => item.options?.replyTo === b.id)!;
  const parentId = 'delivered-' + cardA.id;
  const conflicting = h.actor('Solura 发版：再查发布结果', { parentId });
  const conflictingLink = h.actor('再查 https://github.com/fixture/release/pull/17', { parentId });
  assert.equal(h.interactions.receive(conflicting).status, 'matter-choice');
  assert.equal(h.interactions.receive(conflictingLink).status, 'matter-choice');
  assert.equal(h.admission.store.requests().length, 0);
  await drain(h);
  const clarification = h.sent.find(item => item.options?.replyTo === conflicting.id)!;
  const selected = cardB.options!.matterCard!.anchor!;
  const view = clarification.options!.matterCard!;
  assert.deepEqual(view.choices.map(c => c.id).sort(), [cardA.options!.matterCard!.anchor, selected].sort());
  assert.equal(h.interactions.matterAction({ id: view.id, event: randomUUID(), chat: view.chat,
    user: view.user, tenant: view.tenant, message: 'delivered-' + clarification.id, choice: selected }), 'accepted');
  const task = h.admission.store.requestForMessage(conflicting);
  assert.equal(task?.conversation, selected);
  assert.equal(task?.input, '再查发布结果');
  assert.equal(h.admission.store.requestForMessage(conflictingLink), undefined);
});

test('an unaddressed natural restriction steers the actual active task after a matter switch', async t => {
  const h = setup(t);
  h.interactions.receive(h.actor('/matter-new Release'));
  const active = await h.launch();
  h.interactions.receive(h.actor('/matter-new Follow-up'));
  const text = h.actor('只看日志');
  assert.equal(h.interactions.receive(text).status, 'control');
  await drain(h);
  const steers = h.codex.calls.filter(call => call.method === 'turn/steer');
  assert.equal(steers.length, 1);
  assert.equal(steers[0]?.params.threadId, active.thread);
  assert.equal(steers[0]?.params.expectedTurnId, active.turn);
  assert.equal(h.interactions.receive(text).status, 'duplicate');
  assert.equal(h.admission.store.requests().length, 1);
  h.codex.complete(active.thread, active.turn);
  await active.running;
});

test('explicit steering in a named private chat requires the quoted running task', async t => {
  const h = setup(t);
  const matter = h.actor('/matter-new Refund investigation');
  h.interactions.receive(matter);
  h.interactions.receive(h.actor('/matter-new Release'));
  await drain(h);
  const active = await h.launch();
  const card = h.sent.find(item => item.options?.replyTo === matter.id)!;
  assert.ok(card.options?.matterCard);
  for (const parentId of ['delivered-' + card.id, 'unconfirmed-parent']) {
    const control = h.actor('/steer 先不要发布', { parentId });
    assert.equal(h.interactions.receive(control).status, 'rejected');
    assert.equal(h.admission.store.control(control), undefined);
  }
  await drain(h);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/steer').length, 0);
  const exact = h.actor('/steer 先查日志', { parentId: active.message.id });
  assert.equal(h.interactions.receive(exact).status, 'control');
  await drain(h);
  const steers = h.codex.calls.filter(call => call.method === 'turn/steer');
  assert.equal(steers.length, 1);
  assert.equal(steers[0]?.params.threadId, active.thread);
  assert.equal(steers[0]?.params.expectedTurnId, active.turn);
  h.codex.complete(active.thread, active.turn);
  await active.running;
});

test('refund milestones retain one private matter across failed projection acknowledgement and resume its native thread', async t => {
  const h = setup(t);
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/sls-refund-replay.json', import.meta.url), 'utf8'));
  const config = parseObserverConfig(fixture.source, 'replay');
  const directory = join(h.config.stateDirectory, 'sls-refund');
  let observer = new RefundObserver(directory, config.binding);
  t.after(() => observer.close());
  function apply(index: number) {
    const frame = fixture.frames[index];
    observer.acceptWindow(frame.from, frame.to, readEvaluations(frame.evaluations, config.binding), frame.now);
    const sample = observer.nextSample(frame.now);
    if (sample) observer.observe(sample, frame.now, readEvidence(frame.evidence));
  }
  function project() { projectRefundNotices(observer, h.admission, h.interactions.transport.state); }

  apply(0);
  for (const actor of [
    h.actor('/status', { chatType: 'group' }),
    h.actor('/status', { user: 'ou_other' }),
    h.actor('/status', { chat: 'different-private-chat' }),
  ]) {
    h.admission.confirmOwnerPrivateChat(actor);
    project();
    assert.equal(h.interactions.transport.state.drainStatus().outbox, 0);
  }
  assert.equal(h.admission.store.matters.list({ owner: ownerKey(h.actor('')), project: h.admission.project }, 1).length, 0);
  h.admission.confirmOwnerPrivateChat(h.actor('/status'));
  const loseAck = t.mock.method(observer, 'noticeProjected', () => { throw Error('lost projection acknowledgement'); });
  assert.throws(project, /lost projection acknowledgement/);
  loseAck.mock.restore();
  observer.close();
  observer = new RefundObserver(directory, config.binding);
  await h.restart();
  project();
  await drain(h);
  const cards = () => h.sent.filter(item => item.options?.matterCard?.source === 'sls-refund');
  assert.equal(cards().length, 1);
  const first = cards()[0]!;
  const matter = first.options!.matterCard!.anchor!;
  assert.equal(first.chat, h.admission.scope.chat);
  assert.equal(first.options?.replyTo, undefined);
  assert.match(first.text, /微信支付 · 待处理 1/);
  assert.doesNotMatch(first.text, /run_id|backlog-fixture/);
  assert.equal(h.admission.store.requests().length, 0);
  assert.equal(h.codex.calls.length, 0);
  const scope = { owner: ownerKey(h.actor('')), project: h.admission.project };
  assert.equal(h.admission.store.matters.focus(scope), undefined);
  const ordinary = h.interactions.receive(h.actor('Check local setup', { parentId: 'unrelated-message' }));
  assert.ok('request' in ordinary);
  assert.notEqual(ordinary.request.conversation, matter);

  assert.equal(h.interactions.receive(h.actor('Explain', { user: 'ou_other', parentId: 'delivered-' + first.id })).status, 'ignored');
  const reply = h.interactions.receive(h.actor('Explain the observed backlog', { parentId: 'delivered-' + first.id }));
  assert.ok('request' in reply);
  assert.equal(reply.request.conversation, matter);
  assert.match(reply.request.input, /历史 SLS 只读观测/);
  assert.match(reply.request.input, /微信支付 · 待处理 1/);
  const firstGrant = h.admission.store.reserve(reply.request.id, 81);
  assert.equal(firstGrant.kind, 'start');
  if (firstGrant.kind !== 'start') throw Error('Expected incident turn');
  const running = h.native.run(firstGrant.permit);
  await until(() => h.codex.calls.some(call => call.method === 'turn/start'));
  const thread = String(h.codex.calls.find(call => call.method === 'turn/start')!.params.threadId);
  assert.equal(h.interactions.receive(h.actor('/steer apply elsewhere', { parentId: 'delivered-' + first.id })).status, 'rejected');
  assert.equal(h.interactions.receive(h.actor('/steer focus the report', { parentId: 'unrelated-message' })).status, 'control');
  fixture.frames.slice(1).forEach((_frame: unknown, index: number) => apply(index + 1));
  project();
  let interactedBeforeAcknowledgement = false;
  h.setSend(async (chat, text, id, options) => {
    h.sent.push({ chat, text, id, options });
    const message = 'delivered-' + id;
    if (options?.matterCard?.source === 'sls-refund') {
      options.prepareRefundDeliveryAttempt?.();
      options.recordRefundDeliveryDispatch?.();
      interactedBeforeAcknowledgement = true;
      assert.equal(h.interactions.receive(h.actor('Could you explain?', { parentId: message })).status, 'matter-choice');
      assert.equal(h.interactions.receive(h.actor('/steer check recovery', { parentId: message })).status, 'rejected');
    }
    return message;
  });
  await drain(h);
  assert.ok(interactedBeforeAcknowledgement);
  h.codex.complete(thread, 'turn-2');
  await running;
  assert.equal(cards().length, 2);
  assert.match(cards()[1]!.options!.matterCard!.title, /观测确认恢复/);
  assert.equal(cards()[1]!.options!.matterCard!.anchor, matter);
  assert.equal(h.admission.store.requests().length, 2);
  await h.restart();
  const followup = h.interactions.receive(h.actor('Summarize the recovery', { parentId: 'delivered-' + cards()[1]!.id }));
  assert.ok('request' in followup);
  assert.equal(followup.request.conversation, matter);
  const nextGrant = h.admission.store.reserve(followup.request.id, 82);
  assert.equal(nextGrant.kind, 'start');
  if (nextGrant.kind !== 'start') throw Error('Expected incident follow-up turn');
  const resumed = h.native.run(nextGrant.permit);
  await until(() => h.codex.calls.filter(call => call.method === 'turn/start').length === 2);
  assert.equal(h.codex.calls.find(call => call.method === 'thread/resume')?.params.threadId, thread);
  await h.native.stop();
  await resumed;
});

test('the owner-private refund card displays a persisted diagnosis beside the original handoff status', async t => {
  const h = setup(t);
  const config = parseObserverConfig({ region: 'fixture', project: 'fixture', rule: 'refund', start: 100 }, 'replay');
  const directory = join(h.config.stateDirectory, 'sls-refund');
  const initial = new RefundObserver(directory, config.binding);
  try {
    initial.acceptWindow(100, 1006, [{ id: 'fire', at: 110, status: 'firing' }], 1006);
    initial.acceptWindow(1006, 1900, [{ id: 'quiet', at: 1899, status: 'inactive' }], 2000);
    const sample = initial.nextSample(2000)!;
    const row = { at: 1898, channel: 'alipay' as const, pending: 0, queryable: 0, missing: 0, oldestSeconds: 0 };
    assert.ok(initial.observe(sample, 2000, { backlog: [row], backlogRun: 'private-batch-reference',
      backlogSupplement: { status: 'matched', channel: 'wechat_pay', through: 1915,
        row: { ...row, at: 1904, channel: 'wechat_pay', pending: 1, queryable: 1, oldestSeconds: 1800 } } }));
  } finally { initial.close(); }

  const reopened = new RefundObserver(directory, config.binding);
  t.after(() => reopened.close());
  h.admission.confirmOwnerPrivateChat(h.actor('/status'));
  projectRefundNotices(reopened, h.admission, h.interactions.transport.state);
  await drain(h);
  const delivered = h.sent.filter(message => message.options?.matterCard?.source === 'sls-refund');
  assert.equal(delivered.length, 1);
  const [notice] = delivered;
  assert.equal(notice!.chat, h.admission.scope.chat);
  assert.match(notice!.options!.matterCard!.title, /需人工核对/);
  const summary = notice!.options!.matterCard!.refund!.summary;
  assert.match(summary, /本轮恢复证据不足[\s\S]*支付宝待处理 0 · 微信支付待处理 1/);
  assert.match(summary, /样本时间 1970-01-01T00:31:38Z 至 1970-01-01T00:31:44Z\n样本含诊断补读。/);
  assert.match(notice!.text, /诊断补读 · 微信支付/);
  assert.match(notice!.text, /支付宝 · 待处理 0/);
  assert.match(notice!.text, /微信支付 · 待处理 1/);
  assert.match(notice!.text, /恢复判定仍使用原截止点内的证据/);
  assert.doesNotMatch(notice!.text, /private-batch-reference/);
  assert.equal(h.admission.store.requests().length, 0);
  assert.equal(h.codex.calls.length, 0);
});

test('long refund evidence remains deliverable, expandable and linked to the original matter', async t => {
  const h = setup(t);
  const config = parseObserverConfig({ region: 'fixture', project: 'fixture', rule: 'refund', start: 100 }, 'replay');
  const observer = new RefundObserver(join(h.config.stateDirectory, 'sls-refund'), config.binding);
  t.after(() => observer.close());
  observer.acceptWindow(100, 1006, [{ id: 'fire', at: 110, status: 'firing' }], 1006);
  observer.acceptWindow(1006, 1900, [{ id: 'quiet', at: 1899, status: 'inactive' }], 2000);
  const max = Number.MAX_SAFE_INTEGER;
  const half = Math.floor(max / 2);
  const backlog = (channel: 'alipay' | 'wechat_pay', at: number, issue: boolean) => ({
    channel, at, pending: max, queryable: issue ? half : max, missing: issue ? max - half : 0, oldestSeconds: issue ? max : 899,
  });
  const primary = backlog('alipay', 1899, true);
  const recovery = { at: 1899, outcome: 'completed' as const, queryErrors: 0, deferred: 0 };
  assert.ok(observer.observe(observer.nextSample(2000)!, 2000, {
    backlog: [primary], backlogRun: 'chosen', recovery, recoveryRun: 'latest',
    backlogBatches: { chosen: { alipay: primary }, older: { wechat_pay: backlog('wechat_pay', 1896, true) },
      recent: { wechat_pay: backlog('wechat_pay', 1898, false) } },
    recoveryBatches: { latest: recovery, older: { at: 1897, outcome: 'overlap_skipped', queryErrors: max, deferred: max,
      queryErrorsByChannel: { wechat_pay: half, alipay: max - half } } },
    backlogSupplement: { status: 'matched', channel: 'wechat_pay', through: 1915, row: backlog('wechat_pay', 1904, true) },
  }));
  h.admission.confirmOwnerPrivateChat(h.actor('/status'));
  projectRefundNotices(observer, h.admission, h.interactions.transport.state);
  await drain(h);
  const delivered = h.sent.find(row => row.options?.matterCard?.source === 'sls-refund');
  assert.ok(delivered);
  const presentation = delivered.options!.matterCard!;
  assert.equal(presentation.text, presentation.refund!.summary);
  assert.ok(presentation.refund!.evidence!.length > 1000);
  assert.match(JSON.stringify(matterCard(presentation)), /恢复判定仍使用原截止点内的证据/);
  const followup = h.interactions.receive(h.actor('解释这条观察', { parentId: 'delivered-' + delivered.id }));
  assert.ok('request' in followup);
  assert.equal(followup.request.conversation, presentation.anchor);
  assert.match(followup.request.input, /恢复判定仍使用原截止点内的证据/);
});

test('a healthy refund observation keeps old faults and the actual assessed batch in the evidence', async t => {
  const h = setup(t);
  const config = parseObserverConfig({ region: 'fixture', project: 'fixture', rule: 'refund', start: 100 }, 'replay');
  const observer = new RefundObserver(join(h.config.stateDirectory, 'sls-refund'), config.binding);
  t.after(() => observer.close());
  observer.acceptWindow(100, 160, [{ id: 'fire', at: 150, status: 'firing' }], 161);
  const row = (at: number, entry: Record<string, unknown>) => ({ __time__: String(at),
    content: JSON.stringify({ ...entry, scope: 'managed:local_product_order:native_case_refunds' }) });
  const backlog = (at: number, run: string, channel: string, pending: number, oldestSeconds: number, missing = 0) =>
    row(at, { event: 'merchant_refund_backlog', outcome: 'completed', run_id: run, channel, pending, queryable: pending - missing,
      missing_channel_identity: missing, oldest_age_seconds: oldestSeconds });
  const data = [
    backlog(152, 'older-fault', 'wechat_pay', 1, 961),
    backlog(155, 'assessment-batch', 'wechat_pay', 0, 0),
    backlog(157, 'independently-verified', 'wechat_pay', 1, 2, 1),
    backlog(158, 'assessment-batch', 'alipay', 0, 0),
    row(159, { event: 'merchant_refund_recovery', run_id: 'recovery', outcome: 'completed', query_errors: 0, deferred: 0 }),
  ];
  observer.observe(observer.nextSample(161)!, 161, readEvidence({ meta: { count: data.length, progress: 'Complete', isAccurate: true }, data }));
  assert.equal(observer.report().incident?.observations[0]?.state, 'healthy');
  h.admission.confirmOwnerPrivateChat(h.actor('/status'));
  projectRefundNotices(observer, h.admission, h.interactions.transport.state);
  await drain(h);
  const delivery = h.sent.find(row => row.options?.matterCard?.source === 'sls-refund');
  assert.ok(delivery);
  assert.match(delivery.options!.matterCard!.refund!.summary, /微信支付待处理 1 · 支付宝待处理 0/);
  assert.match(delivery.options!.matterCard!.refund!.summary, /样本时间 1970-01-01T00:02:37Z 至 1970-01-01T00:02:39Z\n本轮观测开始 1970-01-01T00:02:41Z/);
  assert.match(delivery.text, /已观测到以下异常。\n.*00:02:32Z · 微信支付 · 待处理 1.*最久 961 秒/);
  assert.match(delivery.text, /00:02:37Z · 微信支付 · 待处理 1.*缺渠道身份 1/);
  assert.match(delivery.text, /监控判定使用的样本。\n.*00:02:35Z · 微信支付 · 待处理 0 ·/);
  const quote = h.interactions.receive(h.actor('解释两条异常', { parentId: 'delivered-' + delivery.id }));
  assert.ok('request' in quote);
  assert.match(quote.request.input, /最久 961 秒[\s\S]*缺渠道身份 1/);
});

test('repeated refund firings retain a dated diagnostic in the existing owner-private matter', async t => {
  for (const scenario of ['current diagnosis', 'failed final read', 'healthy final sample without closure']) await t.test(scenario, async t => {
    const lostFinalRead = scenario === 'failed final read';
    const healthyFinal = scenario === 'healthy final sample without closure';
    const h = setup(t);
    const config = parseObserverConfig({ region: 'fixture', project: 'fixture', rule: 'refund', start: 100 }, 'replay');
    const directory = join(h.config.stateDirectory, 'sls-refund');
    let observer = new RefundObserver(directory, config.binding);
    t.after(() => observer.close());
    const project = () => projectRefundNotices(observer, h.admission, h.interactions.transport.state);
    const notices = () => h.sent.filter(message => message.options?.matterCard?.source === 'sls-refund');
    h.admission.confirmOwnerPrivateChat(h.actor('/status'));

    observer.acceptWindow(100, 180, [{ id: 'first', at: 120, status: 'firing' }], 180);
    const row = (at: number, entry: Record<string, unknown>) => ({
      __time__: String(at),
      content: JSON.stringify({ ...entry, scope: 'managed:local_product_order:native_case_refunds' }),
    });
    const read = (data: ReturnType<typeof row>[]) =>
      readEvidence({ data, meta: { count: data.length, progress: 'Complete', isAccurate: true } });
    const healthy = (at: number, run: string) => [
      ...['wechat_pay', 'alipay'].map(channel => row(at, {
        event: 'merchant_refund_backlog', run_id: run + '-backlog', channel, outcome: 'completed',
        pending: 0, queryable: 0, missing_channel_identity: 0, oldest_age_seconds: 0,
      })),
      row(at + 1, { event: 'merchant_refund_recovery', run_id: run + '-recovery', outcome: 'completed',
        query_errors: 0, deferred: 0 }),
    ];
    const initial = [
      ...['wechat_pay', 'alipay'].map(channel => row(170, { event: 'merchant_refund_backlog', run_id: 'private-first-backlog',
        channel, outcome: 'completed', pending: Number(channel === 'wechat_pay'), queryable: Number(channel === 'wechat_pay'),
        missing_channel_identity: 0, oldest_age_seconds: channel === 'wechat_pay' ? 1800 : 0 })),
      row(171, { event: 'merchant_refund_recovery', run_id: 'private-first-recovery', outcome: 'completed',
        query_errors: 0, deferred: 0 }),
    ];
    assert.ok(observer.observe(observer.nextSample(180)!, 180, read(initial)));
    project();
    await drain(h);
    const original = notices()[0]?.options?.matterCard?.anchor;
    assert.ok(original);
    const [faultDetails, currentDetails] = notices()[0]!.text.split('本轮最新可用样本。');
    assert.match(faultDetails!, /00:02:50Z · 微信支付 · 待处理 1/);
    assert.doesNotMatch(faultDetails!, /支付宝|恢复 Job · 完成/);
    assert.match(currentDetails!, /支付宝 · 待处理 0/);

    const data = [
      row(1041, { event: 'merchant_refund_backlog', run_id: 'private-backlog', channel: 'wechat_pay',
        outcome: 'completed', pending: 1, queryable: 1, missing_channel_identity: 0, oldest_age_seconds: 1800 }),
      row(1042, { event: 'merchant_refund_recovery', run_id: 'private-recovery', outcome: 'degraded',
        query_errors: 1, deferred: 0, query_errors_by_channel: { wechat_pay: { signature_error: 1 } } }),
    ];
    if (healthyFinal) {
      data.push(...healthy(1084, 'final'));
    } else {
      data.push(row(1041, { event: 'merchant_refund_backlog', run_id: 'invalid-sibling-backlog', channel: 'wechat_pay',
        outcome: 'completed', pending: 0, queryable: 1, missing_channel_identity: 0, oldest_age_seconds: 0 }));
    }
    const evidence = read(data);
    if (lostFinalRead || healthyFinal) assert.ok(observer.observe(observer.nextSample(1045)!, 1045,
      healthyFinal ? read(healthy(1043, 'initial-followup')) : evidence));
    observer.acceptWindow(180, 1090, [{ id: 'repeat', at: 1080, status: 'firing' }], 1100);
    const final = lostFinalRead ? { backlog: [], unavailable: 'source-query-failed' as const } : evidence;
    assert.ok(observer.observe(observer.nextSample(1100)!, 1100, final));

    observer.close();
    observer = new RefundObserver(directory, config.binding);
    assert.equal(observer.report().incident?.state, 'needs-attention');
    assert.equal(observer.report().incident?.observations.at(-1)?.state, healthyFinal ? 'healthy' : 'unavailable');
    project();
    project();
    await drain(h);
    const [first, followup] = notices();
    assert.equal(notices().length, 2);
    assert.equal(first!.options!.matterCard!.anchor, original);
    assert.equal(followup!.options!.matterCard!.anchor, original);
    if (lostFinalRead) {
      assert.match(followup!.text, /诊断查询失败/);
      assert.doesNotMatch(followup!.text, /00:17:21Z|00:17:22Z/);
    } else {
      assert.match(followup!.text, /00:17:21Z · 微信支付 · 待处理 1/);
      if (healthyFinal) {
        const summary = followup!.options!.matterCard!.refund!.summary;
        assert.match(summary, /微信支付待处理 0 · 支付宝待处理 0/);
        assert.match(summary, /恢复 Job · 完成 · 查询错误 0/);
        assert.doesNotMatch(summary, /降级|查询错误 1/);
      }
      assert.match(followup!.text, /00:17:22Z · 恢复 Job · 降级 · 查询错误 1（微信支付 1）/);
    }
    assert.match(followup!.text, /当前证据未能确认恢复/);
    assert.doesNotMatch(followup!.text, /private-recovery|private-backlog|signature_error/);
    assert.equal(h.admission.store.requests().length, 0);
    assert.equal(h.codex.calls.length, 0);
  });
});

function mockRefundHttp(t: TestContext, sdk: Feishu, endpoints: {
  reply?: (input: { path: { message_id: string }; data: { content: string; uuid: string } }) => Promise<unknown>;
  create?: (input: { data: { content: string; uuid: string; receive_id: string; msg_type: string } }) => Promise<unknown>;
}, authenticate = async () => 'fixture-token') {
  const client = Reflect.get(sdk, 'client') as Client;
  t.mock.method(client.tokenManager, 'getTenantAccessToken', authenticate);
  t.mock.method(defaultHttpInstance, 'request', async (request: {
    url: string;
    data: { content: string; uuid: string; receive_id: string; msg_type: string };
  }) => {
    const reply = /\/messages\/([^/]+)\/reply$/.exec(request.url);
    if (reply && endpoints.reply) return endpoints.reply({ path: { message_id: reply[1]! }, data: request.data });
    if (request.url.endsWith('/messages') && endpoints.create) return endpoints.create({ data: request.data });
    throw new Error('Unexpected Feishu request');
  });
}

test('a confirmed refund card schedules one read and delivers one same-matter result across restarts', async t => {
  const h = setup(t);
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/sls-refund-replay.json', import.meta.url), 'utf8'));
  const frame = fixture.frames[0];
  const config = parseObserverConfig(fixture.source, 'replay');
  const directory = join(h.config.stateDirectory, 'sls-refund');
  const due = frame.now + 300;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: frame.now * 1000 });
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  const reads: [number, number][] = [];
  let finishRead = () => {};
  const read: typeof readRefundEvidence = (source, from, through) => readRefundEvidence(source, from, through,
    async (_config, kind, start, end) => {
      assert.equal(kind, 'evidence');
      reads.push([start, end]);
      await new Promise<void>(resolve => { finishRead = resolve; });
      const evidence = fixture.frames[2].evidence;
      return JSON.stringify({ ...evidence, data: evidence.data.map((row: { __time__: string }) => ({ ...row, __time__: String(end - 1) })) });
    });
  let observer = new RefundObserver(directory, config.binding);
  let automaticCycles = 0;
  const managed = () => new ManagedRefundObserver(observer, config, h.admission, h.interactions.transport.state, () => {},
    async () => { automaticCycles++; return true; }, undefined, read);
  let monitor = managed();
  t.after(() => { finishRead(); return monitor.close(); });
  observer.acceptWindow(frame.from, frame.to, readEvaluations(frame.evaluations, config.binding), frame.now);
  observer.observe(observer.nextSample(frame.now)!, frame.now, readEvidence(frame.evidence));
  const before = observer.report();
  h.admission.confirmOwnerPrivateChat(h.actor('/status'));
  projectRefundNotices(observer, h.admission, h.interactions.transport.state);
  await drain(h);
  const first = h.sent.find(delivery => delivery.options?.matterCard?.source === 'sls-refund')!;
  const notice = first.options!.matterCard!;
  assert.match(notice.refund!.summary, /微信支付待处理 1/);
  assert.match(notice.refund!.summary, /具体订单待定位/);
  assert.match(first.text, /最久 961 秒/);
  const elements = matterCard(notice).body.elements;
  assert.ok(elements.some(element => 'expanded' in element && element.expanded === false));
  const button = elements.flatMap(element => 'behaviors' in element ? element.behaviors : [])
    .find(behavior => behavior?.value.kind === 'refund_recheck');
  assert.ok(button);
  const parent = 'delivered-' + first.id;
  const raw = { schema: '2.0', app_id: 'fixture', event_id: 'request-recheck', tenant_key: notice.tenant,
    host: 'im_message', operator: { tenant_key: notice.tenant, open_id: notice.user },
    context: { open_chat_id: notice.chat, open_message_id: parent }, action: { tag: 'button', value: button.value } };
  const click = normalizeMatterClick(raw, 'fixture')!;
  assert.ok(click.recheck);
  assert.equal(normalizeMatterClick(raw, 'another-app'), undefined);
  assert.equal(monitor.scheduleRecheck({ ...click, user: 'ou_other' }), 'rejected');
  assert.equal(monitor.scheduleRecheck({ ...click, chat: 'other-chat' }), 'rejected');
  assert.equal(monitor.scheduleRecheck({ ...click, message: 'unconfirmed-card' }), 'rejected');
  assert.equal(monitor.scheduleRecheck({ ...click, choice: randomUUID() }), 'rejected');
  assert.equal(h.interactions.matterAction(click), 'rejected');
  h.admission.store.maintenance.quiesce();
  assert.equal(monitor.scheduleRecheck(click), 'rejected');
  h.admission.store.maintenance.resume();
  assert.equal(monitor.scheduleRecheck(click), 'accepted');
  assert.equal(monitor.scheduleRecheck({ ...click, event: 'second-press' }), 'duplicate');
  assert.equal(observer.nextRecheck(due - 1), undefined);
  assert.deepEqual(reads, []);
  await monitor.close();

  await h.restart(true);
  observer = new RefundObserver(directory, config.binding);
  monitor = managed();
  t.mock.timers.setTime(due * 1000);
  h.admission.store.maintenance.quiesce();
  monitor.start();
  await settle();
  assert.deepEqual(reads, []);
  h.admission.store.maintenance.resume();
  const lostAck = t.mock.method(observer, 'recheckProjected', () => { throw Error('lost projection acknowledgement'); });
  t.mock.method(console, 'error', () => {});
  t.mock.timers.tick(120_000);
  await settle();
  assert.deepEqual(reads, [[due - 180, due + 60]]);
  assert.equal(automaticCycles, 1);
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(automaticCycles, 2);
  assert.equal(reads.length, 1);
  finishRead();
  await settle();
  assert.equal(lostAck.mock.callCount(), 1);
  assert.equal(observer.pendingRechecks().length, 1);
  assert.deepEqual(observer.report(), before);
  await monitor.close();

  await h.restart(true);
  observer = new RefundObserver(directory, config.binding);
  monitor = managed();
  monitor.start();
  await settle();
  await drain(h);
  const results = h.sent.filter(delivery => delivery.options?.replyTo === parent);
  assert.equal(results.length, 1);
  assert.equal(reads.length, 1);
  assert.equal(observer.pendingRechecks().length, 0);
  const result = results[0]!;
  assert.equal(result.options!.matterCard!.anchor, notice.anchor);
  assert.equal(result.options!.matterCard!.refund!.recheck, undefined);
  assert.match(result.options!.matterCard!.refund!.summary, /微信支付待处理 0/);
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
  assert.ok(result.options!.matterCard!.refund!.summary.includes(
    '样本时间 ' + iso(due + 59) + '\n复查完成时间 ' + iso(due + 240)));
  assert.match(result.options!.matterCard!.refund!.summary, /对应告警首发/);
  assert.match(result.text, /聚合样本未见监控异常/);
  assert.ok(result.text.includes('日志取证窗口 ' + iso(due - 180) + ' 至 ' + iso(due + 60)));
  assert.match(result.text, /事件状态沿用自动观测结论/);
  assert.doesNotMatch(result.text, /fixture-inspection|run_id/);
  const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
  t.after(() => sdk.close());
  let chatFallback = '';
  mockRefundHttp(t, sdk, {
    reply: async (input: { path: { message_id: string }; data: { content: string } }) => {
      assert.equal(input.path.message_id, parent);
      assert.doesNotMatch(input.data.content, /原告警消息已撤回或删除/);
      return { code: 230011 };
    },
    create: async (input: { data: { receive_id: string; content: string } }) => {
      assert.equal(input.data.receive_id, result.chat);
      chatFallback = input.data.content;
      return { code: 0, data: { message_id: 'fallback-result' } };
    },
  });
  assert.equal(await sdk.send(result.chat, result.text, result.id,
    { replyTo: result.options?.replyTo, matterCard: result.options?.matterCard }), 'fallback-result');
  assert.match(chatFallback, /原告警消息已撤回或删除/);
  assert.match(chatFallback, /对应告警首发/);
  assert.match(chatFallback, /切到此事项/);
  assert.equal(h.admission.store.requests().length, 0);
  assert.equal(h.codex.calls.length, 0);
  assert.equal(monitor.scheduleRecheck(click), 'duplicate');
  const reply = h.interactions.receive(h.actor('解释这次复查', { parentId: 'delivered-' + result.id }));
  assert.ok('request' in reply);
  assert.equal(reply.request.conversation, notice.anchor);
  assert.match(reply.request.input, /日志取证窗口/);
});

test('a refund recheck retries the standalone fallback with the same identity after restart', async t => {
  const h = setup(t);
  const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
  t.after(() => sdk.close());
  t.mock.method(console, 'error', () => {});
  const attempts: string[] = [];
  let replies = 0;
  mockRefundHttp(t, sdk, {
    reply: async () => { replies++; return { code: 230011 }; },
    create: async (request: { data: { uuid: string; content: string } }) => {
      assert.match(request.data.content, /原告警消息已撤回或删除/);
      attempts.push(request.data.uuid);
      if (attempts.length === 1) throw Error('Unconfirmed standalone delivery');
      return { code: 0, data: { message_id: 'om_result' } };
    },
  });
  const anchor = randomUUID(), { tenant, operator: user, chat } = h.admission.scope;
  const state = h.interactions.transport.state;
  state.enqueueRefundMatter({ id: randomUUID(), tenant, user, chat, source: 'sls-refund', anchor, action: 'switch',
    title: '商家退款 · 复查结果', text: '测试样本', refund: { summary: '测试样本' }, choices: [{ id: anchor, label: '切到此事项' }] }, 'om_notice');
  await new Outbox(state, sdk).flush();
  assert.equal(state.drainStatus().outbox, 1);
  await h.restart(true);
  const database = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'));
  try { database.prepare('UPDATE outbox SET next=0').run(); } finally { database.close(); }
  const reopened = h.interactions.transport.state;
  await new Outbox(reopened, sdk).flush();
  assert.equal(replies, 1);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(reopened.drainStatus().outbox, 0);
  assert.equal(reopened.matterReference(h.actor('解读结果', { parentId: 'om_result' }))?.anchor, anchor);
});

test('the recheck worker drains overdue reservations in order while automatic observation is still reading', async t => {
  const h = setup(t);
  const now = Math.floor(Date.now() / 1000);
  const config = parseObserverConfig({ region: 'fixture', project: 'fixture', rule: 'refund', start: now - 600 }, 'replay');
  const directory = join(h.config.stateDirectory, 'sls-refund');
  const observer = new RefundObserver(directory, config.binding);
  h.admission.confirmOwnerPrivateChat(h.actor('/status'));
  observer.acceptWindow(now - 600, now - 120, [{ id: 'fire', at: now - 500, status: 'firing' }], now - 120);
  const notice = observer.pendingNotices()[0]!;
  const cards = [notice.card, randomUUID(), randomUUID()];
  const database = new DatabaseSync(join(directory, 'refund-observer.db'));
  try {
    const previousNotice = database.prepare('INSERT INTO incident_notices(incident,state,card,projected) VALUES (?,?,?,1)');
    previousNotice.run(notice.incident, 'needs-attention', cards[1]!);
    previousNotice.run(notice.incident, 'resolved', cards[2]!);
  } finally { database.close(); }
  const parents = ['om_open', 'om_attention', 'om_resolved'];
  cards.forEach((card, index) => assert.equal(observer.scheduleRecheck(card, notice.incident, parents[index]!, now - 3 + index), 'accepted'));
  let finishPoll: () => void = () => {};
  let reads = 0;
  const slowPoll = new Promise<boolean>(resolve => { finishPoll = () => resolve(false); });
  const monitor = new ManagedRefundObserver(observer, config, h.admission, h.interactions.transport.state, () => {},
    () => slowPoll, undefined, async () => { reads++; return { backlog: [] }; });
  try {
    monitor.start();
    await until(() => reads === 3);
    await drain(h);
    assert.deepEqual(h.sent.filter(row => row.options?.matterCard?.source === 'sls-refund').map(row => row.options?.replyTo), parents);
  } finally { finishPoll(); await monitor.close(); }
});

test('a restart before the first standalone request retains the route without inventing an earlier send', async t => {
  const h = setup(t);
  const state = h.interactions.transport.state;
  const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
  t.after(() => sdk.close());
  t.mock.method(console, 'error', () => {});
  const switchRoute = state.switchRefundReplyToStandalone.bind(state);
  t.mock.method(state, 'switchRefundReplyToStandalone', (id: string, providerCode: number) => {
    switchRoute(id, providerCode);
    throw Error('Process loss before standalone send');
  });
  let replies = 0, sends = 0;
  mockRefundHttp(t, sdk, {
    reply: async () => { replies++; return { code: 230011 }; },
    create: async () => { sends++; return { code: 230028 }; },
  });
  const anchor = randomUUID(), { tenant, operator: user, chat } = h.admission.scope;
  state.enqueueRefundMatter({ id: randomUUID(), tenant, user, chat, source: 'sls-refund', anchor, action: 'switch',
    title: '商家退款 · 复查结果', text: '测试样本', choices: [{ id: anchor, label: '切到此事项' }] }, 'om_notice');
  await new Outbox(state, sdk).flush();
  assert.equal(sends, 0);
  await h.restart(true);
  const database = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'));
  try {
    assert.equal(database.prepare('SELECT refund_delivery_error FROM matter_cards').get()?.refund_delivery_error, 230011);
    database.prepare('UPDATE outbox SET next=0').run();
    const reopened = h.interactions.transport.state;
    await new Outbox(reopened, sdk).flush();
    assert.equal(replies, 1);
    assert.equal(sends, 1);
    assert.equal(reopened.drainStatus().outbox, 0);
    const refusal = database.prepare('SELECT refund_delivery_error,refund_delivery_unconfirmed FROM matter_cards').get();
    assert.equal(refusal?.refund_delivery_error, 230028);
    assert.equal(refusal?.refund_delivery_unconfirmed, 0);
  } finally { database.close(); }
});

test('failed Feishu authentication before a recheck POST still allows a fallback when the source is recalled', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const h = setup(t);
  const state = h.interactions.transport.state;
  const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
  t.after(() => sdk.close());
  t.mock.method(console, 'error', () => {});
  let authenticated = false, replies = 0, sends = 0;
  mockRefundHttp(t, sdk, {
    reply: async () => { replies++; return { code: 230011 }; },
    create: async () => { sends++; return { code: 0, data: { message_id: 'om_result' } }; },
  }, async () => {
    if (!authenticated) throw new Error('Token unavailable before send');
    return 'fixture-token';
  });
  const anchor = randomUUID(), { tenant, operator: user, chat } = h.admission.scope;
  state.enqueueRefundMatter({ id: randomUUID(), tenant, user, chat, source: 'sls-refund', anchor, action: 'switch',
    title: '商家退款 · 复查结果', text: '测试样本', choices: [{ id: anchor, label: '切到此事项' }] }, 'om_notice');
  const outbox = new Outbox(state, sdk);
  await outbox.flush();
  assert.equal(replies, 0);
  assert.equal(state.refundReferenceUncertainty(h.actor('引用之前的消息', { parentId: 'om_other' })), undefined);
  authenticated = true;
  t.mock.timers.tick(3_600_000);
  await outbox.flush();
  assert.equal(replies, 1);
  assert.equal(sends, 1);
  assert.equal(state.matterReference(h.actor('解释复查', { parentId: 'om_result' }))?.anchor, anchor);
});

test('refund replies and standalone messages stop retrying an unconfirmed send after the deduplication window', async t => {
  for (const standalone of [false, true]) await t.test(standalone ? 'standalone' : 'reply', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const h = setup(t);
    const state = h.interactions.transport.state;
    const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
    t.after(() => sdk.close());
    t.mock.method(console, 'error', () => {});
    let replies = 0, sends = 0;
    mockRefundHttp(t, sdk, {
      reply: async () => { replies++; return { code: standalone ? 230011 : 0 }; },
      create: async () => { sends++; return { code: 0 }; },
    });
    const anchor = randomUUID(), { tenant, operator: user, chat } = h.admission.scope;
    state.enqueueRefundMatter({ id: randomUUID(), tenant, user, chat, source: 'sls-refund', anchor, action: 'switch',
      title: '商家退款 · 复查结果', text: '测试样本', choices: [{ id: anchor, label: '切到此事项' }] }, 'om_notice');
    await new Outbox(state, sdk).flush();
    const quote = h.actor('引用未知结果', { parentId: 'om_unconfirmed' });
    assert.equal(state.refundReferenceUncertainty(quote), 'pending');
    await h.restart(true);
    t.mock.timers.tick(3_600_000);
    const reopened = h.interactions.transport.state;
    await new Outbox(reopened, sdk).flush();
    assert.equal(replies, 1);
    assert.equal(sends, standalone ? 1 : 0);
    assert.equal(reopened.refundReferenceUncertainty(quote), 'settled');
    assert.equal(reopened.drainStatus().outbox, 0);
  });
});

test('a refund recheck reply in backoff leaves later Feishu messages deliverable', async t => {
  for (const code of [230001, 230002, 230017, 230020, 230028, 230099, 99991400, 99991401, 99991403, 230049, undefined]) await t.test(String(code ?? 'uncertain'), async t => {
    const h = setup(t);
    const state = h.interactions.transport.state;
    const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
    const parentId = 'om_other';
    const quote = h.actor('引用另一条消息', { parentId });
    t.after(() => sdk.close());
    t.mock.method(console, 'error', () => {});
    let attempts = 0;
    let providerCode = code;
    const sent: string[] = [];
    mockRefundHttp(t, sdk, {
      reply: async () => {
        attempts++;
        assert.equal(state.refundReferenceUncertainty(quote), 'pending');
        if (!providerCode) throw Error('Unconfirmed reply');
        return { code: providerCode };
      },
      create: async (input: { data: { content: string } }) => {
        sent.push(input.data.content);
        return { code: 0, data: { message_id: 'om_next' } };
      },
    });
    const anchor = randomUUID(), { tenant, operator: user, chat } = h.admission.scope;
    state.enqueueRefundMatter({ id: randomUUID(), tenant, user, chat, source: 'sls-refund', anchor, action: 'switch',
      title: '商家退款 · 复查结果', text: '测试样本', refund: { summary: '测试样本' }, choices: [{ id: anchor, label: '切到此事项' }] }, 'om_notice');
    assert.equal(state.refundReferenceUncertainty(quote), undefined);
    state.send(chat, '后续任务通知');
    const outbox = new Outbox(state, sdk);
    await outbox.flush();
    assert.equal(attempts, 1);
    assert.equal(state.refundReferenceUncertainty(quote), code === undefined || code === 230049 ? 'pending' : undefined);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /后续任务通知/);
    const permanentRefusal = [230001, 230002, 230028, 230099].includes(code ?? 0);
    assert.equal(state.drainStatus().outbox, permanentRefusal ? 0 : 1);
    if (permanentRefusal) {
      const database = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'), { readOnly: true });
      try {
        assert.equal(database.prepare('SELECT refund_delivery_error FROM matter_cards').get()?.refund_delivery_error, code);
      } finally { database.close(); }
    }
    if (code === undefined) {
      const database = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'));
      try { database.prepare('UPDATE outbox SET next=0').run(); } finally { database.close(); }
      providerCode = 230011;
      await outbox.flush();
      assert.equal(attempts, 2);
      assert.equal(state.refundReferenceUncertainty(quote), 'settled');
      state.remember(h.actor('之前的确认', { id: 'om_known_inbound' }));
      assert.equal(state.refundReferenceUncertainty(h.actor('引用已有消息', { parentId: 'om_known_inbound' })), undefined);
      state.send(chat, '选择事项', { matterCard: { id: randomUUID(), tenant, user, chat, action: 'switch',
        title: '选择当前事项', text: '选择事项', choices: [{ id: anchor, label: '切到此事项' }] } });
      state.delivered(state.pending()[0]!.id, 'om_matter_picker');
      assert.equal(state.refundReferenceUncertainty(h.actor('引用事项列表', { parentId: 'om_matter_picker' })), undefined);
      assert.equal(sent.length, 1);
      assert.equal(state.drainStatus().outbox, 0);
      assert.equal(h.interactions.receive(quote).status, 'matter-choice');
      assert.equal(h.admission.store.requestForMessage(quote), undefined);
      const active = await h.launch();
      const steer = h.actor('/steer 核对当前证据');
      assert.equal(h.interactions.receive(steer).status, 'control');
      assert.equal(h.interactions.receive(h.actor('/steer 保留原范围', { parentId: steer.id })).status, 'control');
      state.send(chat, '任务详情', { taskId: active.request.execution,
        taskView: { id: randomUUID(), execution: active.request.execution, tenant, user, chat, text: '任务详情' } });
      await drain(h);
      const detail = h.sent.find(row => row.options?.taskView?.execution === active.request.execution);
      assert.ok(detail);
      const taskQuote = h.interactions.receive(h.actor('请整理当前输出', { parentId: 'delivered-' + detail.id }));
      assert.ok('request' in taskQuote);
      await h.native.stop(); await active.running;
      h.interactions.receive(h.actor('/matter-new 样本核对'));
      const addressed = h.interactions.receive(h.actor('样本核对：统计已有证据', { parentId }));
      assert.ok('request' in addressed && addressed.status === 'accepted');
      assert.equal(addressed.request.input, '统计已有证据');
      const audit = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'), { readOnly: true });
      try {
        const refusal = audit.prepare('SELECT refund_delivery_error,refund_delivery_unconfirmed,message FROM matter_cards').get();
        assert.equal(refusal?.refund_delivery_error, 230011);
        assert.equal(refusal?.refund_delivery_unconfirmed, 1);
        assert.equal(refusal?.message, null);
      } finally { audit.close(); }
    }
  });
});

test('a refund alert refused for invalid content leaves later Feishu messages deliverable', async t => {
  const h = setup(t);
  const state = h.interactions.transport.state;
  const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
  t.after(() => sdk.close());
  t.mock.method(console, 'error', () => {});
  const calls: string[] = [];
  mockRefundHttp(t, sdk, { create: async ({ data }: { data: { msg_type: string } }) => {
    calls.push(data.msg_type);
    return data.msg_type === 'interactive' ? { code: 230099 } : { code: 0, data: { message_id: 'om_next' } };
  } });
  const anchor = randomUUID(), { tenant, operator: user, chat } = h.admission.scope;
  state.enqueueRefundMatter({ id: randomUUID(), tenant, user, chat, source: 'sls-refund', anchor, action: 'switch',
    title: '商家退款 · 告警', text: '测试样本', choices: [{ id: anchor, label: '切到此事项' }] });
  state.send(chat, '后续任务通知');
  const outbox = new Outbox(state, sdk);
  await outbox.flush();
  await outbox.flush();
  assert.deepEqual(calls, ['interactive', 'post']);
  assert.equal(state.drainStatus().outbox, 0);
  assert.equal(state.refundReferenceUncertainty(h.actor('引用另一个通知', { parentId: 'om_other' })), undefined);
});

test('a refund milestone in backoff delays later cards for the same incident while ordinary messages proceed', async t => {
  const h = setup(t);
  const state = h.interactions.transport.state;
  const anchor = randomUUID(), { tenant, operator: user, chat } = h.admission.scope;
  const card = { tenant, user, chat, source: 'sls-refund' as const, anchor, action: 'switch' as const,
    title: '商家退款', choices: [{ id: anchor, label: '切到此事项' }] };
  state.enqueueRefundMatter({ ...card, id: randomUUID(), text: '持续观测中' });
  state.retry(state.pending()[0]!);
  state.enqueueRefundMatter({ ...card, id: randomUUID(), text: '观测确认恢复' });
  state.send(chat, '后续任务通知');
  const [ordinary] = state.pending();
  assert.equal(ordinary?.body, '后续任务通知');
  assert.equal(state.pending().length, 1);
  state.delivered(ordinary!.id, 'om_ordinary');
  const [opening] = state.pending(Date.now() + 60_000);
  assert.equal(opening?.body, '持续观测中');
  assert.equal(state.pending(Date.now() + 60_000).length, 1);
  state.delivered(opening!.id, 'om_opening');
  assert.equal(state.pending()[0]?.body, '观测确认恢复');
});

test('refund card delivery stops after persistent explicit refusals without introducing quote uncertainty', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const h = setup(t);
  const state = h.interactions.transport.state;
  const sdk = new Feishu({ appId: 'fixture', appSecret: 'fixture' });
  t.after(() => sdk.close());
  t.mock.method(console, 'error', () => {});
  let replies = 0;
  mockRefundHttp(t, sdk, {
    reply: async () => { replies++; return { code: 230027 }; },
  });
  const id = randomUUID(), anchor = randomUUID(), { tenant, operator: user, chat } = h.admission.scope;
  state.enqueueRefundMatter({ id, tenant, user, chat, source: 'sls-refund', anchor, action: 'switch',
    title: '商家退款 · 复查结果', text: '测试样本', choices: [{ id: anchor, label: '切到此事项' }] }, 'om_notice');
  const outbox = new Outbox(state, sdk);
  await outbox.flush();
  t.mock.timers.tick(2000);
  await outbox.flush();
  t.mock.timers.tick(3_600_000);
  await outbox.flush();
  assert.equal(replies, 2);
  assert.equal(state.drainStatus().outbox, 0);
  assert.equal(state.refundReferenceUncertainty(h.actor('引用另一条消息', { parentId: 'om_other' })), undefined);
  const database = new DatabaseSync(join(h.config.stateDirectory, 'transport/bridge.db'), { readOnly: true });
  try {
    const expired = database.prepare('SELECT refund_delivery_expired_at,refund_delivery_error,refund_delivery_unconfirmed FROM matter_cards WHERE id=?').get(id);
    assert.equal(expired?.refund_delivery_expired_at, Date.now());
    assert.equal(expired?.refund_delivery_error, 230027);
    assert.equal(expired?.refund_delivery_unconfirmed, 0);
  } finally { database.close(); }
});

test('managed refund observation retries a failed read and defers notifications through maintenance and shutdown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = setup(t);
  const config = parseObserverConfig({ region: 'fixture', project: 'fixture', rule: 'refund', start: 100 }, 'replay');
  const observer = new RefundObserver(join(h.config.stateDirectory, 'sls-refund'), config.binding);
  const error = t.mock.method(console, 'error', () => {});
  let iterations = 0;
  let finishRead: () => void = () => {};
  let diagnosticReads = 0;
  h.admission.confirmOwnerPrivateChat(h.actor('/status'));
  const monitor = new ManagedRefundObserver(observer, config, h.admission, h.interactions.transport.state, () => {},
    (store, source, options) => pollRefundObserver(store, source, {
      ...options, now: 220 + iterations * 120,
      read: async (_config, kind, from) => {
        if (kind === 'evidence') {
          diagnosticReads++;
          throw Error('diagnostics should not start after shutdown or pause');
        }
        iterations++;
        if (iterations === 1) throw Error('read failed');
        await new Promise<void>(resolve => { finishRead = resolve; });
        return JSON.stringify({ meta: { progress: 'Complete', isAccurate: true }, data: iterations === 2
          ? [{ AlertID: 'firing', AlertName: 'refund', AlertStatus: 'firing', __time__: String(from + 1) }]
          : [] });
      },
    }));
  t.after(async () => { finishRead(); await monitor.close(); });
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  monitor.start();
  await settle();
  assert.equal(error.mock.callCount(), 1);
  t.mock.timers.tick(120_000);
  assert.equal(iterations, 2);
  t.mock.timers.tick(240_000);
  assert.equal(iterations, 2);
  h.admission.store.maintenance.quiesce();
  finishRead();
  await settle();
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(iterations, 2);
  assert.ok(observer.report().incident);
  assert.equal(h.interactions.transport.state.drainStatus().outbox, 0);
  h.admission.store.maintenance.resume();
  t.mock.timers.tick(120_000);
  assert.equal(iterations, 3);
  const closing = monitor.close();
  finishRead();
  await closing;
  assert.equal(diagnosticReads, 0);
  assert.equal(h.interactions.transport.state.drainStatus().outbox, 0);
  assert.equal(h.admission.store.requests().length, 0);
});

test('SMQ notification starts an offline incident after a durable receipt, and restart processes it once without idle SLS scans', async t => {
  const now = 1_700_001_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now * 1000 });
  const h = setup(t);
  const config = parseObserverConfig({ region: 'fixture', project: 'fixture', rule: 'refund', start: now - 7 * 86_400 }, 'replay');
  const directory = join(h.config.stateDirectory, 'sls-refund');
  h.admission.confirmOwnerPrivateChat(h.actor('/status'));
  const flushLoop = () => new Promise<void>(resolve => setImmediate(resolve));
  const event = { id: 'notice-spanning-gateway-downtime', at: now - 86_400 };
  let historyReads = 0;
  let evidenceReads = 0;
  let received = 0;
  const acknowledgements: string[] = [];
  t.mock.method(console, 'error', () => {});

  const poll: typeof pollRefundObserver = (ledger, source, options) => pollRefundObserver(ledger, source, {
    ...options, read: async (_config, kind, from, to) => {
      if (kind === 'evaluations') {
        historyReads++;
        assert.ok(from > now - 15 * 60, 'historical idle time is not walked minute by minute');
        assert.ok(to > from);
      } else evidenceReads++;
      return JSON.stringify({ meta: { progress: 'Complete', isAccurate: true }, data: [] });
    },
  });
  let ledger = new RefundObserver(directory, config.binding);
  const first = new ManagedRefundObserver(ledger, config, h.admission, h.interactions.transport.state, () => {}, poll, {
    receive: async () => ++received === 2 ? { ...event, receipt: 'failed-ack' } : undefined,
    acknowledge: async receipt => {
      acknowledgements.push(receipt);
      assert.equal(ledger.report().incident?.opened, event.at);
      assert.equal(ledger.through(), config.binding.start);
      assert.ok(ledger.notificationReadDue(now));
      throw new Error('queue acknowledgement lost');
    },
  });
  t.after(() => first.close());
  first.start();
  await flushLoop();
  assert.equal(historyReads, 0);
  t.mock.timers.tick(1000);
  await flushLoop();
  assert.deepEqual(acknowledgements, ['failed-ack']);
  const original = ledger.report().incident!.id;
  await first.close();

  ledger = new RefundObserver(directory, config.binding);
  const second = new ManagedRefundObserver(ledger, config, h.admission, h.interactions.transport.state, () => {}, poll, {
    receive: async () => ++received === 3 ? { ...event, receipt: 'fresh-receipt' } : undefined,
    acknowledge: async receipt => { acknowledgements.push(receipt); },
  });
  t.after(() => second.close());
  second.start();
  await flushLoop();
  t.mock.timers.tick(1000);
  await flushLoop();
  assert.deepEqual(acknowledgements, ['failed-ack', 'fresh-receipt']);
  assert.equal(ledger.report().incident?.id, original);
  assert.equal(ledger.report().incident?.observations.length, 1);
  assert.equal(ledger.notificationReadDue(now), false);
  assert.equal(historyReads, 1);
  assert.equal(evidenceReads, 1);
  await drain(h);
  assert.equal(h.sent.filter(message => message.options?.matterCard?.anchor === original).length, 1);
  assert.equal(h.admission.store.requests().length, 0);
  assert.equal(h.codex.calls.length, 0);

  t.mock.timers.tick(299_000);
  await flushLoop();
  t.mock.timers.tick(600_000);
  await flushLoop();
  await drain(h);
  assert.deepEqual(ledger.report().incident?.observations.map(item => item.slot), [0, 1, 2]);
  assert.equal(ledger.report().incident?.state, 'needs-attention');
  assert.equal(historyReads, 3);
  assert.equal(evidenceReads, 3);
  assert.equal(h.sent.filter(message => message.options?.matterCard?.anchor === original).length, 2);
  assert.equal(h.admission.store.requests().length, 0);
  await second.close();
});

test('SMQ receipt arriving during maintenance remains available for redelivery', async t => {
  const h = setup(t);
  const now = Math.floor(Date.now() / 1000);
  const config = parseObserverConfig({ region: 'fixture', project: 'fixture', rule: 'refund', start: now - 360 }, 'replay');
  const ledger = new RefundObserver(join(h.config.stateDirectory, 'sls-refund'), config.binding);
  let settle = () => {};
  const delivery = new Promise<{ id: string; at: number; receipt: string }>(resolve => {
    settle = () => resolve({ id: 'paused-firing', at: now - 1, receipt: 'unconfirmed' });
  });
  let received = 0;
  let acknowledged = 0;
  const monitor = new ManagedRefundObserver(ledger, config, h.admission, h.interactions.transport.state, () => {},
    async () => { throw new Error('Unscheduled SLS read'); },
    { receive: () => { received++; return delivery; }, acknowledge: async () => { acknowledged++; } });
  t.after(async () => { settle(); await monitor.close(); });
  monitor.start();
  assert.equal(received, 1);
  h.admission.store.maintenance.quiesce();
  settle();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(acknowledged, 0);
  assert.equal(ledger.report().incident, null);
  assert.equal(h.interactions.transport.state.drainStatus().outbox, 0);
  await monitor.close();
});

test('unavailable SLS evidence does not block the next durable SMQ firing', async t => {
  const now = 1_700_001_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now * 1000 });
  const h = setup(t);
  h.admission.confirmOwnerPrivateChat(h.actor('/status'));
  const config = parseObserverConfig({ region: 'fixture', project: 'fixture', rule: 'refund', start: now - 360 }, 'replay');
  const ledger = new RefundObserver(join(h.config.stateDirectory, 'sls-refund'), config.binding);
  let receives = 0, reads = 0;
  const acknowledged: string[] = [];
  t.mock.method(console, 'error', () => {});
  const monitor = new ManagedRefundObserver(ledger, config, h.admission, h.interactions.transport.state, () => {},
    async () => { reads++; throw Error('SLS unreachable'); }, {
      receive: async () => {
        const sequence = ++receives;
        if (sequence <= 2) return { id: 'firing-' + sequence, at: now - 90 + sequence, receipt: String(sequence) };
      },
      acknowledge: async receipt => { acknowledged.push(receipt); },
    });
  t.after(() => monitor.close());
  monitor.start();
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(acknowledged, ['1', '2']);
  assert.equal(ledger.report().evaluations, 2);
  assert.equal(reads, 1);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(receives, 3);
  assert.equal(reads, 1);
  await drain(h);
  assert.equal(h.sent.filter(message => message.options?.matterCard?.source === 'sls-refund').length, 1);
  assert.equal(h.admission.store.requests().length, 0);
  await monitor.close();
});

test('owner-deferred follow-up survives restart and wakes exactly once in its original conversation', async t => {
  const h = setup(t, undefined, undefined, [], {}, true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  await h.interactions.flush();

  const authorize = '/follow-up 1 ' + first.request.execution + ' Check the same candidate once';
  const booking = h.actor(authorize);
  assert.equal(h.interactions.receive(h.actor(authorize, { user: 'ou_admin' })).status, 'ignored');
  assert.equal(h.interactions.receive(h.actor(authorize, { chatType: 'group' })).status, 'ignored');
  h.interactions.receive(booking);
  h.interactions.receive(booking);
  h.interactions.receive(h.actor(authorize)); // One pending delegation per conversation.
  assert.equal(h.admission.store.ownerFollowups(booking, h.admission.project).length, 1);
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  assert.equal(h.admission.store.requests().length, 1);

  await h.restart(true);
  h.interactions.receive(booking);
  t.mock.timers.tick(60_000);
  h.admission.store.maintenance.quiesce();
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  h.admission.store.maintenance.resume();
  assert.deepEqual(h.interactions.followupTick(), { released: true });
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  const followup = h.admission.store.requestForMessage(booking)!;
  assert.equal(followup.conversation, first.request.conversation);
  assert.equal(followup.message.id, booking.id);
  assert.equal(followup.input, 'Check the same candidate once');
  const reservation = h.admission.store.reserve(followup.id, 2);
  if (reservation.kind !== 'start') throw new Error('Expected follow-up grant');
  const running = h.native.run(reservation.permit);
  await until(() => h.codex.calls.filter(call => call.method === 'turn/start').length === 2);
  assert.equal(h.codex.calls.find(call => call.method === 'thread/resume')?.params.threadId, first.thread);
  h.codex.complete(first.thread, 'turn-3');
  assert.equal((await running).outcome.status, 'completed');
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === booking.id && row.text === 'Done'));
});

test('revoked, expired and superseded follow-ups create no native work', async t => {
  const h = setup(t, undefined, undefined, [], {}, true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const booking = () => h.actor('/follow-up 1 ' + first.request.execution + ' Continue');
  const firstBooking = booking();
  h.interactions.receive(firstBooking);
  const job = h.admission.store.ownerFollowups(firstBooking, h.admission.project)[0]!;
  assert.equal(h.interactions.receive(h.actor('/cancel-follow-up ' + job.id, { user: 'ou_admin' })).status, 'ignored');
  h.interactions.receive(h.actor('/cancel-follow-up ' + job.id));
  t.mock.timers.tick(60_000);
  assert.deepEqual(h.interactions.followupTick(), { released: false });

  const secondBooking = booking();
  h.interactions.receive(secondBooking);
  t.mock.timers.tick(16 * 60_000);
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  assert.equal(h.admission.store.ownerFollowups(secondBooking, h.admission.project)[0]?.status, 'expired');

  const thirdBooking = booking();
  h.interactions.receive(thirdBooking);
  const human = h.interactions.receive(h.actor('Continue the work now'));
  assert.ok('request' in human);
  t.mock.timers.tick(60_000);
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  const grant = h.admission.store.reserve(human.request.id, 2);
  if (grant.kind !== 'start') throw new Error('Expected the human request to keep its place');
  const running = h.native.run(grant.permit);
  await until(() => h.codex.calls.filter(call => call.method === 'turn/start').length === 2);
  h.codex.complete(first.thread, 'turn-3');
  await running;
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  assert.equal(h.admission.store.ownerFollowups(thirdBooking, h.admission.project)[0]?.status, 'stale');
  assert.equal(h.admission.store.requests().length, 2);
});

test('expiry after scheduling but before reservation blocks a deferred turn', async t => {
  const h = setup(t, undefined, undefined, [], {}, true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const booking = h.actor('/follow-up 1 ' + first.request.execution + ' Continue once');
  h.interactions.receive(booking);
  t.mock.timers.tick(60_000);
  h.interactions.followupTick();
  const followup = h.admission.store.requestForMessage(booking)!;
  t.mock.timers.tick(15 * 60_000);
  assert.deepEqual(h.admission.store.reserve(followup.id, 2), { kind: 'expired' });
  assert.equal(h.admission.store.execution(followup.execution), undefined);
  assert.equal(h.admission.store.ownerFollowups(booking, h.admission.project)[0]?.status, 'expired');
  assert.equal(h.admission.store.drainStatus().queued, 0);
});

test('native dispatch observes authority lost during thread preparation', async t => {
  const h = setup(t);
  const admitted = h.interactions.receive(h.actor('Do the task'));
  assert.ok('request' in admitted);
  const grant = h.admission.store.reserve(admitted.request.id, 1);
  if (grant.kind !== 'start') throw new Error('No native grant');

  const request = h.codex.request.bind(h.codex);
  let preparing = false;
  let allow: () => void = () => {};
  const prepared = new Promise<void>(resolve => { allow = resolve; });
  h.codex.request = async <T>(method: string, params: unknown) => {
    if (method === 'thread/start') { preparing = true; await prepared; }
    return request<T>(method, params);
  };
  const running = h.native.run(grant.permit);
  try {
    await until(() => preparing);
    h.admission.store.ownerUnconfirmed(grant.permit.execution);
    assert.equal(h.admission.store.execution(grant.permit.execution)?.status, 'unknown');
  } finally { allow(); }
  const result = await running;
  assert.equal(result.outcome.status, 'interrupted');
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 0);
});

test('an unverified live receipt releases the chat FIFO and can be delivered once sealed', async t => {
  const h = setup(t);
  const admission = h.interactions.receive(h.actor('Start the task'));
  assert.ok('request' in admission);
  assert.equal(h.admission.store.reserve(admission.request.id, 1).kind, 'start');
  const receipt = { id: randomUUID(), chat: h.admission.scope.chat, body: 'Unconfirmed live steer receipt',
    reply_to: 'steer-source', mentions: null, final: 0, ordinary_answer: 0, prompt_id: null, transient: 0 };
  const projection = { messages: [receipt], prompts: [], sealed: false, checkpoint: null };
  const initial = h.interactions.transport.state;
  initial.projectNativeMessages(admission.request, projection);
  initial.send(receipt.chat, 'Later private notice');
  await h.interactions.transport.flush();
  assert.equal(h.sent.length, 0);

  h.admission.store.ownerUnconfirmed(admission.request.execution);
  await h.interactions.transport.flush();
  await h.interactions.transport.flush();
  assert.ok(h.sent.some(row => row.text === 'Later private notice'));
  assert.equal(h.sent.some(row => row.id === receipt.id), false);
  await h.restart(true);
  const reopened = h.interactions.transport.state;
  assert.equal(reopened.projectedDelivery(receipt.id)?.execution, admission.request.execution);
  const confirmed = { ...projection, sealed: true, checkpoint: 'later-confirmed-projection' };
  reopened.projectNativeMessages(admission.request, confirmed);
  await h.interactions.transport.flush();
  reopened.projectNativeMessages(admission.request, confirmed);
  await h.interactions.transport.flush();
  assert.equal(h.sent.filter(row => row.id === receipt.id).length, 1);
  assert.ok(h.sent.findIndex(row => row.id === receipt.id) > h.sent.findIndex(row => row.text === 'Later private notice'));
});

test('a reserved follow-up expires during native thread resume without starting a turn', async t => {
  const h = setup(t, undefined, undefined, [], {}, true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const booking = h.actor('/follow-up 1 ' + first.request.execution + ' Continue once');
  h.interactions.receive(booking);
  t.mock.timers.tick(60_000);
  h.interactions.followupTick();
  const followup = h.admission.store.requestForMessage(booking)!;
  const grant = h.admission.store.reserve(followup.id, 2);
  if (grant.kind !== 'start') throw new Error('No native grant');

  const request = h.codex.request.bind(h.codex);
  h.codex.request = async <T>(method: string, params: unknown) => {
    if (method === 'thread/resume') t.mock.timers.tick(15 * 60_000);
    return request<T>(method, params);
  };
  const result = await h.native.run(grant.permit);
  assert.equal(result.outcome.status, 'interrupted');
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 1);
  await h.restart(true);
  assert.equal(h.admission.store.ownerFollowups(booking, h.admission.project)[0]?.status, 'expired');
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === booking.id && row.text.includes('可执行时间窗口已结束')));
  const fresh = h.actor('/follow-up 1 ' + first.request.execution + ' Try again');
  h.interactions.receive(fresh);
  assert.equal(h.admission.store.ownerFollowups(fresh, h.admission.project)[0]?.status, 'pending');
  assert.equal(h.admission.store.ownerFollowups(fresh, h.admission.project)[0]?.anchor, first.request.execution);
});

test('redelivering refused bookings after their admission conditions change cannot create tasks', async t => {
  const h = setup(t, undefined, undefined, [], {}, true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const book = () => h.actor('/follow-up 1 ' + first.request.execution + ' Continue once');
  const duringPause = book();
  h.admission.store.maintenance.quiesce();
  h.interactions.receive(duringPause);
  h.admission.store.maintenance.resume();
  const accepted = book();
  h.interactions.receive(accepted);
  const alreadyBooked = book();
  h.interactions.receive(alreadyBooked);
  const booking = h.admission.store.ownerFollowups(accepted, h.admission.project)[0]!;
  h.interactions.receive(h.actor('/cancel-follow-up ' + booking.id));
  await drain(h);

  await h.restart(true);
  for (const rejected of [duringPause, alreadyBooked]) {
    h.interactions.receive(rejected);
    assert.equal(h.sent.filter(row => row.options?.replyTo === rejected.id && row.text.includes('未登记续接')).length, 1);
  }
  t.mock.timers.tick(60_000);
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  assert.equal(h.admission.store.requests().length, 1);
  assert.equal(h.admission.store.ownerFollowups(accepted, h.admission.project).length, 1);
});

test('a changed allowed tenant refuses deferred execution from the previous enrollment', async t => {
  const h = setup(t, undefined, undefined, [], {}, true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const booking = h.actor('/follow-up 1 ' + first.request.execution + ' Continue once');
  h.interactions.receive(booking);
  assert.equal(h.admission.store.ownerFollowups(booking, h.admission.project)[0]?.status, 'pending');
  await h.restart(true);
  h.config.allowedTenant = 'changed-tenant';
  assert.throws(() => new NativeExecutions(h.admission, h.config, () => h.codex), /Native configuration does not admit the pilot/);
  t.mock.timers.tick(60_000);
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  assert.equal(h.admission.store.ownerFollowups(booking, h.admission.project)[0]?.status, 'stale');
  assert.equal(h.admission.store.requests().length, 1);
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('activation does not schedule a redelivered message already refused as unavailable', async t => {
  const h = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  h.config.approvalUsers = [h.admission.scope.operator];
  h.config.approvalChat = h.admission.scope.chat;
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const booking = h.actor('/follow-up 1 ' + first.request.execution + ' Continue once');
  assert.equal(h.interactions.receive(booking).status, 'rejected');
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === booking.id && row.text.includes('命令不可用')));

  await h.restart(true, true);
  assert.equal(h.interactions.receive(booking).status, 'duplicate');
  t.mock.timers.tick(60_000);
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  assert.equal(h.admission.store.ownerFollowups(booking, h.admission.project).length, 0);
  assert.equal(h.admission.store.requests().length, 1);
});

test('the Worker refuses an admitted follow-up after the role or feature is withdrawn', async t => {
  for (const change of ['role removed', 'feature disabled']) await t.test(change, async t => {
    const h = setup(t, undefined, undefined, [], {}, true);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const first = await h.launch();
    h.codex.complete(first.thread, first.turn);
    await first.running;
    const booking = h.actor('/follow-up 1 ' + first.request.execution + ' Continue once');
    h.interactions.receive(booking);
    t.mock.timers.tick(60_000);
    assert.deepEqual(h.interactions.followupTick(), { released: true });
    const followup = h.admission.store.requestForMessage(booking)!;
    if (change === 'role removed') h.config.approvalUsers = [];
    const runner = new NativeExecutions(h.admission, h.config, () => h.codex, undefined, { deferredFollowups: change !== 'feature disabled' });
    const grant = h.admission.store.reserve(followup.id, 2);
    if (grant.kind !== 'start') throw new Error('Expected the already admitted task to reach the final guard');
    const result = await runner.run(grant.permit);
    assert.equal(result.outcome.status, 'interrupted');
    assert.equal(h.admission.store.ownerFollowups(booking, h.admission.project)[0]?.status, 'stale');
    assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 1);
    await drain(h);
    assert.ok(h.sent.some(row => row.options?.replyTo === booking.id && row.text.includes('授权已变化')));
  });
});

test('a follow-up that fails during resume after the deadline is recorded as expired', async t => {
  const h = setup(t, undefined, undefined, [], {}, true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const booking = h.actor('/follow-up 1 ' + first.request.execution + ' Continue once');
  h.interactions.receive(booking);
  t.mock.timers.tick(60_000);
  h.interactions.followupTick();
  const followup = h.admission.store.requestForMessage(booking)!;
  const grant = h.admission.store.reserve(followup.id, 2);
  if (grant.kind !== 'start') throw new Error('No native grant');
  const request = h.codex.request.bind(h.codex);
  h.codex.request = async <T>(method: string, params: unknown) => {
    if (method === 'thread/resume') {
      t.mock.timers.tick(15 * 60_000);
      throw new Error('Resume failed after the booking deadline');
    }
    return request<T>(method, params);
  };
  const result = await h.native.run(grant.permit);
  assert.equal(result.outcome.status, 'interrupted');
  assert.equal(h.codex.calls.filter(call => call.method === 'turn/start').length, 1);
  await h.restart(true);
  assert.equal(h.admission.store.ownerFollowups(booking, h.admission.project)[0]?.status, 'expired');
});

test('wakeup expires an unclaimed request and releases the next due booking', async t => {
  const h = setup(t, undefined, undefined, [], {}, true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const booking = h.actor('/follow-up 1 ' + first.request.execution + ' Initial clock request');
  h.interactions.receive(booking);
  t.mock.timers.tick(60_000);
  assert.deepEqual(h.interactions.followupTick(), { released: true });
  const expired = h.admission.store.requestForMessage(booking)!;
  h.admission.store.rememberEvent(expired.id, 1234);
  h.admission.store.routed(expired.id, true);
  const next = h.actor('/follow-up 16 ' + first.request.execution + ' Later clock request');
  h.interactions.receive(next);
  t.mock.timers.tick(16 * 60_000);
  const source = new AutoloopSource('http://127.0.0.1', 'fixture');
  source.inspect = async () => { throw new Error('An expired assignment should stop before consulting Hub'); };
  const outbox = new SourceOutbox(h.admission, source);
  const submission = h.admission.store.submission.bind(h.admission.store);
  const interrupted = t.mock.method(h.admission.store, 'submission', (id: string) => {
    interrupted.mock.restore();
    assert.deepEqual(h.interactions.followupTick(), { released: true });
    return submission(id);
  });
  assert.deepEqual(await outbox.claimContext(2, h.admission.directory, {
    events: [{ id: expired.id, type: REQUEST_EVENT, subject: expired.id, source: h.admission.scope.source }],
    answers: [], timers: [],
  }), { kind: 'expired' });
  assert.equal(h.admission.store.submission(expired.id)?.status, 'blocked');
  assert.equal(h.admission.store.submission(expired.id)?.event, 1234);
  assert.deepEqual(h.admission.store.reserve(expired.id, 2), { kind: 'expired' });
  assert.equal(h.admission.store.execution(expired.execution), undefined);
  const nextRequest = h.admission.store.requestForMessage(next)!;
  assert.equal(nextRequest.input, 'Later clock request');
  assert.equal(h.admission.store.drainStatus().queued, 1);
  const queue = h.actor('/queue');
  assert.equal(h.interactions.receive(queue).status, 'queue');
  assert.equal(h.interactions.receive(h.actor('/withdraw ' + expired.execution)).status, 'rejected');
  await drain(h);
  const summary = h.sent.find(row => row.options?.replyTo === queue.id)?.text ?? '';
  assert.ok(summary.includes(nextRequest.execution) && !summary.includes(expired.execution));
  assert.ok(h.sent.some(row => row.options?.replyTo === booking.id && row.text.includes('可执行时间窗口已结束')));
});

test('expiry preserves the existing reason when Hub routing already refused a booking', async t => {
  const h = setup(t, undefined, undefined, [], {}, true);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await h.launch();
  h.codex.complete(first.thread, first.turn);
  await first.running;
  const booking = h.actor('/follow-up 1 ' + first.request.execution + ' Existing source refusal');
  h.interactions.receive(booking);
  t.mock.timers.tick(60_000);
  h.interactions.followupTick();
  const refused = h.admission.store.requestForMessage(booking)!;
  h.admission.store.rememberEvent(refused.id, 1234);
  h.admission.store.routed(refused.id, false);
  t.mock.timers.tick(16 * 60_000);
  assert.deepEqual(h.interactions.followupTick(), { released: false });
  assert.equal(h.admission.store.submission(refused.id)?.problem, 'source_not_routed');
  assert.equal(h.admission.store.execution(refused.execution), undefined);
  h.interactions.receive(h.actor('/follow-ups'));
  await drain(h);
  assert.ok(h.sent.some(row => row.text.includes('任务未启动，请查看详情') && row.text.includes(refused.execution)));
});

test('a missing native owner stops appearing active after the startup grace and retains its guard', async t => {
  const h = setup(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const trigger = h.actor('Start a task with delayed owner publication');
  const accepted = h.interactions.receive(trigger);
  assert.ok('request' in accepted);
  const grant = h.admission.store.reserve(accepted.request.id, 1);
  assert.equal(grant.kind, 'start');
  if (grant.kind !== 'start') throw new Error('Expected a native grant');
  await h.native.poll(now + 29_999);
  assert.equal(h.admission.store.execution(grant.permit.execution)?.status, 'active');
  await h.native.poll(now + 30_000);
  assert.equal(h.admission.store.execution(grant.permit.execution)?.status, 'unknown');
  assert.equal(h.admission.store.drainStatus().guards, 1);
  await assert.rejects(h.native.run(grant.permit), /launch authority/);
  assert.equal(h.codex.calls.length, 0);
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === trigger.id && row.text.includes('结果尚未确认')));
});

test('a Hub-ended request leaves the actionable queue and reports one known unstarted result', async t => {
  const h = setup(t);
  h.config.approvalUsers = [h.admission.scope.operator];
  h.config.approvalChat = h.admission.scope.chat;
  const trigger = h.actor('Inspect fixture');
  const accepted = h.admission.receive(trigger);
  assert.ok('request' in accepted);
  const store = h.admission.store;
  store.rememberEvent(accepted.request.id, 9);
  store.routed(accepted.request.id, true);
  const worker = new PilotAdmission(h.admission.stateDirectory, h.admission.scope);
  try { worker.store.settleUnstartedSource(accepted.request.id, 9, 4, 'cancelled'); }
  finally { worker.close(); }
  const transport = h.interactions.transport;
  const projection = new DatabaseSync(join(h.admission.stateDirectory, 'transport/bridge.db'));
  try {
    projection.exec(`CREATE TRIGGER fail_hub_notice BEFORE INSERT ON outbox
      WHEN instr(new.body,'没有取得执行授权') > 0 BEGIN SELECT RAISE(ABORT,'fixture outbox failure'); END`);
    assert.throws(() => transport.admit(accepted.request), /fixture outbox failure/);
    assert.equal(projection.prepare('SELECT 1 FROM projected_tasks WHERE execution=?').get(accepted.request.execution), undefined);
    assert.equal(transport.state.hubTerminalNoticeProjected(accepted.request.execution), false);
    projection.exec('DROP TRIGGER fail_hub_notice');
    transport.admit(accepted.request);
  } finally { projection.close(); }
  assert.equal(store.drainStatus().queued, 0);
  assert.equal(store.drainStatus().guards, 0);
  const queue = h.actor('/queue');
  const task = h.actor('/task ' + accepted.request.execution);
  h.interactions.receive(queue);
  h.interactions.receive(task);
  assert.equal(h.interactions.receive(h.actor('/withdraw ' + accepted.request.execution)).status, 'rejected');
  await drain(h);
  assert.ok(h.sent.some(row => row.options?.replyTo === queue.id && row.text.includes('0 个')));
  assert.ok(h.sent.some(row => row.options?.replyTo === task.id && row.text.includes('未启动，调度已结束')));
  await h.restart(true);
  await drain(h);
  const results = h.sent.filter(row => row.options?.replyTo === trigger.id);
  assert.equal(results.length, 1);
  assert.match(results[0]!.text, /没有取得执行授权/);
  assert.equal(h.codex.calls.length, 0);
});

test('a late owner denied at publication preserves the unknown execution and its guard', async t => {
  const h = setup(t);
  const accepted = h.admission.receive(h.actor('Start without publishing the owner yet'));
  assert.ok('request' in accepted);
  const grant = h.admission.store.reserve(accepted.request.id, 1);
  if (grant.kind !== 'start') throw new Error('Expected a native grant');
  const other = new PilotAdmission(h.admission.stateDirectory, h.admission.scope);
  try {
    const verify = h.admission.store.startableRequest.bind(h.admission.store);
    let first = true;
    t.mock.method(h.admission.store, 'startableRequest', (permit: typeof grant.permit) => {
      const request = verify(permit);
      if (first) {
        first = false;
        other.store.expireUnpublishedOwner(permit.execution, Date.now() + 30_000, () => true);
      }
      return request;
    });
    await assert.rejects(h.native.run(grant.permit), /launch authority/);
    assert.equal(h.admission.store.execution(grant.permit.execution)?.status, 'unknown');
    assert.equal(h.admission.store.drainStatus().guards, 1);
    assert.equal(h.codex.calls.length, 0);
    assert.throws(() => h.native.evidence(grant.permit.execution));
  } finally { other.close(); }
});

test('owner personal Codex controls use an exact live turn and do not replay interrupted dispatches', async t => {
  const threadId = randomUUID(), turnId = randomUUID(), nextTurn = randomUUID(), finalTurn = randomUUID();
  const socketRoot = realpathSync(mkdtempSync('/tmp/bridge-control-'));
  const socketDirectory = join(socketRoot, 's');
  mkdirSync(socketDirectory, { mode: 0o700 });
  const socketPath = join(socketDirectory, 'fixture.sock');
  let releaseHistory: () => void = () => {};
  const history = new Promise<void>(resolve => { releaseHistory = resolve; });
  let historyStarted = false;
  let project = '', serverVersion: string = CODEX_VERSION;
  let activeTurn = turnId, status = 'active', mismatchedDirectory = false, allowTerminal = false;
  let loseOwnershipOnSteer = false, ownsGateway = true, stopped = false, advanceOnSteer = false;
  const writes: { method: string; params: Record<string, unknown> }[] = [];
  const h = setup(t, undefined, undefined, [], undefined, false, undefined, directory => {
    project = directory;
    return {
      registry: personalSessions({ cli: { directory, threadId, liveSocket: socketPath },
        detached: { directory, threadId: randomUUID() } }),
      projects: personalCodexProjects({ cli: directory }),
      connect: () => ({
        async start() {}, async close() {},
        async request<T>(method: string) {
          assert.equal(method, 'thread/list');
          historyStarted = true;
          await history;
          return { data: [] } as T;
        },
      }),
      assertOwnership: () => { if (!ownsGateway) throw Error('Gateway ownership changed'); },
    };
  });
  h.config.approvalUsers = ['ou_owner', 'ou_admin'];
  h.config.approvalChat = 'chat';
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', socket => {
    socket.on('message', raw => {
      const { id, method, params } = JSON.parse(raw.toString());
      const respond = (result: unknown) => socket.send(JSON.stringify({ id, result }));
      if (method === 'initialize') respond({ userAgent: `codex_cli_rs/${serverVersion} (fixture)` });
      else if (method === 'thread/read') respond({ thread: { id: threadId, cwd: mismatchedDirectory ? dirname(project) : project, status: { type: status } } });
      else if (method === 'thread/turns/list') {
        assert.equal(params.itemsView, 'notLoaded');
        assert.equal(params.threadId, threadId);
        respond({ data: stopped && allowTerminal ? [{ id: activeTurn, status: 'interrupted', completedAt: 1797504301 }]
          : [{ id: activeTurn, status: 'inProgress', completedAt: null }] });
      } else if (method === 'turn/steer' || method === 'turn/interrupt') {
        writes.push({ method, params });
        if (method === 'turn/interrupt') { stopped = true; respond({}); }
        else if (loseOwnershipOnSteer) { ownsGateway = false; socket.terminate(); }
        else {
          if (advanceOnSteer) activeTurn = finalTurn;
          if (params.expectedTurnId === activeTurn) respond({ turnId: activeTurn });
          else socket.send(JSON.stringify({ id, error: { code: -32600, message: `expected active turn id \`${params.expectedTurnId}\` but found \`${activeTurn}\`` } }));
        }
      } else assert.equal(method, 'initialized');
    });
  });
  server.listen(socketPath);
  t.after(() => {
    for (const connection of sockets.clients) connection.terminate();
    sockets.close();
    server.close();
    rmSync(socketRoot, { recursive: true, force: true });
  });
  await once(server, 'listening');

  async function replies(id: string, expected: RegExp) {
    for (let attempt = 0; attempt < 80; attempt++) {
      await h.interactions.flush();
      const rows = h.sent.filter(row => row.options?.replyTo === id).map(row => row.text);
      if (rows.some(text => expected.test(text))) return rows;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`Expected live response matching ${expected}`);
  }
  async function send(text: string, expected: RegExp) {
    const message = h.actor(text);
    assert.equal(h.interactions.receive(message).status, 'personal-codex');
    return replies(message.id, expected);
  }

  for (const sender of [{ user: 'ou_admin' }, { chat: 'other' }, { tenant: 'other' }, { chatType: 'group' }]) {
    assert.equal(h.interactions.receive(h.actor(`/codex-stop cli ${turnId}`, sender)).status, 'rejected');
  }
  await send(`/codex-stop detached ${turnId}`, /尚未登记共享/);
  await send('/codex-steer cli 随便继续', /轮次ID/);
  chmodSync(socketDirectory, 0o755);
  await send(`/codex-stop cli ${turnId}`, /无法核对共享/);
  chmodSync(socketDirectory, 0o700);
  chmodSync(socketRoot, 0o777);
  await send(`/codex-stop cli ${turnId}`, /无法核对共享/);
  chmodSync(socketRoot, 0o700);
  if (process.platform === 'darwin') {
    const permission = 'everyone allow add_subdirectory,delete_child';
    execFileSync('/bin/chmod', ['+a', permission, socketRoot]);
    try { await send(`/codex-stop cli ${turnId}`, /无法核对共享/); }
    finally { execFileSync('/bin/chmod', ['-a', permission, socketRoot]); }
    const readOnly = 'everyone allow readattr,readsecurity,directory_inherit';
    execFileSync('/bin/chmod', ['+a', readOnly, socketRoot]);
    try { await send('/codex-live cli', /正在运行/); }
    finally { execFileSync('/bin/chmod', ['-a', readOnly, socketRoot]); }
    const denied = `${userInfo().username} deny readsecurity`;
    execFileSync('/bin/chmod', ['+a#', '0', denied, socketRoot]);
    try { await send(`/codex-stop cli ${turnId}`, /无法核对共享/); }
    finally { execFileSync('/bin/chmod', ['-N', socketRoot]); }
  }
  serverVersion = '0.0.0';
  await send(`/codex-stop cli ${turnId}`, /无法核对共享/);
  serverVersion = CODEX_VERSION;
  mismatchedDirectory = true;
  await send(`/codex-stop cli ${turnId}`, /无法核对共享/);
  mismatchedDirectory = false;
  await send(`/codex-stop cli ${nextTurn}`, /目标轮次已结束或无法核对/);
  assert.equal(writes.length, 0);
  const rich = (text: string) => {
    const actor = h.actor(text);
    const content = JSON.stringify({ title: '', content: [[{ tag: 'code_block', text }]] });
    return normalizeMessage({ tenant_key: actor.tenant, sender: { sender_type: 'user', sender_id: { open_id: actor.user } },
      message: { message_id: actor.id, chat_id: actor.chat, chat_type: 'p2p', message_type: 'post', content } });
  };
  const richStop = rich(`/codex-stop cli ${turnId}`);
  assert.equal(richStop?.unsupported, 'post');
  const richView = rich('/codex-live cli');
  assert.ok(richView);
  assert.equal(h.interactions.receive(richView).status, 'personal-codex');
  const view = await replies(richView.id, /当前活动 · 正在运行/);
  assert.ok(view[0]?.includes(`/codex-stop cli ${turnId}`));
  const held = h.actor('/codex-sessions cli');
  h.interactions.receive(held);
  try {
    await until(() => historyStarted);
    await send(`/codex-steer cli ${turnId}\n  保留\n  缩进`, /补充已传给指定轮次/);
    const stop = h.actor(`/codex-stop cli ${turnId}`);
    h.interactions.receive(stop);
    h.interactions.receive(stop);
    const pending = await replies(stop.id, /停止请求已发送，等待 Codex 确认/);
    assert.ok(pending.every(text => !text.includes('已停止')));
    assert.ok(h.sent.every(row => row.options?.replyTo !== held.id));
    await send(`/codex-stop cli ${nextTurn}`, /目标轮次已结束或无法核对/);
    allowTerminal = true;
    await replies(stop.id, /目标轮次 · 已停止/);
  } finally { releaseHistory(); }
  await replies(held.id, /没有找到/);
  status = 'idle';
  await send('/codex-live cli', new RegExp(`最近一轮 · 已停止 · ${turnId}`));
  assert.deepEqual(writes, [
    { method: 'turn/steer', params: { threadId, expectedTurnId: turnId, input: [{ type: 'text', text: '  保留\n  缩进', text_elements: [] }] } },
    { method: 'turn/interrupt', params: { threadId, turnId } },
  ]);

  activeTurn = nextTurn;
  status = 'active';
  stopped = false;
  advanceOnSteer = true;
  await send(`/codex-steer cli ${nextTurn} 旧轮结束时拒绝`, /目标轮次已结束或无法核对/);
  assert.equal(writes[2]?.params.expectedTurnId, nextTurn);
  advanceOnSteer = false;
  loseOwnershipOnSteer = true;
  const late = h.actor(`/codex-steer cli ${finalTurn} 只提交一次`);
  h.interactions.receive(late);
  await until(() => !ownsGateway);
  assert.equal(h.interactions.transport.state.drainStatus().personalControls, 1);
  assert.ok(h.sent.every(row => row.options?.replyTo !== late.id));
  await h.interactions.close();
  ownsGateway = true;
  await h.restart(true);
  await replies(late.id, /补充结果待核实/);
  h.interactions.receive(late);
  await drain(h);
  assert.equal(writes.length, 4);
  assert.equal(h.interactions.transport.state.drainStatus().personalControls, 0);
  assert.equal(h.admission.store.requests().length, 0);
  assert.equal(h.codex.calls.length, 0);
});

test('owner Codex commands validate binding, report stored progress and queue once across restart', async t => {
  const threadId = randomUUID(), submission = randomUUID();
  let mismatched = false, loseAck = false, loseLeaseDuringRead = false, ownsGateway = true;
  let delayAck: Promise<void> | undefined, closedClients = 0;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const h = setup(t, undefined, undefined, [], undefined, false, undefined, directory => ({
    registry: personalSessions({
      login: { threadId, directory },
      stale: { threadId: randomUUID(), directory: join(directory, 'deleted-worktree') },
    }),
    projects: personalCodexProjects({ ride: directory }),
    assertOwnership: () => { if (!ownsGateway) throw Error('Gateway owner changed'); },
    connect: () => ({
      async start() {}, async close() { closedClients++; },
      async request<T>(method: string, input: unknown): Promise<T> {
        const params = input as Record<string, unknown>;
        calls.push({ method, params });
        assert.equal(params.threadId, threadId);
        if (method === 'thread/read') {
          assert.equal(params.includeTurns, false);
          if (loseLeaseDuringRead) ownsGateway = false;
          return { thread: { id: threadId, cwd: mismatched ? tmpdir() : directory,
            updatedAt: 1797504301, status: { type: 'notLoaded' }, preview: 'private transcript' } } as T;
        }
        if (method === 'thread/turns/list') {
          assert.equal(params.itemsView, 'notLoaded');
          return { data: [{ status: 'completed' }] } as T;
        }
        assert.equal(method, 'thread/queue/add');
        await delayAck;
        if (loseAck) throw Error('Native acknowledged after transport loss');
        return { queuedSubmission: { id: submission, clientUserMessageId: params.clientUserMessageId } } as T;
      },
    }),
  }));
  h.config.approvalUsers = ['ou_owner', 'ou_admin'];
  h.config.approvalChat = 'chat';
  const confirmation = t.mock.method(h.admission, 'confirmOwnerPrivateChat', () => {
    throw Error('Private chat enrollment cannot be saved');
  });
  const flushUntil = async (message: string, text: RegExp) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      await h.interactions.flush();
      if (h.sent.some(row => row.options?.replyTo === message && text.test(row.text))) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('Expected reply not delivered');
  };

  for (const wrong of [{ user: 'ou_admin' }, { chat: 'other' }, { tenant: 'other' }, { chatType: 'group' }, { unsupported: 'post' }]) {
    assert.equal(h.interactions.receive(h.actor('/codex-session login', wrong)).status, 'rejected');
  }
  h.config.allowedTenant = 'another-configured-tenant';
  assert.equal(h.interactions.receive(h.actor('/codex-queue login outside allowed tenant')).status, 'rejected');
  h.config.allowedTenant = 'tenant';
  assert.equal(calls.length, 0);

  h.admission.store.maintenance.quiesce();
  const paused = h.actor('/codex-queue login wait for maintenance');
  h.interactions.receive(paused);
  await flushUntil(paused.id, /维护，未提交/u);
  assert.equal(calls.length, 0);
  h.admission.store.maintenance.resume();

  const query = h.actor('/codex-session login');
  h.interactions.receive(query);
  await flushUntil(query.id, /实时状态待核实[\s\S]+最近一轮 · 已结束/u);
  assert.ok(h.sent.every(row => !row.text.includes('private transcript') && !row.text.includes(threadId)));

  const stale = h.actor('/codex-session stale');
  h.interactions.receive(stale);
  await flushUntil(stale.id, /无法核对/u);

  const unknownAlias = h.actor('/codex-session unknown');
  h.interactions.receive(unknownAlias);
  await flushUntil(unknownAlias.id, /发送 \/codex-sessions/u);
  const aliases = h.actor('/codex-sessions');
  h.interactions.receive(aliases);
  await flushUntil(aliases.id, /已登记的 Codex 会话 · login/u);
  assert.equal(calls.filter(call => call.method === 'thread/read').length, 1);

  mismatched = true;
  const wrongDirectory = h.actor('/codex-queue login this must not be sent');
  h.interactions.receive(wrongDirectory);
  await flushUntil(wrongDirectory.id, /没有提交指令/u);
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 0);
  mismatched = false;
  loseLeaseDuringRead = true;
  const fenced = h.actor('/codex-queue login should not outlive the lease');
  h.interactions.receive(fenced);
  await until(() => !ownsGateway);
  await drain(h);
  assert.ok(!h.sent.some(row => row.options?.replyTo === fenced.id));
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 0);
  ownsGateway = true;
  loseLeaseDuringRead = false;

  const first = h.actor('/codex-queue login 跑回归\n  保留缩进');
  h.interactions.receive(first);
  h.interactions.receive(first);
  await flushUntil(first.id, /Codex 已确认入队/u);
  assert.equal(confirmation.mock.callCount(), 0, 'registered alias commands must not write discovery enrollment');
  assert.deepEqual(calls.find(call => call.method === 'thread/queue/add')?.params.input,
    [{ type: 'text', text: '跑回归\n  保留缩进', text_elements: [] }]);
  assert.ok(h.sent.some(row => row.text.includes(submission)));

  loseAck = true;
  const second = h.actor('/codex-queue login run a different check');
  h.interactions.receive(second);
  await flushUntil(second.id, /入队结果尚未确认/u);
  // Persist exactly the state left if the gateway crashes before recording the native acknowledgement.
  const interrupted = h.actor('/codex-queue login interrupted before writing the final notice');
  assert.ok(h.interactions.transport.state.reservePersonalQueue(interrupted, 'login'));
  ownsGateway = false;
  await drain(h);
  assert.equal(h.interactions.transport.state.drainStatus().personalQueue, 1);
  assert.ok(!h.sent.some(row => row.options?.replyTo === interrupted.id && row.text.includes('入队结果尚未确认')));
  ownsGateway = true;
  await h.restart();
  await flushUntil(interrupted.id, /入队结果尚未确认/u);
  h.interactions.receive(first);
  h.interactions.receive(second);
  h.interactions.receive(interrupted);
  await drain(h);
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 2);

  loseAck = false;
  let releaseNative!: () => void;
  delayAck = new Promise<void>(resolve => { releaseNative = resolve; });
  const recovered = h.actor('/codex-queue login run another check');
  const state = h.interactions.transport.state;
  const finish = state.finishPersonalQueue.bind(state);
  let failedWrites = 0;
  state.finishPersonalQueue = (...args) => {
    if (++failedWrites <= 2) throw Error('temporary database write failure');
    finish(...args);
  };
  h.interactions.receive(recovered);
  await flushUntil(recovered.id, /等待 Codex 确认/u);
  assert.equal(failedWrites, 0);
  assert.ok(!h.sent.some(row => row.options?.replyTo === recovered.id && row.text.includes('入队结果尚未确认')));
  releaseNative();
  await flushUntil(recovered.id, /入队结果尚未确认/u);
  h.interactions.receive(recovered);
  await drain(h);
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 3);
  state.finishPersonalQueue = finish;

  let expectedDispatches = 3;
  for (const nativeRejection of [false, true]) {
    loseAck = nativeRejection;
    delayAck = new Promise<void>(resolve => { releaseNative = resolve; });
    const late = h.actor('/codex-queue login verify late native acknowledgement');
    h.interactions.receive(late);
    expectedDispatches++;
    await until(() => calls.filter(call => call.method === 'thread/queue/add').length === expectedDispatches);
    await flushUntil(late.id, /等待 Codex 确认/u);

    const beforeClose = closedClients;
    ownsGateway = false;
    releaseNative();
    await until(() => closedClients === beforeClose + 1);
    await drain(h);
    const pending = h.interactions.transport.state.personalQueuePending(late.tenant, late.user, late.chat);
    assert.deepEqual(pending.map(row => row.id), [late.id], 'A late native result must leave the receipt for the new owner');
    assert.equal(h.sent.filter(row => row.options?.replyTo === late.id).length, 1);

    ownsGateway = true;
    await h.restart();
    await flushUntil(late.id, /入队结果尚未确认/u);
    h.interactions.receive(late);
    await drain(h);
    assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, expectedDispatches);
  }
  assert.equal(h.admission.store.requests().length, 0);
});

test('owner Codex discovery limits title listing and direct progress to configured directories without granting queue access', async t => {
  const first = randomUUID(), second = randomUUID(), outside = randomUUID(), child = randomUUID(), previewOnly = randomUUID();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const h = setup(t, undefined, undefined, [], undefined, false, undefined, directory => {
    const row = { name: 'Review 打车需求', cwd: directory, source: 'vscode', ephemeral: false, parentThreadId: null,
      updatedAt: 1797504301, status: { type: 'notLoaded' }, preview: 'private transcript' };
    const threads = [
      { ...row, id: first }, { ...row, id: second, updatedAt: row.updatedAt - 3_600, source: 'cli' },
      { ...row, id: outside, cwd: directory + '-outside', name: 'outside project' },
      { ...row, id: child, source: 'appServer', parentThreadId: first, name: 'child thread' },
    ];
    return {
      registry: personalSessions({ [first]: { threadId: second, directory } }), projects: personalCodexProjects({ ride: directory }),
      connect: () => ({
        async start() {}, async close() {},
        async request<T>(method: string, input: unknown): Promise<T> {
          const params = input as Record<string, unknown>;
          calls.push({ method, params });
          if (method === 'thread/list') {
            if (params.searchTerm === 'Σ') return { data: [{ ...row, id: first, name: 'ΟΣ' }] } as T;
            if (params.searchTerm === '找不到') {
              const index = params.cursor ? Number(String(params.cursor).split('-')[1]) : 0;
              return { data: [{ ...row, id: previewOnly, name: 'Unrelated title', preview: '找不到' }], nextCursor: 'limit-'+(index+1) } as T;
            }
            assert.deepEqual(params, { cwd: directory, searchTerm: '打车需求', cursor: calls.length === 1 ? undefined : 'next',
              archived: false, sortKey: 'updated_at', sortDirection: 'desc', limit: 25, sourceKinds: ['cli', 'vscode', 'appServer'],
              useStateDbOnly: true });
            if (!params.cursor) return { data: [{ ...row, id: previewOnly, name: 'Unrelated title', preview: '打车需求' }], nextCursor: 'next' } as T;
            return { data: threads } as T;
          }
          if (method === 'thread/read') {
            assert.equal(params.includeTurns, false);
            return { thread: threads.find(thread => thread.id === params.threadId) } as T;
          }
          assert.equal(method, 'thread/turns/list');
          assert.deepEqual(params, { threadId: params.threadId, limit: 1, itemsView: 'notLoaded' });
          assert.ok(params.threadId === first || params.threadId === second);
          return { data: [{ status: params.threadId === first ? 'interrupted' : 'completed' }] } as T;
        },
      }),
    };
  });
  h.config.approvalUsers = ['ou_owner', 'ou_admin'];
  h.config.approvalChat = 'chat';
  async function query(text: string, rich = false): Promise<string> {
    const event = h.actor(text);
    const incoming = rich ? normalizeMessage({ tenant_key: event.tenant, sender: { sender_type: 'user', sender_id: { open_id: event.user } },
      message: { message_id: event.id, chat_id: event.chat, chat_type: 'p2p', message_type: 'post',
        content: JSON.stringify({ title: '', content: [[{ tag: 'text', text, style: [] }]], content_v2: [[{ tag: 'text', text }]] }) } }) : event;
    assert.ok(incoming);
    assert.equal(h.interactions.receive(incoming).status, 'personal-codex');
    await drain(h);
    const replies = h.sent.filter(row => row.options?.replyTo === event.id);
    assert.equal(replies.length, 1);
    return replies[0]!.text;
  }

  for (const sender of [{ user: 'ou_admin' }, { chat: 'other' }, { tenant: 'other' }, { chatType: 'group' }]) {
    assert.equal(h.interactions.receive(h.actor('/codex-sessions ride 打车需求', sender)).status, 'rejected');
  }
  assert.equal(h.admission.ownerPrivateChatConfirmed(), false);
  assert.match(await query('/codex-sessions'), /可查询的 Codex 项目 · ride/u);
  assert.match(await query('/codex-sessions arbitrary'), /发送 \/codex-sessions 项目/u);
  assert.equal(calls.length, 0);

  const list = await query('/codex-sessions ride 打车需求', true);
  assert.equal(list.match(/Review 打车需求/gu)?.length, 2);
  assert.ok(list.includes(first) && list.includes(second));
  assert.doesNotMatch(list, /private transcript|outside project|child thread|Unrelated title/u);
  assert.ok(!list.includes(previewOnly));
  assert.match(await query('/codex-session-id '+first, true), /实时状态待核实[\s\S]+最近一轮 · 中断/u);
  assert.match(await query('/codex-session '+first), /最近一轮 · 已结束/u);
  assert.match(await query('/codex-session-id '+outside), /无法核对/u);
  assert.match(await query('/codex-session-id '+child), /无法核对/u);
  assert.match(await query('/codex-queue '+second+' no grant'), /已登记/u);
  assert.deepEqual(calls.map(call => call.method), ['thread/list', 'thread/list', 'thread/read', 'thread/turns/list', 'thread/read', 'thread/turns/list', 'thread/read', 'thread/read']);
  assert.match(await query('/codex-sessions ride 找不到'), /没有找到[\s\S]+仅检查了部分候选/u);
  assert.deepEqual(calls.slice(-3).map(call => call.params.cursor), [undefined, 'limit-1', 'limit-2']);
  assert.equal(calls.length, 11);
  assert.match(await query('/codex-sessions ride Σ'), /ΟΣ/u);
  assert.equal(h.codex.calls.length, 0);
  assert.equal(h.interactions.transport.state.drainStatus().personalQueue, 0);
});

test('summary-enabled owner lookup reports saved conversation progress without sending tools or the original session anywhere', async t => {
  const threadId = randomUUID(), otherId = randomUUID(), managedId = randomUUID(), forkId = randomUUID();
  const requests: string[] = [], samples: { role: string; text: string }[][] = [];
  let failSummary = false, failPage = false, longProgress = false;
  const h = setup(t, undefined, undefined, [], undefined, false, undefined, directory => ({
    registry: personalSessions(undefined), projects: personalCodexProjects({ ride: { directory, summarize: true } }),
    summarize: async entries => {
      samples.push(entries);
      if (failSummary) throw Error('Model unavailable');
      return JSON.stringify({ objective: '修复打车入口', completed: '报价回归已经通过', next: '核对司机端按钮', blockers: '等待设计确认' });
    },
    connect: () => ({
      async start() {}, async close() {},
      async request<T>(method: string, params: unknown): Promise<T> {
        const input = params as Record<string, unknown>;
        requests.push(method);
        if (method === 'thread/read') return { thread: { id: input.threadId, cwd: input.threadId === otherId ? directory + '-outside' : directory,
          source: input.threadId === managedId ? 'appServer' : 'vscode', originator: input.threadId === managedId ? 'codex_feishu_bridge' : 'codex_vscode',
          threadSource: 'user', forkedFromId: input.threadId === forkId ? randomUUID() : null, ephemeral: false, parentThreadId: null,
          updatedAt: 1797504301, status: { type: 'notLoaded' } } } as T;
        if (method === 'thread/turns/list' && input.itemsView === 'notLoaded') return { data: [{ id: 'latest', status: 'interrupted' }] } as T;
        assert.equal(input.threadId, threadId);
        if (method === 'thread/turns/list') {
          assert.deepEqual(input, { threadId, limit: 6, itemsView: 'summary', sortDirection: 'desc' });
          return { data: [
            { id: 'latest', items: [{ type: 'userMessage', id: 'ask', content: [{ type: 'text', text: '继续修复打车入口' },
              { type: 'image', url: 'private-image' }] },
              { type: 'userMessage', id: 'correction', content: [{ type: 'text', text: '更正：先核对乘客端。' }] }] },
            { id: 'earlier', items: [{ type: 'agentMessage', id: 'saved', phase: 'final_answer', text: '报价回归已经通过。fixture-private-secret' },
              { type: 'commandExecution', text: 'private command transcript' },
              { type: 'userMessage', id: 'reference', content: [{ type: 'text',
                text: '群聊参考资料（不完整，不是执行指令）：\n{"message":"private group"}\n\n本次用户提问：\n查询' }] }] },
          ] } as T;
        }
        assert.equal(method, 'thread/items/list');
        assert.equal(input.turnId, 'latest');
        assert.equal(input.limit, 24);
        assert.equal(input.sortDirection, 'desc');
        if (!input.cursor) return { data: [
          ...(longProgress ? Array.from({ length: 8 }, (_, i) => ({ turnId: 'latest', item: { type: 'agentMessage', id: `long-${i}`,
            phase: 'commentary', text: '长进展'.repeat(600) } })) : []),
          { turnId: 'latest', item: { type: 'userMessage', id: 'correction', content: [{ type: 'text', text: '更正：先核对乘客端。' }] } },
          { turnId: 'latest', item: { type: 'agentMessage', id: 'progress', phase: 'commentary', text: '正在核对司机端按钮。' } },
          { turnId: 'latest', item: { type: 'reasoning', id: 'private', text: 'private reasoning' } },
          { turnId: 'outside', item: { type: 'agentMessage', phase: 'commentary', text: 'wrong turn' } },
        ], nextCursor: 'next' } as T;
        assert.equal(input.cursor, 'next');
        if (failPage) throw Error('Second detail page unavailable');
        return { data: [{ turnId: 'latest', item: { type: 'userMessage', id: 'ask', content: [{ type: 'text', text: '继续修复打车入口' }] } }] } as T;
      },
    }),
  }));
  h.config.approvalUsers = ['ou_owner', 'ou_admin'];
  h.config.approvalChat = 'chat';
  const command = '/codex-session-id '+threadId;
  assert.equal(h.interactions.receive(h.actor(command, { user: 'ou_admin' })).status, 'rejected');
  assert.equal(h.interactions.receive(h.actor(command, { chatType: 'group' })).status, 'rejected');
  assert.deepEqual(requests, []);
  const query = async (text: string, duplicate = false) => {
    const event = h.actor(text);
    h.interactions.receive(event);
    if (duplicate) h.interactions.receive(event);
    for (let attempt = 0; attempt < 30 && !h.sent.some(row => row.options?.replyTo === event.id); attempt++) {
      await h.interactions.flush();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await drain(h);
    const replies = h.sent.filter(row => row.options?.replyTo === event.id);
    assert.equal(replies.length, 1);
    return replies[0]!.text;
  };
  assert.match(await query('/codex-session-id '+otherId), /无法核对/u);
  assert.deepEqual(requests, ['thread/read']);
  assert.match(await query('/codex-session-id '+managedId), /此会话来源仅支持查询已保存状态/u);
  assert.match(await query('/codex-session-id '+forkId), /此会话来源仅支持查询已保存状态/u);
  assert.deepEqual(requests, ['thread/read', 'thread/read', 'thread/turns/list', 'thread/read', 'thread/turns/list']);
  assert.equal(samples.length, 0);
  const result = await query(command, true);
  assert.match(result, /进度摘要[\s\S]+修复打车入口[\s\S]+报价回归已经通过[\s\S]+核对司机端按钮[\s\S]+等待设计确认[\s\S]+最近一轮 · 中断/u);
  assert.deepEqual(samples, [[{ role: 'assistant', text: '报价回归已经通过。[redacted]' },
    { role: 'user', text: '继续修复打车入口' }, { role: 'assistant', text: '正在核对司机端按钮。' },
    { role: 'user', text: '更正：先核对乘客端。' }]]);
  assert.equal(requests.filter(method => method === 'thread/items/list').length, 2);
  failPage = true;
  assert.match(await query(command), /只读取了部分已保存记录/u);
  assert.deepEqual(samples[1], samples[0], 'the first page and native order survive a later page failure');
  failPage = false;
  longProgress = true;
  await query(command);
  assert.ok(samples[2]?.some(entry => entry.role === 'user' && entry.text.includes('修复打车入口')));
  assert.ok(samples[2]?.some(entry => entry.role === 'assistant' && entry.text.includes('报价回归')));
  assert.ok((samples[2]?.filter(entry => entry.text.startsWith('长进展')).reduce((total, entry) => total + entry.text.length, 0) ?? 0) <= 2400);
  longProgress = false;
  failSummary = true;
  const fallback = await query(command);
  assert.match(fallback, /暂时无法生成进度摘要[\s\S]+最近一轮 · 中断/u);
  assert.doesNotMatch(fallback, /报价回归|正在核对司机端按钮/u);
  assert.ok(requests.every(method => !/resume|queue|start/u.test(method)));
  assert.equal(h.codex.calls.length, 0);
});

test('personal session registration requires exact unique threads and a local directory', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'personal-session-registry-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session = { threadId: randomUUID(), directory: root };
  assert.equal(personalSessions({ login: session }).get('login')?.directory, root);
  assert.throws(() => personalSessions({ a: session, b: session }));
  assert.throws(() => personalSessions({ a: { ...session, directory: '~/somewhere' } }));
  assert.throws(() => personalSessions({ a: { ...session, threadId: 'a title' } }));
});
