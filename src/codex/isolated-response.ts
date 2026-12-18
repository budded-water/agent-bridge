import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexClient } from './client.js';
import type { JsonValue } from './generated/serde_json/JsonValue.js';
import { toolDisabledConfig } from '../routing.js';
import { record, string, type CodexPort } from '../types.js';

type RoutingClient = CodexPort & { start(): Promise<void>; close(): Promise<void> };
const isolatedFeatures = {
  hooks: false,
  image_generation: false,
  view_image: false,
  sleep_tool: false,
  browser_use: false,
  browser_use_external: false,
  goals: false,
  default_mode_request_user_input: false,
};

export function isolatedResponseClient(executable: string): CodexClient {
  const args = [...Object.keys(isolatedFeatures).flatMap(feature => ['-c', 'features.' + feature + '=false']), '-c', 'notify=[]'];
  return new CodexClient(executable, args);
}

export type IsolatedResponseOptions = {
  serviceName: string;
  instructions: string;
  input: JsonValue;
  schema: JsonValue;
  timeoutMs: number;
};

async function respond(client: RoutingClient, cwd: string, options: IsolatedResponseOptions, signal: AbortSignal): Promise<string> {
  await client.start();
  signal.throwIfAborted();
  const [featureResponse, configResponse] = await Promise.all([
    client.request('experimentalFeature/list', { limit: 256 }),
    client.request('config/read', { includeLayers: false }),
  ]);
  const flags = record(featureResponse).data;
  const disabled = new Set(Array.isArray(flags) ? flags.map(record).filter(flag => flag.enabled === false).map(flag => string(flag.name)) : []);
  const rawConfig = record(record(configResponse).config);
  if (!Object.keys(isolatedFeatures).every(feature => disabled.has(feature)) ||
    !Array.isArray(rawConfig.notify) || rawConfig.notify.length !== 0) throw Error('Cannot verify isolated Codex routing settings');
  signal.throwIfAborted();
  const config = toolDisabledConfig(rawConfig);
  const started = await client.request<{ thread: { id: string } }>('thread/start', {
    cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', environments: [],
    config: { ...config, features: { ...record(config.features), ...isolatedFeatures }, notify: [] },
    developerInstructions: options.instructions,
    serviceName: options.serviceName,
  });
  const threadId = started.thread?.id;
  if (!threadId) throw Error('Invalid matter routing thread');
  signal.throwIfAborted();

  let answer: { turn: string; text: string } | undefined;
  let unexpectedItem = false;
  let resolve!: (value: { id: string; status: string }) => void;
  let reject!: (reason: Error) => void;
  const completed = new Promise<{ id: string; status: string }>((done, fail) => { resolve = done; reject = fail; });
  const removeNotification = client.onNotification(event => {
    if (event.params.threadId !== threadId) return;
    if (event.method === 'item/started' || event.method === 'item/completed') {
      const item = record(event.params.item);
      if (item.type !== 'userMessage' && item.type !== 'agentMessage' && item.type !== 'reasoning') unexpectedItem = true;
      if (event.method === 'item/completed' && item.type === 'agentMessage' &&
        (item.phase === 'final_answer' || item.phase == null)) {
        answer = { turn: string(event.params.turnId), text: string(item.text) };
      }
    }
    if (event.method === 'turn/completed') {
      const turn = record(event.params.turn);
      resolve({ id: string(turn.id), status: string(turn.status) });
    }
  });
  const removeRequest = client.onRequest(event => {
    unexpectedItem = true;
    client.reject(event.id, 'Isolated response cannot execute tools');
  });
  const removeExit = client.onExit(() => reject(Error('Isolated Codex process stopped')));
  try {
    // Subscribe before turn/start, including completion notifications that arrive before its response.
    const [launch, terminal] = await Promise.all([client.request<{ turn: { id: string } }>('turn/start', {
      threadId, cwd, approvalPolicy: 'never', effort: 'low',
      input: [{ type: 'text', text: JSON.stringify(options.input), text_elements: [] }], outputSchema: options.schema,
    }), completed]);
    if (!terminal.id || terminal.id !== launch.turn?.id || terminal.status !== 'completed' || answer?.turn !== terminal.id || unexpectedItem) {
      throw Error('Isolated Codex did not complete a clean turn');
    }
    return answer.text;
  } finally {
    removeNotification();
    removeRequest();
    removeExit();
  }
}

export async function isolatedResponse(client: RoutingClient, options: IsolatedResponseOptions, shutdown: AbortSignal): Promise<string> {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(options.timeoutMs)]);
  signal.throwIfAborted();
  const cwd = mkdtempSync(join(tmpdir(), 'feishu-isolated-codex-'));
  let abort!: () => void;
  const deadline = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([respond(client, cwd, options, signal), deadline]);
  } finally {
    signal.removeEventListener('abort', abort);
    try { await client.close(); }
    finally { rmSync(cwd, { recursive: true, force: true }); }
  }
}
