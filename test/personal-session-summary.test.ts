import assert from 'node:assert/strict';
import test from 'node:test';
import { readSessionSummarySample } from '../src/handoff/personal-session-summary.js';

test('latest commentary does not shrink the sample of saved results and user requests', async () => {
  const ask = { type: 'userMessage', id: 'ask', content: [{ type: 'text', text: 'current request'.padEnd(1800, 'x') }] };
  const savedTurns = [{ id: 'latest', items: [ask] }, ...Array.from({ length: 5 }, (_, index) => ({
    id: `turn-${index}`, items: [{ type: 'agentMessage', id: `final-${index}`, phase: 'final_answer', text: `result-${index}`.padEnd(1800, 'x') }],
  }))];
  async function sample(withCommentary: boolean) {
    const extras = withCommentary ? Array.from({ length: 2 }, (_, index) => ({ type: 'agentMessage', id: `progress-${index}`,
      phase: 'commentary', text: `progress-${index}`.padEnd(1800, 'x') })) : [];
    const client = {
      async request(method: string) {
        if (method === 'thread/turns/list') return { data: savedTurns };
        assert.equal(method, 'thread/items/list');
        return { data: [...extras, ask].map(item => ({ turnId: 'latest', item })) };
      },
    };
    return (await readSessionSummarySample(client, 'session', () => true, text => text)).entries;
  }
  const baseline = await sample(false);
  const withProgress = await sample(true);
  const dialogue = withProgress.filter(item => !item.text.startsWith('progress-'));
  assert.deepEqual(dialogue, baseline);
  assert.equal(dialogue.reduce((total, item) => total + item.text.length, 0), 9600);
  assert.equal(withProgress.reduce((total, item) => total + item.text.length, 0), 12000);
});
