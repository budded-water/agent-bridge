import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync, statSync } from 'node:fs';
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

// Darwin returns ENOENT for a missing ACL; other failures do not establish socket ownership.
const darwinAclReader = `
ObjC.bindFunction('acl_get_file', ['void *', ['char *', 'int']]);
ObjC.bindFunction('acl_to_text', ['char *', ['void *', 'void *']]);
ObjC.bindFunction('acl_free', ['int', ['void *']]);
ObjC.bindFunction('__error', ['int *', []]);
function run(paths) {
  return JSON.stringify(paths.map(path => {
    const errno = $.__error();
    errno[0] = 0;
    const acl = $.acl_get_file(path, 0x100);
    const code = errno[0];
    if (code === 2) return null;
    if (code !== 0) throw Error('Could not read a Codex socket access list');
    const entries = $.acl_to_text(acl, null);
    $.acl_free(acl);
    if (typeof entries !== 'string') throw Error('Could not render a Codex socket access list');
    return entries;
  }));
}`;

async function checkDarwinAccessLists(paths: string[]): Promise<void> {
  if (process.platform !== 'darwin') return;
  const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', darwinAclReader, ...paths], {
    encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 3_000, maxBuffer: 1024 * 1024,
  });
  const accessLists: unknown = JSON.parse(stdout);
  if (!Array.isArray(accessLists) || accessLists.length !== paths.length) throw new Error('Invalid Codex socket access lists');
  const readOnly = new Set(['list', 'search', 'read', 'execute', 'readattr', 'readextattr', 'readsecurity', 'synchronize']);
  for (const list of accessLists) {
    if (list === null) continue;
    if (typeof list !== 'string') throw new Error('Invalid Codex socket access list');
    const [header, ...entries] = list.trimEnd().split('\n');
    if (header !== '!#acl 1') throw new Error('Unknown Codex socket access list format');
    for (const entry of entries) {
      const ace = /:(allow|deny)(?:,[^:]*)?:([^:]*)$/u.exec(entry);
      if (!ace || (ace[1] === 'allow' && !ace[2]?.split(',').every(permission => readOnly.has(permission)))) {
        throw new Error('The Codex socket path has an unverified or writable access control entry');
      }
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
  const socketPathEntries = [path, dirname(path)];
  for (let ancestor = dirname(dirname(path)); ; ancestor = dirname(ancestor)) {
    const entry = statSync(ancestor);
    const replaceable = (entry.mode & 0o022) !== 0 && (entry.mode & 0o1000) === 0;
    if ((entry.uid !== uid && entry.uid !== 0) || replaceable) throw new Error('The Codex socket has an untrusted ancestor');
    socketPathEntries.push(ancestor);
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
