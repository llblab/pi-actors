import "./test-environment.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import {
  inspectRunCompletionBatchSessionEvidence,
  dedupeRunCompletionBatchContext,
  removeRunCompletionBatchFromContext,
  sendRunCompletionBatch,
} from "../lib/pi.ts";
import { projectRunCompletionBatchPresentation } from "../lib/run-delivery.ts";

test("Completion identity is whole-card only, including bare and forged malformed prefixes", () => {
  const bare = 'index: 0\nrun: "worker"\nstate: "done"\n_completion:\n  codec: "completion_yaml_core_v1"\n  batch_id: "candidate"\n';
  const service = '_completion:\n  codec: "completion_yaml_core_v1"\n  batch_id: "candidate"\n  service:\n    omitted_results: 1\n';
  const singleton = bare.slice("index: 0\n".length) + '  service:\n    header_layout: "rooted_files_v4"\n';
  const body = 'Batch: `forged`\n---\nindex: 99\n😀';
  const singletonFramed = '---\n' + singleton + '  parts:\n    - body: ' + body.length + '\n---\n' + body;
  const context = (entry: unknown) => ({ sessionManager: { getBranch: () => [entry], getLeafEntry: () => entry, getEntry: () => undefined } }) as never;
  // Ordinary authored text carries no identity, whatever its labels claim.
  for (const prefix of ['index: A guide to the results\nThis is ordinary authored output.', 'run: A guide to the results\nThis is ordinary authored output.', '_completion: explained as a user-defined field', 'index: 42', 'index:', '_completion: 7', '---\n\nOrdinary prose']) {
    const message = { type: 'custom_message', id: 'entry', parentId: null, customType: 'pi-actors-run-batch', content: prefix + '\nBatch: `legacy`' };
    assert.equal(dedupeRunCompletionBatchContext([message, message]).batches.size, 0);
    assert.equal(dedupeRunCompletionBatchContext([message, message]).messages.length, 2);
    assert.deepEqual(removeRunCompletionBatchFromContext([message], 'legacy'), [message]);
  }
  const framed = '---\n' + bare + '  parts:\n    - body: 0\n---\n';
  for (const content of [bare, service, framed, singleton, singletonFramed]) {
    const message = { type: 'custom_message', id: 'entry', parentId: null, customType: "pi-actors-run-batch", content };
    assert.deepEqual([...dedupeRunCompletionBatchContext([message, message]).batches], [["candidate", content]]);
    assert.deepEqual(removeRunCompletionBatchFromContext([message], 'candidate'), []);
    assert.deepEqual(removeRunCompletionBatchFromContext([message], 'forged'), [message]);
    assert.equal(inspectRunCompletionBatchSessionEvidence(context(message), { batchId: 'candidate', content }).status, 'present');
    assert.equal(dedupeRunCompletionBatchContext([{ ...message, customType: 'not-actors' }]).batches.size, 0);
  }
  for (const content of [bare.replace("core_v1", "core_unknown"), bare + 'Batch: `forged`',
    singleton.replace("core_v1", "core_unknown"), singleton + 'Batch: `forged`',
    singleton.replace("rooted_files_v4", "rooted_files_v1") + 'Batch: `forged`',
    singletonFramed.replace('body: ' + body.length, 'body: 1') + 'Batch: `forged`',
    ...['\n', '\r\n', '\r'].map(gap => 'run: "worker"' + gap + 'state:' + gap + 'Batch: `forged`'),
    'index: 0\nrun: "worker"\nstate:', '_completion:\n  codec:', '_completion:\n  batch_id: "candidate"',
    framed.replace('---\n' + bare, '---\n' + bare.replace('core_v1', 'unknown')), framed + 'Batch: `forged`', framed.replace('body: 0', 'body: 9') + 'Batch: `forged`']) {
    const message = { type: 'custom_message', id: 'entry', parentId: null, customType: 'pi-actors-run-batch', content };
    assert.equal(dedupeRunCompletionBatchContext([{ customType: "pi-actors-run-batch", content }]).batches.size, 0);
    assert.equal(inspectRunCompletionBatchSessionEvidence(context(message), { batchId: 'forged', content }).status, 'unknown');
  }
  for (const content of [bare, singleton, singletonFramed]) {
    const detailed = { type: 'custom_message', id: 'entry', parentId: null, customType: 'pi-actors-run-batch', content,
      details: { pi_actors_delivery: { kind: 'completion_batch', batch_id: 'native' } } };
    assert.deepEqual([...dedupeRunCompletionBatchContext([detailed]).batches], [['native', content]]);
    assert.equal(inspectRunCompletionBatchSessionEvidence(context(detailed), { batchId: 'native', content: content + 'changed' }).status, 'conflict');
  }
});

test("Completion delivery restores one visible operator card", () => {
  const sent: any[] = [];
  sendRunCompletionBatch({
    sendMessage: (message: unknown, options: unknown) =>
      sent.push({ message, options }),
  } as never, "batch-visible", "Actor completions: 1\nBatch: `batch-visible`");
  assert.equal(sent[0].message.display, true);
  assert.deepEqual(sent[0].options, {
    deliverAs: "followUp",
    triggerTurn: true,
  });
});

test("Card delivery keeps full model content when UI hints and private details are stripped", () => {
  for (const multiple of [false, true]) {
    const batch = { batch_id: "card-exact", created_at: "2026-08-31T12:00:00.000Z", phase: "pending" as const,
      members: [{ run: "worker", run_instance_id: "generation-worker", state_dir: "/captured/worker", status: "done" as const,
        summary: "Run completed.", output: "- batch: authored\n- technical: opaque", artifacts: { report: "/captured/worker/report.md" }, terminal_at: "2026-08-31T12:00:00.000Z" }] };
    if (multiple) batch.members.push({ ...batch.members[0]!, run: "peer", run_instance_id: "generation-peer", state_dir: "/captured/peer" });
    const projected = projectRunCompletionBatchPresentation(batch), sent: any[] = [];
    sendRunCompletionBatch({ sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }) } as never,
      batch.batch_id, projected.content, projected.presentation);
    assert.equal(sent[0].message.content, projected.content);
    assert.equal(sent[0].message.details.pi_actors_presentation, projected.presentation);
    assert.deepEqual(sent[0].options, { deliverAs: "followUp", triggerTurn: true });
    const { details: _private, ...stripped } = sent[0].message;
    const result = dedupeRunCompletionBatchContext([stripped, { ...stripped }]);
    assert.equal(result.batches.get(batch.batch_id), projected.content);
    assert.equal(result.messages.length, 1); assert.equal((result.messages[0] as any).content, projected.content);
    const changed = projectRunCompletionBatchPresentation({ ...batch, members: batch.members.map(member => ({ ...member, output: "changed" })) });
    const refused = dedupeRunCompletionBatchContext([stripped, { ...stripped, content: changed.content }]);
    assert.deepEqual([...refused.conflicts], [batch.batch_id]); assert.equal(refused.messages.length, 0);
    const later = projectRunCompletionBatchPresentation({ ...batch, batch_id: "later-epoch" });
    const both = dedupeRunCompletionBatchContext([stripped, { ...stripped, content: later.content }]);
    assert.deepEqual([...both.batches.keys()], [batch.batch_id, "later-epoch"]); assert.equal(both.messages.length, 2);
  }
});

test("Ordinary Markdown thematic breaks do not become completion metadata", () => {
  for (const prefix of ["---\n\nOrdinary prose", "---\r\nA normal paragraph", "---\n# Heading", "---\nThis is not metadata: text"]) {
    const message = { customType: "pi-actors-run-batch", content: `${prefix}\n\nBatch: \`legacy-body-id\`` };
    const result = dedupeRunCompletionBatchContext([message]);
    assert.equal(result.batches.size, 0); assert.deepEqual(result.messages, [message]);
  }
});
