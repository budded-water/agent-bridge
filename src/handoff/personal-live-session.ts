import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codexLiveQuery, codexThreadId } from '../codex/session-queries.js';
import { LocalCodexRejection, type connectLocalCodex } from '../codex/local-socket.js';
import type { ThreadReadParams } from '../codex/generated/v2/ThreadReadParams.js';
import type { ThreadTurnsListParams } from '../codex/generated/v2/ThreadTurnsListParams.js';
import type { TurnInterruptParams } from '../codex/generated/v2/TurnInterruptParams.js';
import type { TurnSteerParams } from '../codex/generated/v2/TurnSteerParams.js';
import { record } from '../types.js';

export type LiveCodexClient = Awaited<ReturnType<typeof connectLocalCodex>>;
type LiveCodexBinding = { threadId: string; directory: string };
export const personalCodexCommand = /^\/codex-(?:sessions?|session-id|queue)(?:\s|$)/u;
export const liveCodexCommand = /^\/codex-(?:live|steer|stop)(?:\s|$)/u;
export const liveCodexHelp = [
  '/codex-live 别名 查看当前轮', '/codex-steer 别名 轮次ID 指令 补充当前轮', '/codex-stop 别名 轮次ID 停止当前轮',
].join('\n');

export function parseLiveCodexCommand(command: string) {
  const liveAlias = codexLiveQuery.exec(command.trimEnd())?.[1];
  if (liveAlias) return { action: 'live', alias: liveAlias } as const;
  const match = /^\/codex-(steer|stop)[ \t]+([a-z0-9][a-z0-9_-]{0,39})[ \t]+([a-fA-F0-9-]{36})(?:(?:\r?\n|[ \t])([\s\S]*))?$/u.exec(command);
  if (!match) return;
  const [, action, alias, turn, text] = match;
  if (!alias || !turn || !codexThreadId.test(turn)) return;
  if (action === 'stop' && !text?.trim()) return { action, alias, turn: turn.toLowerCase() } as const;
  if (action === 'steer' && text?.trim() && text.length <= 4000) return { action, alias, turn: turn.toLowerCase(), text } as const;
}

async function recentTurns(client: LiveCodexClient, threadId: string, limit: number) {
  const result = record(await client.request('thread/turns/list', { threadId, limit, itemsView: 'notLoaded' } satisfies ThreadTurnsListParams));
  if (!Array.isArray(result.data)) throw new Error('Invalid local Codex turn list');
  return result.data.map(record);
}

export async function liveSessionState(client: LiveCodexClient, { threadId, directory }: LiveCodexBinding) {
  const result = record(await client.request('thread/read', { threadId, includeTurns: false } satisfies ThreadReadParams));
  const thread = record(result.thread);
  if (thread.id !== threadId || typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd) || realpathSync(thread.cwd) !== directory) {
    throw new Error('The local Codex thread does not match its registered directory');
  }
  const activity = record(thread.status).type;
  const turn = (await recentTurns(client, threadId, 1))[0];
  const activeTurn = activity === 'active' && turn?.status === 'inProgress' && typeof turn.id === 'string' && codexThreadId.test(turn.id)
    ? turn.id : undefined;
  return { activity, turn, activeTurn };
}

export function savedTerminal(turn: Record<string, unknown> | undefined): string | undefined {
  if (!turn || typeof turn.completedAt !== 'number' || !Number.isFinite(turn.completedAt) || turn.completedAt <= 0) return;
  switch (turn.status) {
    case 'interrupted': return '已停止';
    case 'completed': return '已完成';
    case 'failed': return '执行失败';
  }
}

export function liveSessionText(alias: string, { activity, turn, activeTurn }: Awaited<ReturnType<typeof liveSessionState>>): string {
  const terminal = savedTerminal(turn);
  const headline = `Codex 会话 · ${alias}`;
  if (activeTurn) return [headline, '当前活动 · 正在运行', `当前轮次 · ${activeTurn}`,
    `/codex-steer ${alias} ${activeTurn} 补充要求`, `/codex-stop ${alias} ${activeTurn}`].join('\n');
  const status = activity === 'idle' ? '当前活动 · 空闲' : '当前活动 · 暂时无法核对运行轮次';
  return [headline, status, ...(terminal && typeof turn?.id === 'string' ? [`最近一轮 · ${terminal} · ${turn.id}`] : [])].join('\n');
}

export function steerLiveTurn(client: LiveCodexClient, threadId: string, turnId: string, text: string) {
  return client.request<{ turnId: string }>('turn/steer', {
    threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }],
  } satisfies TurnSteerParams);
}

export async function interruptLiveTurn(client: LiveCodexClient, threadId: string, turnId: string) {
  const acknowledgement = await client.request('turn/interrupt', { threadId, turnId } satisfies TurnInterruptParams);
  if (!acknowledgement || typeof acknowledgement !== 'object' || Array.isArray(acknowledgement) || Object.keys(acknowledgement).length) {
    throw new Error('Malformed Codex interrupt acknowledgement');
  }
}

export function staleLiveTurn(error: unknown, turn: string): boolean {
  return error instanceof LocalCodexRejection && error.code === -32600 && typeof error.reason === 'string' &&
    (error.reason === 'no active turn to steer' || error.reason === 'no active turn to interrupt' ||
      error.reason.startsWith(`expected active turn id \`${turn}\` but found `));
}

export async function confirmLiveStop(client: LiveCodexClient, threadId: string, turnId: string, ownsGateway: () => boolean) {
  for (let attempt = 0; attempt < 12 && ownsGateway(); attempt++) {
    const terminal = savedTerminal((await recentTurns(client, threadId, 5)).find(turn => turn.id === turnId));
    if (terminal) return terminal;
    if (attempt < 11) await delay(250);
  }
}
