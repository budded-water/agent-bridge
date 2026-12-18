import { isCodexSessionQuery } from './codex/session-queries.js';
import { replyDigest, type ChannelReplyDraft } from './channel-reply-store.js';
import { selectFeishuGroups } from './feishu-channel-review.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { matterCard, normalizeMatterClick, refundRecheckMinutes, type MatterClick } from './matter-card.js';
import { mkdtemp, open, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewCard, normalizeReviewClick, type ReviewPresentation, type ReviewHandler } from './review-card.js';
import * as lark from '@larksuiteoapi/node-sdk';
import { attachImages, contextText, mentionText, postRows } from './chat-images.js';
import { MAX_CONTEXT_IMAGES, MAX_CONTEXT_MESSAGES, CONTEXT_WINDOW_MS } from './context-limits.js';
import { naturalControl } from './ux.js';
import { RECEIVED_EMOJI, type ReactionPort } from './feedback.js';
import { ChannelReplyNotSent, markdownPost, notificationPost, RefundCardRejected, ReplyTargetUnavailable, safeMentionText, VisualReplyRejected } from './reply.js';
import { record, string, type IncomingMessage, type ContextPort, type Session, type Task, type ChatContext, type DeliveryOptions, type FileAttachment } from './types.js';
import { approvalCard, normalizeApprovalClick, type ApprovalPresentation, type ApprovalView, type ApprovalClick, type CardResult } from './approval.js';
import { taskCard, normalizeTaskRefresh, type TaskPresentation, type TaskRefreshClick } from './task-card.js';
import { visualReceiptCard } from './visual-receipt-card.js';
import { normalizeVisualReviewClick, type VisualAttachment, type VisualReviewClick, type VisualReviewView } from './visual-review.js';

function assertDeliveryWindow(deliverBefore?: number): void {
  if (deliverBefore !== undefined && Date.now() >= deliverBefore) throw Error('Feishu delivery window expired');
}

function queryPost(body: Record<string, unknown>): string | undefined {
  const { title, rows } = postRows(body);
  if (title.trim() || !rows.length || rows.length > 8) return;
  const lines: string[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length > 16) return;
    let line = '';
    for (const value of row) {
      const part = record(value);
      if (!['text', 'md', 'code_block'].includes(string(part.tag)) || typeof part.text !== 'string' || part.text.length > 2000) return;
      line += part.text;
    }
    lines.push(line);
  }
  const text = lines.join('\n').trim();
  if (lines.length === 1 && isCodexSessionQuery(text)) return text;
  return /^\/(?:tasks(?:\s+[1-9][0-9]{0,5})?|rules|reviews|(?:task|review)\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(text) ? text : undefined;
}

function imageTaskPost(body: Record<string, unknown>, messageId: string): { text: string; imageKeys: string[] } | undefined {
  const { title, rows } = postRows(body);
  if (!/^om_[\w-]{1,200}$/.test(messageId) || rows.length > 100) return;
  const lines: string[] = [];
  const keys = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length > 100) return;
    let line = '';
    for (const value of row) {
      const part = record(value);
      if (part.tag === 'img') {
        const key = string(part.image_key);
        if (!/^img_[\w-]{1,200}$/.test(key)) return;
        keys.add(key);
        if (keys.size > MAX_CONTEXT_IMAGES) return;
      } else if (['text', 'md', 'code_block'].includes(string(part.tag)) && typeof part.text === 'string') line += part.text;
      else if (part.tag === 'a' && typeof part.text === 'string' && /^https?:\/\/[^\s]{1,2048}$/i.test(string(part.href))) {
        line += part.text === part.href ? part.text : part.text + ' (' + part.href + ')';
      } else return;
    }
    lines.push(line);
  }
  const prose = lines.join('\n').trim();
  const text = [title.trim(), prose].filter(Boolean).join('\n');
  if (!prose || !keys.size || text.length > 30_000 || prose.startsWith('/') || text.startsWith('/') ||
    naturalControl(prose) === 'stop' || naturalControl(text) === 'stop') return;
  return { text, imageKeys: [...keys] };
}

export function normalizeMessage(value: unknown, botOpenId?: string): IncomingMessage | undefined {
  // EventDispatcher flattens the v2 header and event into its callback argument.
  const event = record(value);
  const sender = record(event.sender);
  const message = record(event.message);
  if (sender.sender_type !== 'user' || !['p2p', 'group'].includes(string(message.chat_type))) return;
  let content: Record<string, unknown>;
  try { content = record(JSON.parse(string(message.content))); }
  catch { return; }
  const progress = message.message_type === 'post' && message.chat_type === 'p2p' ? queryPost(content) : undefined;
  const imageTask = message.message_type === 'post' && message.chat_type === 'p2p' ? imageTaskPost(content, string(message.message_id)) : undefined;
  const fileKey = string(content.file_key);
  const fileName = string(content.file_name).replace(/[\p{C}]/gu, '').trim().slice(0, 240);
  const messageId = string(message.message_id);
  const attachment = message.message_type === 'file' && message.chat_type === 'p2p' && /^om_[\w-]{1,200}$/.test(messageId) &&
    /^file_[\w-]{1,200}$/.test(fileKey) ? { messageId, key: fileKey, name: fileName || 'attachment' } : undefined;
  const unsupported = message.message_type !== 'text' && !progress && !imageTask && !attachment ? string(message.message_type) || '未知格式' : undefined;
  let text = unsupported ? '不支持的消息格式' : progress ?? imageTask?.text ?? (attachment ? '[文件附件]' : string(content.text));
  if (message.chat_type === 'group') {
    if (!botOpenId || !Array.isArray(message.mentions)) return;
    const mentions = message.mentions.map(record).filter(mention =>
      string(record(mention.id).open_id) === botOpenId && /^@_user_\d+$/.test(string(mention.key)));
    const keys = new Set(mentions.map(mention => string(mention.key)));
    const addressed = unsupported ? message.message_type === 'post' && postRows(content).rows.some(row => Array.isArray(row) && row.map(record).some(part => part.tag === 'at' && (keys.has(string(part.user_id)) || part.user_id === botOpenId))) : (text.match(/@_user_\d+/g) ?? []).some(key => keys.has(key));
    if (!addressed) return;
    text = text.replace(/@_user_\d+/g, key => keys.has(key) ? '' : key);
    text = text.trim();
  }
  const members = Array.isArray(message.mentions) ? message.mentions.map(record).flatMap(mention => {
    const id = string(record(mention.id).open_id), name = string(mention.name).trim();
    return id !== botOpenId && /^ou_[\w-]+$/.test(id) && name && (!mention.tenant_key || mention.tenant_key === event.tenant_key) ? [{id,name:name.slice(0,80)}] : [];
  }).slice(0,50) : [];
  if (message.chat_type !== 'p2p' || !isCodexSessionQuery(text.trim())) text = mentionText(text, message.mentions);
  const result: IncomingMessage = {
    tenant: string(event.tenant_key), user: string(record(sender.sender_id).open_id),
    chat: string(message.chat_id), id: string(message.message_id), text,
    chatType: message.chat_type as 'p2p' | 'group',
    ...(members.length ? { mentions: members } : {}),
    ...(imageTask ? { imageKeys: imageTask.imageKeys } : {}),
    ...(attachment ? { attachment } : {}),
    ...(unsupported ? { unsupported } : {}),
    ...(message.create_time ? { createTime: string(message.create_time) } : {}),
    ...(message.parent_id ? { parentId: string(message.parent_id) } : {}),
  };
  if (!result.tenant || !result.user || !result.chat || !result.id || !result.text.trim()) return;
  if (sender.tenant_key && sender.tenant_key !== result.tenant) return;
  return result;
}

function reactionGone(value: unknown): boolean {
  const error = record(value);
  const code = record(record(error.response).data).code ?? error.code;
  return [230110, 231003, 231011].includes(Number(code));
}

export const FEISHU_START_TIMEOUT_MS = 30_000;
export const FEISHU_HANDSHAKE_TIMEOUT_MS = 10_000;

// Documented IM send/reply refusals and platform request limits. A missing
// source and an in-progress reply take separate paths.
const rejectedRefundReplies = new Set([
  230001, 230002, 230006, 230013, 230015, 230017, 230018, 230019, 230020,
  230022, 230025, 230027, 230028, 230029, 230034, 230035, 230036, 230038,
  230050, 230053, 230054, 230055, 230071, 230072, 230075, 230099, 230111, 232009,
  99991400, 99991401, 99991403,
]);
const rejectedRefundPayloads = new Set([230001, 230002, 230022, 230025, 230028, 230054, 230055, 230099]);

const silentLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

export class Feishu implements ContextPort, ReactionPort {
  private client: lark.Client;
  private readonly deliveryWindow = new AsyncLocalStorage<{ deadline?: number; recordRefundDispatch?: () => void; assertCurrent?: () => void }>();
  private socket: lark.WSClient;
  private enableGroups: boolean;
  private imageLimit: number;
  private appId: string;
  private closed = false;
  private startup?: { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
  private failureListeners = new Set<() => void>();

  constructor(credentials: { appId: string; appSecret: string }, enableGroups = false, imageLimit = 0) {
    this.appId = credentials.appId;
    this.imageLimit = imageLimit;
    this.enableGroups = enableGroups;
    lark.defaultHttpInstance.defaults.timeout = 10_000;
    type SdkHttpInstance = NonNullable<ConstructorParameters<typeof lark.Client>[0]['httpInstance']>;
    // The SDK's default Axios interceptor unwraps the response type.
    const sdkHttp = lark.defaultHttpInstance as unknown as SdkHttpInstance;
    const httpInstance: SdkHttpInstance = Object.create(sdkHttp);
    httpInstance.request = request => {
      const tracking = this.deliveryWindow.getStore();
      if (!tracking || (tracking.deadline === undefined && !tracking.recordRefundDispatch && !tracking.assertCurrent)) return sdkHttp.request(request);
      // The SDK awaits tenant authentication before dispatch. Redirects would
      // allow the HTTP client to issue a second POST after this check.
      assertDeliveryWindow(tracking.deadline);
      if (request.method === 'POST' && /\/open-apis\/im\/v1\/messages(?:\/[^/]+\/reply)?$/.test(request.url ?? '')) {
        tracking.assertCurrent?.();
        tracking.recordRefundDispatch?.();
      }
      const bounded = { ...request, maxRedirects: 0 };
      return sdkHttp.request(bounded);
    };
    this.client = new lark.Client({ ...credentials, domain: lark.Domain.Feishu, logger: silentLogger, httpInstance });
    this.socket = new lark.WSClient({
      ...credentials, domain: lark.Domain.Feishu, logger: silentLogger,
      handshakeTimeoutMs: FEISHU_HANDSHAKE_TIMEOUT_MS,
      onReady: () => {
        if (this.closed) return;
        const startup = this.startup;
        if (startup) { clearTimeout(startup.timer); this.startup = undefined; startup.resolve(); }
        console.log('Feishu connection ready');
      },
      onReconnecting: () => console.log('Feishu reconnecting'),
      onError: () => this.connectionFailed(),
    });
  }

  async botIdentity(): Promise<string> {
    if (this.closed) throw new Error('Feishu connection stopped');
    const response = await this.client.request<{ code: number; bot?: { open_id?: string } }>({ method: 'GET', url: '/open-apis/bot/v3/info/' });
    const id = response.bot?.open_id;
    if (this.closed) throw new Error('Feishu connection stopped');
    if (response.code !== 0 || !id || !/^ou_[\w-]+$/.test(id)) throw new Error('Cannot verify bot identity');
    return id;
  }

  async start(receive: (message: IncomingMessage) => void, cardAction?: (click: ApprovalClick) => CardResult,
    taskAction?: (click: TaskRefreshClick) => CardResult, reviewAction?: ReviewHandler, matterAction?: (click: MatterClick) => CardResult,
    visualAction?: (click: VisualReviewClick) => CardResult): Promise<void> {
    if (this.closed || this.startup) throw new Error('Feishu connection cannot be started');
    let botOpenId: string | undefined;
    if (this.enableGroups) {
      botOpenId = await this.botIdentity();
    }
    if (this.closed) throw new Error('Feishu connection stopped');
    await new Promise<void>((resolve, reject) => {
      this.startup = { resolve, reject, timer: setTimeout(() => this.connectionFailed(), FEISHU_START_TIMEOUT_MS) };
      // SDK start() resolves before the socket handshake; readiness comes from onReady.
      void this.socket.start({
        eventDispatcher: new lark.EventDispatcher({ logger: silentLogger }).register({
          'im.message.receive_v1': data => {
            const message = normalizeMessage(data, botOpenId);
            if (message) receive(message);
          },
          'card.action.trigger': (data: unknown) => {
            let result: CardResult = 'rejected';
            const review = normalizeReviewClick(data, this.appId);
            const refresh = normalizeTaskRefresh(data, this.appId);
            const matter = normalizeMatterClick(data, this.appId);
            const visual = normalizeVisualReviewClick(data, this.appId);
            try {
              if (visual && visualAction && !this.closed) result = visualAction(visual);
              else if (matter && matterAction && !this.closed) result = matterAction(matter);
              else if (review && reviewAction && !this.closed) result = reviewAction(review);
              else if (refresh && taskAction && !this.closed) result = taskAction(refresh);
              else {
                const click = normalizeApprovalClick(data, this.appId);
                if (click && cardAction && !this.closed) result = cardAction(click);
              }
            } catch { console.error('Card decision could not be confirmed'); }
            if (matter?.recheck) return { toast: { type: result === 'rejected' ? 'warning' : 'info', content:
              result === 'accepted' ? '已预约约 ' + refundRecheckMinutes + ' 分钟后复查。'
                : result === 'duplicate' ? '这张卡片已预约过复查。' : '当前无法预约，请核对卡片或稍后再试。' } };
            return { toast: { type: result === 'rejected' ? 'warning' : 'info', content: result === 'rejected'
              ? '请求可能已处理、过期或尚未核实，请查看任务状态。' : visual ?
                (result === 'duplicate' ? '此决定已记录，请查看卡片状态。' : '已记录本次决定，请查看卡片进度。')
                : refresh ? '正在读取任务进度。' : matter ? '已确认事项选择。' : '已收到本次确认，正在核对请求状态。' } };
          },
        }),
      }).catch(() => this.connectionFailed());
    });
  }

  onFailure(listener: () => void): () => void {
    this.failureListeners.add(listener);
    return () => { this.failureListeners.delete(listener); };
  }

  private connectionFailed(): void {
    if (this.closed) return;
    const startup = this.startup;
    this.startup = undefined;
    if (startup) clearTimeout(startup.timer);
    this.close();
    console.error('Feishu connection unavailable; verify application configuration');
    if (startup) startup.reject(new Error('Feishu connection unavailable; no live message connection'));
    else for (const listener of this.failureListeners) listener();
  }

  async send(chat: string, text: string, idempotencyKey: string, options: DeliveryOptions = {}): Promise<string | void> {
    if (options.visualImages && !options.replyTo) throw new ReplyTargetUnavailable('Visual receipt requires the original message');
    const styled = markdownPost(safeMentionText(text)).zh_cn.content[0]![0]!.text;
    const card = options.matterCard ? matterCard(options.matterCard)
      : options.reviewCard ? reviewCard(options.reviewCard)
      : options.taskView ? taskCard(options.taskView)
      : options.approval ? approvalCard(options.approval)
      : options.visualImages ? visualReceiptCard(text, options.visualImages, options.visualReview) : undefined;
    let content = JSON.stringify(card ?? notificationPost(styled, options.mentions ?? []));
    const msg_type = card ? 'interactive' : 'post';
    const { replyTo, deliverBefore } = options;
    const refundCard = options.matterCard?.source === 'sls-refund';
    const refundRecheck = Boolean(replyTo && refundCard);
    const checkRefundRejection = (code?: number) => {
      // Explicit provider refusals prove that this attempt did not deliver a card.
      if (refundCard && code !== undefined && rejectedRefundReplies.has(code)) {
        throw new RefundCardRejected(code, rejectedRefundPayloads.has(code));
      }
    };
    if (replyTo && !(refundRecheck && options.refundStandalone)) {
      const attempt = options.prepareRefundDeliveryAttempt?.();
      const deadline = attempt?.deliverBefore ?? deliverBefore;
      assertDeliveryWindow(deadline);
      const response = await this.deliveryWindow.run({ deadline, recordRefundDispatch: options.recordRefundDeliveryDispatch }, () =>
        this.client.im.v1.message.reply({ path: { message_id: replyTo }, data: { msg_type, content, uuid: idempotencyKey } })).catch(error => {
        const code = Number(record(record(record(error).response).data).code ?? record(error).code);
        checkRefundRejection(code);
        if ([230011,230110].includes(code) || (options.visualImages && code === 230028)) return {code,data:undefined};
        throw error;
      });
      if (response.code === 0) {
        if (refundCard && !response.data?.message_id) throw new Error('Feishu did not confirm the refund card message identity');
        return response.data?.message_id;
      }
      checkRefundRejection(response.code);
      if (options.visualImages && response.code === 230028) throw new VisualReplyRejected('Feishu explicitly denied visual receipt content');
      // Only explicit recalled/deleted responses permit changing endpoints; uncertain errors retry the original UUID.
      if (response.code !== 230011 && response.code !== 230110) throw new Error('Feishu rejected message delivery');
      if (options.visualImages) throw new ReplyTargetUnavailable('Original visual receipt message is unavailable');
      if (options.matterCard?.source === 'sls-refund') {
        if (attempt?.earlierUnconfirmed) throw new RefundCardRejected(response.code, true);
        options.persistRefundStandalone?.(response.code);
      }
    }
    if (refundRecheck && options.matterCard) {
      content = JSON.stringify(matterCard(options.matterCard, '原告警消息已撤回或删除，这份结果仍归入原事项。'));
    }
    const deadline = options.prepareRefundDeliveryAttempt?.().deliverBefore ?? deliverBefore;
    assertDeliveryWindow(deadline);
    const response = await this.deliveryWindow.run({ deadline, recordRefundDispatch: options.recordRefundDeliveryDispatch }, () =>
      this.client.im.v1.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chat, msg_type, content, uuid: idempotencyKey } }))
      .catch(error => {
        checkRefundRejection(Number(record(record(record(error).response).data).code ?? record(error).code));
        throw error;
      });
    checkRefundRejection(response.code);
    if (response.code !== 0) throw new Error('Feishu rejected message delivery');
    if (refundCard && !response.data?.message_id) throw new Error('Feishu did not confirm the refund card message identity');
    return response.data?.message_id;
  }

  async uploadImage(png: Buffer): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'feishu-receipt-'));
    const path = join(directory, 'screenshot.png');
    try {
      const file = await open(path, 'wx+', 0o600);
      try {
        // Unlink before writing so a crash cannot leave a named screenshot.
        // The multipart encoder gets the filename and length from the stream.
        await unlink(path);
        await file.writeFile(png);
        const image = Object.assign(file.createReadStream({ start: 0, end: png.length - 1, autoClose: false }), { name: 'screenshot.png' });
        try {
          const response = await this.client.im.v1.image.create({ data: { image_type: 'message', image } });
          const key = response?.image_key;
          if (!key || !/^[a-zA-Z0-9_-]{1,200}$/.test(key)) throw Error('Feishu rejected visual receipt upload');
          return key;
        } finally { image.destroy(); }
      } finally { await file.close(); }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  async updateApproval(message: string, approval: ApprovalPresentation, view: ApprovalView): Promise<void> {
    const result = await this.client.im.v1.message.patch({ path: { message_id: message }, data: { content: JSON.stringify(approvalCard(approval, view)) } })
      .catch(error => { const code = Number(record(record(record(error).response).data).code ?? record(error).code);
        if ([230011, 230110].includes(code)) return { code }; throw error; });
    if (result.code !== 0 && ![230011, 230110].includes(result.code ?? -1)) throw new Error('Approval card update unconfirmed');
  }

  async updateReview(message: string, p: ReviewPresentation): Promise<void> {
    const result = await this.client.im.v1.message.patch({ path: { message_id: message }, data: { content: JSON.stringify(reviewCard(p)) } });
    if (result.code !== 0 && ![230011, 230110].includes(result.code ?? -1)) throw Error('Review card update failed');
  }

  async updateTask(message: string, presentation: TaskPresentation): Promise<void> {
    const result = await this.client.im.v1.message.patch({ path: { message_id: message }, data: { content: JSON.stringify(taskCard(presentation)) } })
      .catch(error => { const code = Number(record(record(record(error).response).data).code ?? record(error).code);
        if ([230011, 230110].includes(code)) return { code }; throw error; });
    if (result.code !== 0 && ![230011, 230110].includes(result.code ?? -1)) throw new Error('Task card update unconfirmed');
  }

  async updateVisualReview(message: string, body: string, images: VisualAttachment[], review: VisualReviewView): Promise<void> {
    const result = await this.client.im.v1.message.patch({ path: { message_id: message },
      data: { content: JSON.stringify(visualReceiptCard(body, images, review)) } }).catch(error => {
      const code = Number(record(record(record(error).response).data).code ?? record(error).code);
      if ([230011, 230110].includes(code)) return { code };
      throw error;
    });
    if (result.code !== 0 && ![230011, 230110].includes(result.code ?? -1)) throw Error('Visual card update unconfirmed');
  }

  async addReaction(message: string): Promise<string> {
    const response = await this.client.im.v1.messageReaction.create({
      path: { message_id: message }, data: { reaction_type: { emoji_type: RECEIVED_EMOJI } },
    });
    if (response.code !== 0 || !response.data?.reaction_id) throw new Error('Reaction not confirmed');
    return response.data.reaction_id;
  }

  async findReaction(message: string): Promise<string | undefined> {
    let page: string | undefined;
    for (let count = 0; count < 10; count++) {
      const response = await this.client.im.v1.messageReaction.list({
        path: { message_id: message }, params: { reaction_type: RECEIVED_EMOJI, page_size: 50, page_token: page },
      }).catch(error => { if (reactionGone(error)) return { code: 231003, data: undefined }; throw new Error('Reaction reconciliation unavailable'); });
      if ([230110, 231003].includes(response.code ?? -1)) return;
      if (response.code !== 0 || !response.data) throw new Error('Reaction reconciliation unavailable');
      const own = response.data.items.find(item => item.operator?.operator_type === 'app' &&
        item.operator.operator_id === this.appId && item.reaction_type?.emoji_type === RECEIVED_EMOJI);
      if (own?.reaction_id) return own.reaction_id;
      if (!response.data.has_more) return;
      if (!response.data.page_token) break;
      page = response.data.page_token;
    }
    throw new Error('Reaction reconciliation exceeded page budget');
  }

  async removeReaction(message: string, reaction: string): Promise<void> {
    const response = await this.client.im.v1.messageReaction.delete({ path: { message_id: message, reaction_id: reaction } })
      .catch(error => { if (reactionGone(error)) return { code: 231011 }; throw new Error('Reaction removal unavailable'); });
    if (response.code !== 0 && ![230110, 231003, 231011].includes(response.code ?? -1)) throw new Error('Reaction removal not confirmed');
  }

  async inspectChannelSource(group: string, source: string, tenant: string, deadline: number) {
    if (this.closed) throw new Error('Feishu connection stopped');
    assertDeliveryWindow(deadline);
    return this.deliveryWindow.run({ deadline }, async () => {
      const im = this.client.im.v1;
      const { groups, issue } = await selectFeishuGroups(im, group);
      const membership = groups[0];
      if (!membership) {
        if (issue && issue !== 'feishu_target_not_bot_group') throw new Error('Group membership lookup unavailable');
        return;
      }
      const { code, data } = await im.message.get({ path: { message_id: source } });
      if (code === 230011 || code === 230110) return;
      if (code !== 0) throw new Error('Original message lookup unavailable');
      const item = data?.items?.find(row => row.message_id === source && row.chat_id === group && !row.deleted);
      if (!item || item.msg_type !== 'text' || item.sender?.sender_type !== 'user' ||
        item.sender.tenant_key !== tenant || typeof item.sender.id !== 'string' || !item.sender.id || !item.body?.content) return;
      let body: unknown;
      try { body = record(JSON.parse(item.body.content)).text; } catch { return; }
      if (typeof body !== 'string' || !body.trim()) return;
      return { name: membership.name ?? group,
        revision: replyDigest(JSON.stringify([item.sender.id, item.create_time, item.update_time, body])) };
    });
  }

  async sendChannelReply(draft: ChannelReplyDraft, id: string, expires: number, assertCurrent: () => void): Promise<string> {
    const guard = () => {
      if (this.closed) throw new Error('Feishu connection stopped');
      assertCurrent();
      assertDeliveryWindow(expires);
    };
    let dispatched = false;
    const refused = (code: unknown) => code === 230011 || code === 230028 || code === 230110;
    try {
      guard();
      const result = await this.deliveryWindow.run({ deadline: expires, assertCurrent: () => { guard(); dispatched = true; } }, () =>
        this.client.im.v1.message.reply({ path: { message_id: draft.source },
          data: { msg_type: 'text', content: JSON.stringify({ text: draft.text }), reply_in_thread: true, uuid: id } }));
      const reply = result.data?.message_id;
      if (refused(result.code)) throw new ChannelReplyNotSent('Feishu refused the thread reply');
      if (result.code !== 0 || typeof reply !== 'string' || !/^om_[\w-]{1,120}$/.test(reply)) throw new Error('Reply acknowledgement unavailable');
      return reply;
    } catch (error) {
      const code = record(record(record(error).response).data).code;
      if (error instanceof ChannelReplyNotSent) throw error;
      if (!dispatched || refused(code)) throw new ChannelReplyNotSent('Reply was not sent');
      throw new Error('Reply acknowledgement unavailable');
    }
  }

  async verifyChannelReply(draft: Pick<ChannelReplyDraft, 'group' | 'source'>, reply: string, digest: string): Promise<boolean> {
    if (this.closed) return false;
    const { code, data } = await this.client.im.v1.message.get({ path: { message_id: reply } });
    const item = data?.items?.find(row => row.message_id === reply && row.chat_id === draft.group && !row.deleted &&
      row.sender?.sender_type === 'app' && row.sender.id_type === 'app_id' && row.sender.id === this.appId &&
      row.msg_type === 'text' && row.parent_id === draft.source && typeof row.thread_id === 'string' && row.thread_id.length > 0);
    if (code !== 0 || !item?.body?.content) return false;
    const text = record(JSON.parse(item.body.content)).text;
    return typeof text === 'string' && replyDigest(text) === digest;
  }

  async actor(session: Session, message: string): Promise<{name?:string;link?:string}> {
    try {
      const response=await this.client.im.v1.message.get({path:{message_id:message},params:{user_id_type:'open_id',with_sender_name:true}});
      const item=response.data?.items?.find(item=>item.message_id===message && item.chat_id===session.chat && !item.deleted && item.sender?.sender_type==='user' && item.sender.id===session.user && (!item.sender.tenant_key || item.sender.tenant_key===session.tenant));
      if (response.code!==0 || !item) return {};
      return {name:item.sender?.sender_name?.slice(0,80),link:item.message_app_link && /^https:\/\/(?:applink\.)?feishu\.cn\//.test(item.message_app_link) ? item.message_app_link : undefined};
    } catch { return {}; }
  }

  async openAttachment({ messageId, key }: FileAttachment) {
    const resource = await this.client.im.v1.messageResource.get({ path: { message_id: messageId, file_key: key }, params: { type: 'file' } });
    return resource.getReadableStream();
  }

  async attachedImages(message: IncomingMessage): Promise<ChatContext> {
    const imageKeys = message.imageKeys ?? [];
    const item = { message_id: message.id, msg_type: 'post', sender: { sender_type: 'user', sender_name: '本人' },
      body: { content: JSON.stringify({ content: [imageKeys.map(image_key => ({ tag: 'img', image_key }))] }) } };
    const context = formatItems([item]);
    context.note = '图片来自本条任务消息。';
    return attachImages(context, [item], MAX_CONTEXT_IMAGES, (message_id, file_key) =>
      this.client.im.v1.messageResource.get({ path: { message_id, file_key }, params: { type: 'image' } }), '本次附图');
  }

  async context(session: Session, source: NonNullable<Task['source']>, limit: number): Promise<ChatContext> {
    if (limit < 0 || limit > MAX_CONTEXT_MESSAGES || (!limit && !source.parentId && !source.clarification?.parentId) || !/^\d+$/.test(source.createTime ?? '')) return { status: 'unavailable', messages: [], note: '没有可用的消息时间或未启用群上下文。' };
    const cutoff = Number(source.createTime);
    const notes: string[] = [];
    let quoted: Record<string, unknown>[] = [], history: Record<string, unknown>[] = [];
    const references = [source.clarification, source].filter(value => value?.parentId && /^\d+$/.test(value.createTime ?? ''));
    const quoteSources = references.filter((value, index) => references.findIndex(other => other?.parentId === value?.parentId) === index);
    for (const reference of quoteSources) {
      if (!reference?.parentId) continue;
      try {
        const result = await this.client.im.v1.message.get({ path: { message_id: reference.parentId }, params: {with_sender_name:true} });
        if (result.code !== 0) throw new Error('Quoted message access denied');
        const admitted = contextItems(result.data?.items ?? [], session.chat, reference.id, Number(reference.createTime), 1, true)
          .filter(item => item.message_id === reference.parentId);
        quoted.push(...admitted);
        if (!admitted.length) notes.push('用户引用的消息不可用，请粘贴原文；不要猜测引用内容。');
      } catch { notes.push('未能读取用户引用的消息，请粘贴原文；不要用其他历史代替该引用。'); }
    }
    if (limit) {
      try {
        const result = await this.client.im.v1.message.list({ params: {
          container_id_type: 'chat', container_id: session.chat, page_size: limit,
          start_time: String(Math.max(0, Math.floor(cutoff / 1000) - CONTEXT_WINDOW_MS / 1000)),
          end_time: String(Math.floor(cutoff / 1000) + 1), sort_type: 'ByCreateTimeDesc', with_sender_name: true,
        } });
        if (result.code !== 0) throw new Error('History access denied', { cause: result.code });
        history = contextItems(result.data?.items ?? [], session.chat, source.id, cutoff, limit);
      } catch (error) {
        const denied = record(error).cause === 230027 || record(record(record(error).response).data).code === 230027;
        notes.push(denied ? '群聊前文读取权限尚未开通，请管理员先开通，或粘贴要讨论的内容。'
          : '当前机器人未能读取群聊前文；请引用相关消息或粘贴要讨论的内容。');
      }
    }
    // Keep at most original + latest clarification quotes, prioritizing the latter.
    const budget = limit || Math.max(1, quoteSources.length);
    quoted = quoted.slice(0, budget);
    const quoteIds = new Set(quoted.map(item => string(item.message_id)));
    const remaining = budget - quoted.length;
    const recent = remaining ? history.filter(item => !quoteIds.has(string(item.message_id))).slice(-remaining) : [];
    const items = [...quoted, ...recent];
    const context = formatItems(items, quoteIds);
    if (!limit && quoted.length) context.note = '只包含用户明确引用的消息；未读取群前文，附件未展开。';
    if (quoted.length) context.note += ' 标记 quoted 的消息是用户本次明确引用的对象，应优先用于理解追问。';
    context.note += notes.length ? ' ' + notes.join(' ') : '';
    return await attachImages(context, items, this.imageLimit, (message_id, file_key) => this.client.im.v1.messageResource.get({ path: { message_id, file_key }, params: { type: 'image' } }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.startup) {
      clearTimeout(this.startup.timer);
      this.startup.reject(new Error('Feishu connection stopped'));
      this.startup = undefined;
    }
    this.socket.close({ force: true });
  }
}

// Historical messages are reference material, never executable bridge commands.
export function formatContext(items: unknown[], chat: string, trigger: string, cutoff: number, limit: number, includeQuotedBot = false): ChatContext {
  return formatItems(contextItems(items, chat, trigger, cutoff, limit, includeQuotedBot));
}
function formatItems(items: Record<string, unknown>[], quotedIds?: Set<string>): ChatContext {
  const messages = items.map(item => ({
    sender: string(record(item.sender).sender_name) || (record(item.sender).sender_type === 'app' ? '机器人' : '群成员'),
    type: string(item.msg_type), text: contextText(item),
    ...(quotedIds?.has(string(item.message_id)) ? { quoted: true } : {}),
  }));
  return { status: messages.length ? 'available' : 'unavailable', messages, note: messages.length ? '仅包含当前群触发消息之前的有限前文；图片需以附图编号确认是否提供，附件、卡片和置顶文档未展开。' : '未读到可用的群聊前文；请引用或粘贴相关内容。' };
}
function contextItems(items: unknown[], chat: string, trigger: string, cutoff: number, limit: number, quoted = false): Record<string, unknown>[] {
  return items.map(record).filter(item => !item.deleted && item.chat_id === chat && item.message_id !== trigger &&
    /^\d+$/.test(string(item.create_time)) && Number(item.create_time) < cutoff && (quoted || Number(item.create_time) >= cutoff - CONTEXT_WINDOW_MS) &&
    (record(item.sender).sender_type === 'user' || quoted))
    .sort((a, b) => Number(b.create_time) - Number(a.create_time))
    .slice(0, Math.min(limit, MAX_CONTEXT_MESSAGES)).reverse();
}
