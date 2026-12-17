import * as lark from '@larksuiteoapi/node-sdk';
import type { ConversationReview, ReviewMessage, ReviewWindow } from './channel-review.js';
import { credentials } from './config.js';

type Im = lark.Client['im']['v1'];
type History = Pick<Im['message'], 'list'>;
type Inventory = Pick<Im['chat'], 'list'>;
export type FeishuReviewClient = { chat: Inventory; message: History };
type Group = { id: string; name?: string };
type Page<T> = { code?: number; data?: { items?: T[]; has_more?: boolean; page_token?: string } };
type GroupRow = NonNullable<NonNullable<Awaited<ReturnType<Inventory['list']>>['data']>['items']>[number];
type MessageRow = NonNullable<NonNullable<Awaited<ReturnType<History['list']>>['data']>['items']>[number];

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const groupId = /^oc_[a-zA-Z0-9]+$/;

export function feishuReviewClient(watch?: { until: number; signal: AbortSignal }): FeishuReviewClient {
  // The pinned SDK unwraps Axios responses. Bound both business reads and tenant authentication.
  const sdk = lark.defaultHttpInstance as unknown as lark.HttpInstance;
  const httpInstance: lark.HttpInstance = Object.create(sdk);
  function requestOptions() {
    watch?.signal.throwIfAborted();
    const timeout = watch ? Math.min(10_000, watch.until - Date.now()) : 10_000;
    if (timeout <= 0) throw new Error('Feishu review has ended');
    return { signal: watch?.signal, timeout, maxRedirects: 0 };
  }
  httpInstance.request = async request => sdk.request({ ...request, ...requestOptions() });
  httpInstance.post = async (url, data, request) => sdk.post(url, data, { ...request, ...requestOptions() });
  const client = new lark.Client({ ...credentials(), domain: lark.Domain.Feishu, logger, httpInstance });
  return { chat: client.im.v1.chat, message: client.im.v1.message };
}

async function readPages<T>(read: (token?: string) => Promise<Page<T>>, accept: (row: T) => void, signal?: AbortSignal) {
  let token: string | undefined;
  const visited = new Set<string>();
  for (let pages = 0; pages < 10; pages++) {
    if (signal?.aborted) return { pages, issue: 'feishu_review_stopped' };
    let response: Page<T>;
    try { response = await read(token); } catch { return { pages, issue: 'feishu_request_failed' }; }
    if (response.code !== 0) {
      const issue = Number.isSafeInteger(response.code) ? `feishu_api_${response.code}` : 'feishu_invalid_response';
      return { pages, issue };
    }
    if (!response.data || !Array.isArray(response.data.items) || typeof response.data.has_more !== 'boolean') {
      return { pages, issue: 'feishu_invalid_page' };
    }
    response.data.items.forEach(accept);
    if (!response.data.has_more) return { pages: pages + 1 };
    token = response.data.page_token;
    if (!token || visited.has(token)) return { pages: pages + 1, issue: 'feishu_invalid_cursor' };
    visited.add(token);
  }
  return { pages: 10, issue: 'feishu_page_limit' };
}

async function listGroups(api: Inventory, signal?: AbortSignal) {
  const groups = new Map<string, Group>();
  const { issue } = await readPages<GroupRow>(
    page_token => api.list({ params: { page_size: 50, page_token } }),
    row => {
      if (row.chat_id && groupId.test(row.chat_id) && row.chat_mode !== 'p2p' && (!row.chat_status || row.chat_status === 'normal')) {
        groups.set(row.chat_id, { id: row.chat_id, name: row.name });
      }
    }, signal,
  );
  return { groups: [...groups.values()], issue };
}

async function readGroup(api: History, group: Group, window: ReviewWindow, signal?: AbortSignal): Promise<ConversationReview> {
  const messages = new Map<string, ReviewMessage>();
  const issues = new Set<string>();
  const { pages, issue } = await readPages<MessageRow>(
    page_token => api.list({ params: {
      container_id_type: 'chat', container_id: group.id, page_size: 50, page_token,
      sort_type: 'ByCreateTimeAsc', with_sender_name: true,
      start_time: String(Math.floor(window.from / 1000)),
      end_time: String(Math.ceil(window.to / 1000)),
    } }),
    row => {
      if (row.chat_id !== group.id) { issues.add('feishu_conversation_mismatch'); return; }
      const at = Number(row.create_time);
      if (!row.create_time || !Number.isSafeInteger(at)) { issues.add('feishu_invalid_timestamp'); return; }
      if (at < window.from || at >= window.to || row.deleted) return;
      if (!row.message_id) { issues.add('feishu_missing_message_id'); return; }
      if (messages.has(row.message_id)) return;
      if (row.msg_type !== 'text') { issues.add('feishu_non_text_omitted'); return; }
      let text: unknown;
      try { text = JSON.parse(row.body?.content ?? '{}')?.text; } catch { /* Flag malformed text below. */ }
      if (typeof text !== 'string' || !text.trim()) { issues.add('feishu_unreadable_text'); return; }
      messages.set(row.message_id, { ref: row.message_id, at: new Date(at).toISOString(),
        author: row.sender?.sender_name, text });
    }, signal,
  );
  if (issue) issues.add(issue);
  return { conversation: group.id, name: group.name, coverage: pages === 0 ? 'unavailable' : issues.size ? 'partial' : 'complete',
    issues: [...issues], messages: [...messages.values()] };
}

export async function selectFeishuGroups(api: FeishuReviewClient, target: string, signal?: AbortSignal) {
  if (target !== 'all' && !groupId.test(target)) throw new Error('Use a Feishu chat ID or all');
  return target === 'all' ? await listGroups(api.chat, signal) : { groups: [{ id: target }], issue: undefined };
}

export async function reviewFeishuGroups(
  api: FeishuReviewClient, groups: readonly Group[], window: ReviewWindow, signal?: AbortSignal,
) {
  const conversations: ConversationReview[] = [];
  // Keep concurrent history reads bounded even when a bot is in many groups.
  for (let offset = 0; offset < groups.length && !signal?.aborted; offset += 4) {
    conversations.push(...await Promise.all(groups.slice(offset, offset + 4)
      .map(group => readGroup(api.message, group, window, signal))));
  }
  return conversations;
}

export async function reviewFeishu(api: FeishuReviewClient, target: string, window: ReviewWindow) {
  const { groups, issue } = await selectFeishuGroups(api, target);
  const conversations = await reviewFeishuGroups(api, groups, window);
  return { inventoryIssue: issue, conversations };
}
