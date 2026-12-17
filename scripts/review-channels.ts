import { once } from 'node:events';
import { object, reviewBrowser, reviewWindow } from '../src/channel-review.js';
import { feishuReviewClient, reviewFeishu } from '../src/feishu-channel-review.js';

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
  const window = reviewWindow(request.from, request.to);
  const review = request.source === 'browser'
    ? { conversations: [reviewBrowser(request.target, request.observation, window)] }
    : request.source === 'feishu' && typeof request.target === 'string'
      ? await reviewFeishu(feishuReviewClient(), request.target, window)
      : undefined;
  if (!review) throw new Error('Specify a browser or feishu review source and its target');
  if (!process.stdout.write(JSON.stringify({ source: request.source, from: request.from, to: request.to, ...review }, null, 2) + '\n')) {
    await once(process.stdout, 'drain');
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Channel review failed');
  process.exitCode = 1;
});
