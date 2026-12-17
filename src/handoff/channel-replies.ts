import { ChannelReplyNotSent } from '../reply.js';
import { replyDigest, type ChannelReply, type ChannelReplyDraft } from '../channel-reply-store.js';
import type { Config } from '../config.js';
import type { State } from '../state.js';
import { record, type IncomingMessage } from '../types.js';
import { deadline as displayDeadline, fencedPreview } from '../ux.js';
import type { PilotAdmission } from './gateway.js';
import { isMaintenanceOwner } from './owner-access.js';

export const channelReplyDraftTimeoutMs = 25_000;
const sourceId = /^om_[\w-]{1,120}$/;
const channelId = /^oc_[a-zA-Z0-9]{1,120}$/;
const command = /^\/channel-reply-(confirm|status)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export const channelReplyCommand = /^\/channel-reply-(?:confirm|status)(?:\s|$)/i;

export interface ChannelReplyPort {
  inspectChannelSource(group: string, source: string, tenant: string, deadline: number): Promise<{ name: string; revision: string } | undefined>;
  sendChannelReply(draft: ChannelReplyDraft, id: string, expires: number, assertCurrent: () => void): Promise<string>;
  verifyChannelReply(draft: Pick<ChannelReplyDraft, 'group' | 'source'>, reply: string, digest: string): Promise<boolean>;
}

export class OwnerChannelReplies {
  private active = new Set<Promise<unknown>>();
  private closing = false;

  constructor(private admission: PilotAdmission, private config: Config, private state: State,
    private port: ChannelReplyPort, private assertHeld: () => void) {}

  private track<T>(work: Promise<T>): Promise<T> {
    this.active.add(work);
    void work.then(() => this.active.delete(work), () => this.active.delete(work));
    return work;
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(this.active);
  }

  private assertActive(): void {
    if (this.closing || this.admission.store.maintenance.paused || !this.admission.ownerPrivateChatConfirmed()) {
      throw Error('Owner channel replies are unavailable');
    }
    this.assertHeld();
  }

  propose(value: unknown) {
    return this.track(this.stage(value));
  }

  private async stage(value: unknown) {
    const deadline = Date.now() + channelReplyDraftTimeoutMs - 1_000;
    const scope = this.admission.scope;
    if (!this.config.enableGroups || !this.config.approvalUsers.includes(scope.operator) ||
      (this.config.approvalChat ?? scope.chat) !== scope.chat || (this.config.allowedTenant && this.config.allowedTenant !== scope.tenant) ||
      (this.config.accessMode === 'allowlist' && !this.config.allowedUsers.includes(scope.operator))) {
      throw Error('Owner cannot approve channel replies');
    }
    this.assertActive();
    const input = record(value);
    if (typeof input.group !== 'string' || !channelId.test(input.group) ||
      typeof input.source !== 'string' || !sourceId.test(input.source) ||
      typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1600 || /[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(input.text) ||
      /<\/?at\b|\[\[notify:/i.test(input.text) || this.state.redact(input.text) !== input.text) throw Error('Invalid channel reply draft');
    const draft = { group: input.group, source: input.source, text: input.text };
    const text = fencedPreview(draft.text);
    if (!text) throw Error('Reply draft cannot be shown exactly');
    const checked = await this.port.inspectChannelSource(draft.group, draft.source, scope.tenant, deadline);
    this.assertActive();
    if (!checked || Date.now() >= deadline) throw Error('Could not verify the original group message');
    const group = fencedPreview([checked.name.slice(0, 120), draft.group, draft.source].join('\n'));
    if (!group) throw Error('Could not preview the reply target');
    return this.state.transaction(() => {
      const now = Date.now(), expires = now + this.config.approvalTimeoutSeconds * 1000;
      const staged = this.state.channelReplies.stage(scope, draft, checked.revision, expires, now);
      if (staged.delivery) this.state.channelReplyPreview(staged.delivery, scope.chat,
        ['群回复待确认', group, '回复正文', text,
          '请在截止前引用这条预览并发送：', fencedPreview('/channel-reply-confirm ' + staged.id),
          '截止 ' + displayDeadline(expires)].join('\n\n'));
      return { id: staged.id, status: staged.status };
    });
  }

  recover(): void {
    const scope = this.admission.scope;
    const store = this.state.channelReplies;
    this.state.transaction(() => {
      for (const receipt of store.interruptedConfirmations(scope)) {
        const draft = store.get(scope, receipt.draft);
        if (draft) this.state.send(scope.chat, '上次确认在网关停机时中断 · ' + receipt.draft + '\n' + this.summary(draft),
          { replyTo: receipt.event });
        store.clearConfirmation(scope, receipt.event);
      }
    });
  }

  receive(message: IncomingMessage) {
    const scope = this.admission.scope;
    if (!this.config.enableGroups || this.closing || !isMaintenanceOwner(scope, this.config, message) ||
      (this.config.allowedTenant && this.config.allowedTenant !== message.tenant)) return { status: 'ignored' as const };
    const parsed = command.exec(message.text.trim());
    const confirm = parsed?.[1]?.toLowerCase() === 'confirm';
    const id = parsed?.[2]?.toLowerCase();
    const validInput = Boolean(id && !message.unsupported && !message.attachment && !message.imageKeys?.length);
    const newEvent = this.state.transaction(() => {
      if (!this.state.remember(message)) return false;
      const draft = validInput && confirm && id ? this.state.channelReplies.get(scope, id) : undefined;
      if (draft?.status === 'pending' && draft.preview && draft.preview === message.parentId && draft.expires > Date.now()) {
        this.state.channelReplies.retainConfirmation(scope, message.id, draft.id, draft.preview);
      }
      return true;
    });
    if (!newEvent) return { status: 'duplicate' as const };
    if (!validInput || !id) {
      this.notice(message, '请引用预览并发送 /channel-reply-confirm 草稿编号，或发送 /channel-reply-status 草稿编号。');
      return { status: 'channel-reply' as const };
    }
    this.track(this.handle(message, id, confirm).catch(() => {
      this.notice(message, '暂时无法确认群回复的状态。请通过 /channel-reply-status 核对。');
    }));
    return { status: 'channel-reply' as const };
  }

  private async handle(message: IncomingMessage, id: string, confirm: boolean): Promise<void> {
    const scope = this.admission.scope;
    const store = this.state.channelReplies;
    const draft = store.get(scope, id);
    if (!draft) { this.notice(message, '未找到你的群回复草稿。'); return; }
    if (!confirm || draft.status !== 'pending' || draft.expires <= Date.now()) {
      if (draft.status === 'accepted') await this.readback(draft);
      this.notice(message, this.summary(store.get(scope, id) ?? draft));
      return;
    }
    this.assertActive();
    if (!draft.preview || draft.preview !== message.parentId) {
      this.notice(message, '请直接引用这条草稿的预览消息确认。');
      return;
    }
    const checked = await this.port.inspectChannelSource(draft.group, draft.source, scope.tenant, draft.expires);
    this.assertActive();
    if (checked?.revision !== draft.revision || replyDigest(draft.text) !== draft.digest || this.state.redact(draft.text) !== draft.text) {
      store.stale(scope, id);
      this.notice(message, '原消息或群权限已变化。请重新提交草稿。');
      return;
    }
    if (store.claim(scope, id, draft.preview, Date.now())) {
      try {
        const reply = await this.port.sendChannelReply(draft, id, draft.expires, () => this.assertActive());
        store.accepted(scope, id, reply);
      } catch (error) {
        if (error instanceof ChannelReplyNotSent) store.notSent(scope, id);
        // Other failures retain the durable send intent and require inspection.
      }
      const accepted = store.get(scope, id);
      if (accepted?.status === 'accepted') await this.readback(accepted);
    }
    const current = store.get(scope, id) ?? draft;
    this.notice(message, this.summary(current.status === 'pending' ? store.competing(scope, current) ?? current : current));
  }

  private async readback(draft: ChannelReply): Promise<void> {
    if (!draft.reply) return;
    try {
      if (await this.port.verifyChannelReply(draft, draft.reply, draft.digest)) {
        this.state.channelReplies.sent(this.admission.scope, draft.id, draft.reply);
      }
    } catch { /* Retain the provider reply ID for a read-only status check. */ }
  }

  private summary(draft: ChannelReply): string {
    if (draft.status === 'sent') return '飞书已确认回复 · ' + draft.reply;
    if (draft.status === 'accepted') return '飞书已接受请求，回复仍待回读核对 · ' + draft.reply;
    if (draft.status === 'sending') return '群回复发送结果未确认 · ' + draft.id + '\n请查看原消息的回复串。此草稿不会自动重发。';
    if (draft.status === 'not_sent') return '已确认未发送。若要再试，请重新提交草稿并确认。';
    if (draft.status === 'stale') return '原消息、群权限或有效草稿已变化。这次确认已失效。';
    return draft.expires <= Date.now() ? '群回复预览已过期。' : '群回复等待本人引用预览确认 · ' + draft.id;
  }

  private notice(message: IncomingMessage, text: string): void {
    this.state.transaction(() => {
      this.state.send(message.chat, text, { replyTo: message.id });
      this.state.channelReplies.clearConfirmation(this.admission.scope, message.id);
    });
  }
}
