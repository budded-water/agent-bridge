import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync, statSync, type Stats } from 'node:fs';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { record } from '../types.js';
import type { InitializeParams } from './generated/InitializeParams.js';
import { CODEX_VERSION } from './generated/version.js';

const clientName = 'codex_feishu_bridge';
const timeoutMs = 5_000;

export class LocalCodexRejection extends Error {
  constructor(readonly code: unknown, readonly reason: unknown) {
    super('The local Codex app-server rejected the request');
  }
}

// Darwin's ACL constants are defined by sys/acl.h. Inspect native entries without rendering them as text.
const darwinAclReader = `
ObjC.bindFunction('acl_get_file', ['void *', ['char *', 'int']]);
ObjC.bindFunction('acl_get_entry', ['int', ['void *', 'int', 'void **']]);
ObjC.bindFunction('acl_get_tag_type', ['int', ['void *', 'int *']]);
ObjC.bindFunction('acl_get_permset_mask_np', ['int', ['void *', 'unsigned long long *']]);
ObjC.bindFunction('acl_free', ['int', ['void *']]);
ObjC.bindFunction('__error', ['int *', []]);
function run(paths) {
  const aclTypeExtended = 0x100, allow = 1, deny = 2, first = 0, next = -1;
  const noEntry = 22, missing = 2;
  const readOnly = (1 << 1) | (1 << 3) | (1 << 7) | (1 << 9) | (1 << 11) | (1 << 20);
  const errno = $.__error();
  for (const path of paths) {
    errno[0] = 0;
    const acl = $.acl_get_file(path, aclTypeExtended);
    const failure = errno[0];
    if (failure === missing && $.NSFileManager.defaultManager.fileExistsAtPath(path)) continue;
    if (failure !== 0) throw Error('Could not read a Codex socket access list');
    try {
      const entry = Ref(), tag = Ref(), mask = Ref();
      for (let position = first; ; position = next) {
        errno[0] = 0;
        const result = $.acl_get_entry(acl, position, entry);
        if (result === -1 && errno[0] === noEntry) break;
        if (result !== 0 || $.acl_get_tag_type(entry[0], tag) !== 0 || (tag[0] !== allow && tag[0] !== deny)) {
          throw Error('Could not verify a Codex socket access list entry');
        }
        if (tag[0] === allow) {
          if ($.acl_get_permset_mask_np(entry[0], mask) !== 0) throw Error('Could not read Codex socket access rights');
          const rights = Number(mask[0]);
          if (!Number.isSafeInteger(rights) || rights !== (rights & readOnly)) throw Error('Writable Codex socket access list');
        }
      }
    } finally { $.acl_free(acl); }
  }
  return 'verified';
}`;

async function checkDarwinAccessLists(paths: [string, Stats][]): Promise<void> {
  if (process.platform !== 'darwin') return;
  const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', darwinAclReader, ...paths.map(([path]) => path)], {
    encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 3_000, maxBuffer: 32 * 1024,
  });
  if (stdout.trim() !== 'verified') throw new Error('The Codex socket access lists were not verified');
  for (const [path, original] of paths) {
    const current = statSync(path);
    if (current.dev !== original.dev || current.ino !== original.ino || current.uid !== original.uid || current.mode !== original.mode) {
      throw new Error('The Codex socket path changed during validation');
    }
  }
}

export async function connectLocalCodex(socketPath: string) {
  const path = realpathSync(socketPath);
  const socket = statSync(path);
  const directory = statSync(dirname(path));
  const uid = process.getuid?.();
  if (uid === undefined || !socket.isSocket() || socket.uid !== uid || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw new Error('The Codex socket must belong to this user and be in a private directory');
  }
  // A private socket directory is insufficient if another user can swap an ancestor.
  const socketPathEntries: [string, Stats][] = [[path, socket], [dirname(path), directory]];
  for (let ancestor = dirname(dirname(path)); ; ancestor = dirname(ancestor)) {
    const entry = statSync(ancestor);
    const replaceable = (entry.mode & 0o022) !== 0 && (entry.mode & 0o1000) === 0;
    if ((entry.uid !== uid && entry.uid !== 0) || replaceable) throw new Error('The Codex socket has an untrusted ancestor');
    socketPathEntries.push([ancestor, entry]);
    if (ancestor === dirname(ancestor)) break;
  }
  await checkDarwinAccessLists(socketPathEntries);

  const connection = new WebSocket('ws://localhost/', {
    createConnection: () => connect({ path }), handshakeTimeout: timeoutMs,
    perMessageDeflate: false, maxPayload: 1024 * 1024,
  });
  let id = 0;
  let response: ((message: Record<string, unknown>) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;

  connection.on('message', (data, binary) => {
    if (binary) { connection.terminate(); return; }
    try { response?.(record(JSON.parse(data.toString()) as unknown)); }
    catch { connection.terminate(); }
  });
  connection.on('close', () => fail?.(new Error('The local Codex socket closed')));
  connection.on('error', () => fail?.(new Error('The local Codex socket failed')));

  async function request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (response || connection.readyState !== WebSocket.OPEN) throw new Error('The local Codex socket is unavailable');
    const requestId = ++id;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        fail?.(new Error('The local Codex request timed out'));
        connection.terminate();
      }, timeoutMs);
      const clear = () => { clearTimeout(timer); response = undefined; fail = undefined; };
      fail = error => { clear(); reject(error); };
      response = message => {
        if (message.id !== requestId || typeof message.method === 'string') return;
        clear();
        if ('error' in message) {
          const error = record(message.error);
          reject(new LocalCodexRejection(error.code, error.message));
        } else if ('result' in message) resolve(message.result as T);
        else reject(new Error('Malformed local Codex response'));
      };
      connection.send(JSON.stringify({ id: requestId, method, params }), error => {
        if (error && requestId === id) fail?.(error);
      });
    });
  }

  try {
    await once(connection, 'open', { signal: AbortSignal.timeout(timeoutMs) });
    const initialized = await request<Record<string, unknown>>('initialize', {
      clientInfo: { name: clientName, title: 'Agent Bridge', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    } satisfies InitializeParams);
    const version = typeof initialized?.userAgent === 'string' ? /^[^/\s]+\/(\S+)/u.exec(initialized.userAgent)?.[1] : undefined;
    if (version !== CODEX_VERSION) {
      throw new Error('The local app-server version does not match the Bridge protocol');
    }
    connection.send(JSON.stringify({ method: 'initialized' }));
    return { request, close: () => connection.terminate() };
  } catch (error) {
    connection.terminate();
    throw error;
  }
}
