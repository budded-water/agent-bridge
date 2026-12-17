import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../../dist/config.js';
import { PilotAdmission } from '../../dist/handoff/gateway.js';
import { AutoloopSource, SourceOutbox } from '../../dist/handoff/source.js';

const entry = JSON.parse(readFileSync(process.env.HANDOFF_CONFIG, 'utf8'));
const config = loadConfig(entry.bridgeConfig);
const gateway = new PilotAdmission(entry.stateDirectory, entry.scope, config.projectRouting);
try {
  const context = JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_CONTEXT, 'utf8'));
  const source = new SourceOutbox(gateway, new AutoloopSource(entry.hubUrl, process.env.HANDOFF_SOURCE_KEY));
  const grant = await source.claimContext(Number(process.env.AGENT_AUTOLOOP_RUN), gateway.directory, context);
  assert.equal(grant.kind, 'start');
} finally { gateway.close(); }

// The real Worker observes this fixture's exit. It has never constructed a native owner or Codex.
process.exitCode = 59;
