import { once } from 'node:events';
import { object, reviewBrowser, reviewWindow } from '../src/channel-review.js';
import { feishuReviewClient, reviewFeishu } from '../src/feishu-channel-review.js';
import { followFeishu, followWindow } from '../src/follow-feishu.js';

async function writeJson(value: unknown, indentation?: number) {
  if (!process.stdout.write(JSON.stringify(value, null, indentation) + '\n')) await once(process.stdout, 'drain');
}

async function main() {
  let json = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    json += chunk;
    if (json.length > 2_000_000) throw new Error('Review input exceeds 2 MB');
  }
  let input: unknown;
  try { input = JSON.parse(json); } catch { throw new Error('Expected a valid JSON review request on stdin'); }
  const request = object(input);
  if (request.mode === 'follow') {
    if (request.source !== 'feishu' || typeof request.target !== 'string') {
      throw new Error('Follow mode requires a Feishu group target');
    }
    const window = followWindow(request.until);
    const signal = AbortSignal.timeout(window.until - window.from);
    const api = feishuReviewClient({ until: window.until, signal });
    for await (const report of followFeishu(api, request.target, window, signal)) await writeJson(report);
    return;
  }
  if (request.mode !== undefined) throw new Error('Unknown review mode');
  const window = reviewWindow(request.from, request.to);
  const review = request.source === 'browser'
    ? { conversations: [reviewBrowser(request.target, request.observation, window)] }
    : request.source === 'feishu' && typeof request.target === 'string'
      ? await reviewFeishu(feishuReviewClient(), request.target, window)
      : undefined;
  if (!review) throw new Error('Specify a browser or feishu review source and its target');
  await writeJson({ source: request.source, from: request.from, to: request.to, ...review }, 2);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Channel review failed');
  process.exitCode = 1;
});
