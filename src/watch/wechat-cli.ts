import { readFileSync } from 'node:fs';
import { replayWechatWatch } from './wechat-snapshot.js';

try {
  const input = JSON.parse(readFileSync(0, 'utf8')) as unknown;
  const result = replayWechatWatch(input);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} catch (error) {
  const message = error instanceof SyntaxError ? 'Expected a JSON document on stdin'
    : error instanceof Error ? error.message : 'WeChat snapshot replay failed';
  console.error(message);
  process.exitCode = 1;
}
