import { nativePermissions } from '../permissions.js';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Config } from '../config.js';
import { Feishu } from '../feishu.js';
import { record } from '../types.js';
import { acquireRoot, openRuntimeControl, readFence, verifyImportedState, visualReceiptValidationMs } from './ownership.js';
import { PilotAdmission, type PilotScope } from './gateway.js';
import { NativeExecutions } from './native.js';
import { AutoloopSource, SourceOutbox } from './source.js';
import { PilotInteractions } from './interactions.js';
import { matterIntentClassifier } from './matter-intent.js';
import { pilotMaintenance } from './maintenance.js';
import { personalCodexProjects, personalSessions } from './personal-sessions.js';
import { queueVisualReceipt } from './visual-receipt.js';
import { readVisualInspection, visualWorkflows } from './visual-review-workflow.js';
import { verificationProfiles } from './verification-profile.js';
import { managedRefundObserver, type ManagedRefundObserver } from './refund-monitor.js';
import { parseObserverConfig } from '../sls-refund/sls-source.js';
import { parseRefundQueueSettings, refundQueue } from '../sls-refund/smq.js';

export async function startPilot(config: Config, auth: { appId: string; appSecret: string }, configPath: string): Promise<void> {
  process.umask(0o077);
  if (!process.env.HANDOFF_CONFIG || !process.env.HANDOFF_SOURCE_KEY) throw new Error('Configure the private handoff entry');
  const value = record(JSON.parse(readFileSync(process.env.HANDOFF_CONFIG, 'utf8')));
  if (typeof value.stateDirectory !== 'string' || !isAbsolute(value.stateDirectory) || typeof value.hubUrl !== 'string' ||
    typeof value.bridgeConfig !== 'string' || !isAbsolute(value.bridgeConfig) || realpathSync(value.bridgeConfig) !== realpathSync(configPath)) throw new Error('Invalid handoff entry configuration');
  const directory = realpathSync(value.stateDirectory);
  const hubUrl = value.hubUrl;
  const sourceKey = process.env.HANDOFF_SOURCE_KEY;
  const profiles = verificationProfiles(value.verificationProfiles);
  const codexSessions = personalSessions(value.personalCodexSessions);
  const codexProjects = personalCodexProjects(value.personalCodexProjects);
  const workflows = visualWorkflows(value.visualReviewWorkflows);
  const deferredFollowups = value.deferredFollowups === true;
  if (value.ownerChannelReplies !== undefined && typeof value.ownerChannelReplies !== 'boolean') throw Error('Invalid owner channel replies setting');
  const ownerChannelReplies = value.ownerChannelReplies === true;
  if (value.ownerMatterIntent !== undefined && typeof value.ownerMatterIntent !== 'boolean') throw Error('Invalid owner matter intent setting');
  const classifyMatter = value.ownerMatterIntent === true ? matterIntentClassifier(config.codexExecutable) : undefined;
  const refund = value.slsRefundObserver === undefined ? undefined : parseObserverConfig(value.slsRefundObserver, 'live');
  const queueSettings = refund && parseRefundQueueSettings(record(value.slsRefundObserver).smq, refund.binding.region);
  const queue = queueSettings && refund?.aliyun && refundQueue(queueSettings, refund.binding, refund.aliyun.executable);
  let observer: ManagedRefundObserver | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  let compromised = false;
  const lease = await acquireRoot(config.stateDirectory, 'pilot', directory, () => { compromised = true; void shutdown?.(); });
  let admission: PilotAdmission | undefined;
  let interactions: PilotInteractions | undefined;
  let native: NativeExecutions | undefined;
  let control: Awaited<ReturnType<typeof openRuntimeControl>> | undefined;
  const feishu = new Feishu(auth, config.enableGroups, config.groupContextImages);
  let closing: Promise<void> | undefined;
  let stopping = false;
  let opening: Promise<void> | undefined;
  shutdown = () => closing ??= (async () => {
    stopping = true;
    interactions?.stopMatterRouting();
    feishu.close();
    await observer?.close();
    await opening?.catch(() => {});
    await interactions?.close();
    native?.closePermissions();
    admission?.close();
    await control?.close(true);
    await lease.release();
  })();
  const stop = () => { void shutdown!().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const unsubscribe = feishu.onFailure(() => { process.exitCode = 1; stop(); });
  try {
    opening = (async () => {
      control = await openRuntimeControl(lease, request => {
        if (!admission || !interactions || !native) throw new Error('Pilot is opening');
        if (request.command === 'followup-tick') {
          if (stopping || request.task !== undefined || request.reference !== undefined) throw Error('Invalid follow-up wakeup');
          lease.assertHeld();
          return interactions.followupTick();
        }
        if (request.command === 'channel-reply-draft') {
          if (stopping || !interactions.channelReplies || request.task !== undefined || typeof request.reference !== 'string') {
            throw Error('Channel reply drafts are unavailable');
          }
          lease.assertHeld();
          return interactions.channelReplies.propose(JSON.parse(request.reference));
        }
        if (request.command === 'visual-receipt') {
          const deadline = performance.now() + visualReceiptValidationMs;
          if (stopping) throw Error('Pilot is closing');
          return queueVisualReceipt(admission, interactions.transport.state, request.task, request.reference, () => {
            if (stopping || performance.now() >= deadline) throw Error('Visual receipt validation window closed');
            lease.assertHeld();
          }, workflows);
        }
        if (request.command === 'visual-reconcile') {
          if (stopping) throw Error('Pilot is closing');
          const { task, reference } = request;
          if (typeof task !== 'string' || typeof reference !== 'string') throw Error('Visual inspection requires a card and private plan');
          const inspection = readVisualInspection(reference);
          lease.assertHeld();
          const state = interactions.transport.state;
          return state.reconcileVisualOperation(task, inspection);
        }
        return pilotMaintenance(admission, native, interactions.transport.state, request);
      });
      if (stopping) return;
      verifyImportedState(directory, readFence(lease.root)!.operation);
      admission = new PilotAdmission(directory, record(value.scope) as unknown as PilotScope, config.projectRouting);
      native = new NativeExecutions(admission, config, undefined, profiles, { nativePermissions: nativePermissions(value.nativePermissions), deferredFollowups });
      const source = new SourceOutbox(admission, new AutoloopSource(hubUrl, sourceKey));
      interactions = new PilotInteractions(admission, config, source, native, feishu, feishu,
        [auth.appSecret, sourceKey, process.env.OPENAI_API_KEY ?? ''], feishu, profiles, workflows, lease.assertHeld, deferredFollowups, classifyMatter, {
          registry: codexSessions,
          projects: codexProjects,
          assertOwnership: () => {
            if (stopping) throw new Error('Gateway is stopping');
            lease.assertHeld();
          },
        }, ownerChannelReplies ? feishu : undefined);
      admission.store.bindChannel('feishu', await feishu.botIdentity());
      await interactions.start();
    })();
    await opening;
    if (stopping) return;
    if (compromised) throw new Error('Consumer ownership unavailable');
    lease.assertHeld();
    await feishu.start(message => {
      if (stopping) return;
      if (refund) admission!.confirmOwnerPrivateChat(message);
      interactions!.receive(message);
      void interactions!.flush().catch(() => {});
    },
      click => interactions!.cardAction(click), click => interactions!.taskRefresh(click), click => interactions!.reviewAction(click),
      click => {
        if (stopping) return 'rejected';
        return click.recheck ? observer?.scheduleRecheck(click) ?? 'rejected' : interactions!.matterAction(click);
      }, click => stopping ? 'rejected' : interactions!.visualReviewAction(click));
    if (stopping) return;
    if (refund) {
      lease.assertHeld();
      observer = managedRefundObserver(refund, admission!, interactions!.transport.state, () => lease.assertHeld(), queue);
      observer.start();
    }
    console.log('Pilot gateway connected under managed ownership');
  } catch (error) {
    const intentionalStop = stopping;
    await shutdown();
    if (!intentionalStop) throw error;
  } finally {
    if (closing) {
      unsubscribe(); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    }
  }
}
