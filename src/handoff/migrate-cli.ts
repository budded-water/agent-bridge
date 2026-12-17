import { manageRuntime } from './ownership.js';
import { loadMigrationPlan, stageHandoff, rollbackHandoff, inspectLegacy } from './migration.js';

async function main(): Promise<void> {
  process.umask(0o077);
  const [command, path, task, reference] = process.argv.slice(2);
  if (!command || !path) throw new Error('Usage handoff status|quiesce|resume|followup-tick <state-root>, reconcile <state-root> <task> <reference>, visual-receipt|visual-reconcile <state-root> <task-or-card> <private-plan>, channel-reply-draft <state-root> < draft.json, inspect|stage|rollback <private-plan>');
  let result;
  if (command === 'channel-reply-draft') {
    if (task !== undefined || reference !== undefined) throw Error('Usage handoff channel-reply-draft <state-root> with draft JSON on stdin');
    let draft = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      draft += chunk;
      if (Buffer.byteLength(draft) > 12_000) throw Error('Channel reply draft exceeds input limit');
    }
    try { draft = JSON.stringify(JSON.parse(draft)); }
    catch { throw Error('Channel reply draft must be valid JSON'); }
    result = await manageRuntime(path, command, undefined, draft);
  }
  else if (['status', 'quiesce', 'resume', 'followup-tick', 'reconcile', 'visual-receipt', 'visual-reconcile'].includes(command)) result = await manageRuntime(path, command, task, reference);
  else if (command === 'inspect') result = inspectLegacy(loadMigrationPlan(path));
  else if (command === 'stage') result = await stageHandoff(loadMigrationPlan(path));
  else if (command === 'rollback') result = await rollbackHandoff(loadMigrationPlan(path));
  else throw new Error('Unknown handoff command');
  console.log(JSON.stringify(result));
}
void main().catch(error => {
  console.error(error instanceof Error ? error.message.replace(/\/[^\s]+/g, '[path]') : 'Handoff operation failed');
  process.exitCode = 1;
});
