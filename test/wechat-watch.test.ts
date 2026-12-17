import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { replayWechatWatch } from '../src/watch/wechat-snapshot.js';

const conversation = 'Test group (3)';
const from = Date.UTC(2026, 11, 17, 8);
const to = from + 60 * 60_000;
const first = { kind: 'text', at: from + 60_000, sender: 'Member', text: 'Can we confirm the date?' };
const recall = { kind: 'system', at: from + 120_000, sender: '', text: 'A message was recalled' };

function snapshot(rows: unknown[], overrides: Record<string, unknown> = {}) {
  return { conversation, capturedAt: to, visibleFrom: from - 60_000, atLatest: true, rows, ...overrides };
}

test('a verified latest read with an older anchor reports a completely observed empty window', () => {
  const observed = snapshot([{ ...recall, at: from - 60_000 }]);
  const report = replayWechatWatch({ conversation, from, to, latest: observed, previous: observed });
  assert.deepEqual(report.coverage, { status: 'complete', range: { from, to }, gaps: [] });
  assert.equal(report.comparison, 'comparable');
  assert.deepEqual(report.messages, []);
  assert.equal(report.systemRows, 0);
});

test('identical messages at the same displayed time remain distinct and only the append is new', () => {
  const old = snapshot([first]);
  const current = snapshot([first, first, recall]);
  const report = replayWechatWatch({ conversation, from, to, previous: old, latest: current });
  assert.equal(report.comparison, 'comparable');
  assert.deepEqual(report.messages.map(message => [message.row, message.text, message.newlyObserved]), [
    [1, first.text, false], [2, first.text, true],
  ]);
  assert.equal(report.systemRows, 1);

  const repeat = replayWechatWatch({ conversation, from, to, previous: current, latest: current });
  assert.deepEqual(repeat.messages.map(message => message.newlyObserved), [false, false]);
});

test('rows shifted by a recall or stale viewport have no reliable append comparison', () => {
  const prior = snapshot([first, recall]);
  const changed = snapshot([recall]);
  const report = replayWechatWatch({ conversation, from, to, previous: prior, latest: changed });
  assert.equal(report.comparison, 'uncertain');
  assert.equal(report.systemRows, 1);
  assert.deepEqual(report.messages, []);
});

test('an unreadable or untimed row prevents a full coverage claim', () => {
  const report = replayWechatWatch({ conversation, from, to, latest: snapshot([
    first,
    { kind: 'unreadable', at: from + 120_000, sender: '', text: '' },
    { ...first, at: null },
  ]) });
  assert.equal(report.coverage.status, 'partial');
  assert.deepEqual(report.coverage.gaps, ['unreadable-rows', 'window-membership-unverified']);
  assert.equal(report.unreadableRows, 1);
  assert.equal(report.uncertainTimeRows, 1);
  assert.deepEqual(report.messages.map(message => message.text), [first.text]);
});

test('an older-history gap and a missing latest position suppress comparison', () => {
  const previous = snapshot([first], { visibleFrom: first.at, atLatest: false });
  const current = snapshot([first, recall], { visibleFrom: first.at, atLatest: false });
  const report = replayWechatWatch({ conversation, from, to, previous, latest: current });
  assert.deepEqual(report.coverage, {
    status: 'partial',
    range: null,
    gaps: ['latest-position-unverified', 'window-start-unverified'],
  });
  assert.equal(report.comparison, 'uncertain');
  assert.equal(report.messages[0]?.newlyObserved, undefined);
});

test('two valid scans during an ongoing window can establish newly observed rows', () => {
  const previous = snapshot([first], { capturedAt: from + 90_000 });
  const second = { ...first, at: from + 120_000, text: 'I can check' };
  const current = snapshot([first, second], { capturedAt: from + 180_000 });
  const report = replayWechatWatch({ conversation, from, to, previous, latest: current });
  assert.deepEqual(report.coverage, {
    status: 'partial',
    range: { from, to: from + 180_000 },
    gaps: ['window-end-unobserved'],
  });
  assert.equal(report.comparison, 'comparable');
  assert.equal(report.messages[1]?.newlyObserved, true);
});

test('invalid window, conversation and capture data fail at the input boundary', () => {
  const latest = snapshot([first]);
  assert.throws(() => replayWechatWatch({ conversation, from, to: to + 1, latest }), /up to one hour/);
  assert.throws(() => replayWechatWatch({ conversation, from, to, latest, previous: snapshot([], {
    conversation: 'Different group',
  }) }), /conversation differs/);
  assert.throws(() => replayWechatWatch({ conversation, from, to, latest, previous: snapshot([], {
    capturedAt: to + 1,
  }) }), /newer/);
  assert.throws(() => replayWechatWatch({ conversation, from, to, latest: snapshot([recall, first]) }), /unordered/);
});

test('timed anchors place readable untimed rows without inventing timestamps or renumbering them', () => {
  const older = { ...recall, at: from - 60_000 };
  const untimed = { ...first, at: null, text: 'Please add the checklist' };
  const report = replayWechatWatch({ conversation, from, to, latest: snapshot([older, first, untimed, recall]) });
  assert.equal(report.coverage.status, 'complete');
  assert.equal(report.uncertainTimeRows, 0);
  assert.deepEqual(report.messages.map(message => [message.row, message.at, message.text]), [
    [2, first.at, first.text], [3, null, untimed.text],
  ]);
});

test('untimed rows known to be outside the window leave its coverage complete', () => {
  const older = { ...recall, at: from - 60_000 };
  const later = { ...recall, at: to };
  const untimed = { ...first, at: null };
  const report = replayWechatWatch({
    conversation, from, to, latest: snapshot([untimed, older, first, later, untimed]),
  });
  assert.equal(report.coverage.status, 'complete');
  assert.equal(report.uncertainTimeRows, 0);
  assert.deepEqual(report.messages.map(message => message.row), [3]);
});

test('window and row timestamps respect the precision of the desktop time labels', () => {
  const latest = snapshot([first], { visibleFrom: from });
  assert.throws(() => replayWechatWatch({ conversation, from: from + 30_000, to, latest }), /whole minutes/);
  assert.throws(() => replayWechatWatch({ conversation, from, to, latest: snapshot([{ ...first, at: first.at + 1 }]) }), /whole minute/);
  const report = replayWechatWatch({ conversation, from, to, latest });
  assert.deepEqual(report.coverage, {
    status: 'partial', range: { from: from + 60_000, to }, gaps: ['window-start-unverified'],
  });
});

test('capture time bounds readable untimed text even when the viewport is away from the latest message', () => {
  const latest = snapshot([first, { ...first, at: null }], {
    atLatest: false, capturedAt: from + 90_000,
  });
  const report = replayWechatWatch({ conversation, from, to, latest });
  assert.deepEqual(report.coverage.gaps, ['latest-position-unverified', 'window-end-unobserved']);
  assert.deepEqual(report.messages.map(message => message.at), [first.at, null]);
});

test('an unreadable row with unknown window membership is reported as both uncertainties', () => {
  const latest = snapshot([
    { kind: 'unreadable', at: null, sender: '', text: '' },
    first,
  ]);
  const report = replayWechatWatch({ conversation, from, to, latest });
  assert.deepEqual(report.coverage.gaps, ['unreadable-rows', 'window-membership-unverified']);
  assert.equal(report.unreadableRows, 0);
  assert.equal(report.uncertainUnreadableRows, 1);
});

test('system and unreadable rows may omit content that the client does not disclose', () => {
  const latest = snapshot([
    { kind: 'system', at: first.at, text: 'A message was recalled' },
    { kind: 'unreadable', at: recall.at },
  ]);
  const report = replayWechatWatch({ conversation, from, to, latest });
  assert.equal(report.systemRows, 1);
  assert.equal(report.unreadableRows, 1);
  assert.deepEqual(report.coverage.gaps, ['unreadable-rows']);
  assert.throws(() => replayWechatWatch({ conversation, from, to, latest: snapshot([
    { kind: 'text', at: first.at },
  ]) }), /require a sender and body/);
});
