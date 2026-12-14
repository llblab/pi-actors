import assert from "node:assert/strict";
import test from "node:test";
import * as SessionEvidence from "../lib/session-evidence.ts";
import { SESSION_EVIDENCE_MAX_BYTES, SESSION_EVIDENCE_MAX_TURNS } from "../lib/limits.ts";

import {
  inspectActiveSessionEntries,
  redactSessionEvidenceValue,
} from "../lib/session-evidence.ts";

function entry(value: unknown): string {
  return JSON.stringify(value);
}

test("Recorded agent anchors require the actual v3 branch and exact safe identity and time", () => {
  const at = "2026-02-01T00:00:00.000Z";
  const header = { type: "session", version: 3, id: "native-session" };
  const message = (id: string, parentId: string | null, role = "assistant", timestamp = at) =>
    ({ type: "message", id, parentId, timestamp, message: { role, content: "private-body" } });
  const abandoned = message("unselected", "missing-on-abandoned-branch");
  const exact = message("assistant", "user"), secret = message("private-id", "assistant");
  const rows = [header, abandoned, message("user", null, "user"), exact, secret, message("bad-time", "private-id", "assistant", "unknown"),
    message("pending-user", "bad-time", "user")];
  const encode = (data: unknown[]) => data.map(entry).join("\n") + "\n";
  const projected = SessionEvidence.projectRecordedAgentMetadata(encode(rows), value => !JSON.stringify(value).includes("private-id"));
  assert.deepEqual(projected, { assistantTurns: 3, turns: [{ ordinal: 1, timestamp: at,
    identity: { basis: "entry", sessionId: "native-session", entryId: "assistant", role: "assistant" } }] });
  assert.deepEqual(projected?.[SessionEvidence.SESSION_EVIDENCE_CHRONOLOGY], {
    state: "unavailable", basis: "recorded_branch_metadata", reason: "identity_unavailable", entries: [],
  });
  for (const invalid of [[...rows, exact], [header, message("broken", "missing")], [{ ...header, version: 2 }, exact], [header, null],
    [exact], [header, header, exact], [header, message("", null)], [header, { ...exact, id: undefined }],
    [header, message("cycle-a", "cycle-b"), message("cycle-b", "cycle-a")]]) {
    assert.equal(SessionEvidence.projectRecordedAgentMetadata(encode(invalid), () => true), undefined);
  }
  assert.equal(SessionEvidence.projectRecordedAgentMetadata("malformed JSON\n" + encode(rows), () => true), undefined);
  const pending = SessionEvidence.projectRecordedAgentMetadata(encode([header, message("user", null, "user")]), () => true);
  assert.deepEqual(pending, { assistantTurns: 0, turns: [] });
  const badTime = SessionEvidence.projectRecordedAgentMetadata(encode([header, message("bad", null, "assistant", "unknown")]), () => true);
  assert.deepEqual(badTime?.[SessionEvidence.SESSION_EVIDENCE_CHRONOLOGY], {
    state: "unavailable", basis: "recorded_branch_metadata", reason: "timestamp_unavailable", entries: [],
  });
  assert.deepEqual(badTime, { assistantTurns: 1, turns: [] });
  for (const hidden of ["hidden-key", "hidden-key".repeat(500)]) {
    const policy = (value: object) => !JSON.stringify(value).includes("hidden-key");
    for (const input of [[{ ...header, id: hidden }, message("a", null)], [header, message(hidden, null)]]) {
      const selected = SessionEvidence.projectRecordedAgentMetadata(encode(input), policy);
      assert.deepEqual(selected?.turns ?? [], [], "Unadmitted native keys do not become displayed digests");
      assert.doesNotMatch(JSON.stringify(selected) ?? "", /hidden-key/);
    }
  }
});

test("Recorded turn detail selects one assistant branch anchor and correlates only unambiguous tool results", () => {
  const timestamp = "2026-02-01T00:00:00.000Z", sessionId = "native";
  const message = (id: string, parentId: string | null, role: string, fields: object = {}) =>
    ({ type: "message", id, parentId, timestamp, message: { role, ...fields } });
  const source = [{ type: "session", version: 3, id: sessionId }, message("outside", null, "assistant", { content: "unselected branch text" }),
    message("user", null, "user", { content: "selected user" }), message("answer", "user", "assistant", { content: [
      { type: "text", text: "selected assistant" }, { type: "thinking", thinking: "selected deliberation" },
      { type: "toolCall", id: "ambiguous", name: "local_tool", arguments: { text: "safe" } },
      { type: "toolCall", id: "dup", name: "local_tool" }, { type: "toolCall", id: "dup", name: "local_tool" },
    ] }), message("result-1", "answer", "toolResult", { toolCallId: "ambiguous", content: "first rival" }),
    message("result-2", "result-1", "toolResult", { toolCallId: "ambiguous", content: "second rival" }),
    message("unmatched", "result-2", "toolResult", { toolCallId: "dup", content: "duplicate body" }),
    message("following-turn", "unmatched", "assistant", { content: "later text" }),
    message("late", "following-turn", "toolResult", { toolCallId: "ambiguous", content: "too late" })]
    .map(entry).join("\n") + "\n";
  const policy = { metadataUnredacted: () => true, redactText: (text: string) => text, redactData: (value: unknown) => value };
  const anchor = { ordinal: 1, timestamp, identity: { basis: "entry", role: "assistant", sessionId, entryId: "answer" } } as const;
  assert.deepEqual(SessionEvidence.projectRecordedAgentTurn(source, anchor, policy), { state: "available", detail: {
    content_scope: "selected_recorded_turn", privacy_basis: "observed_run_metadata", assistantText: "selected assistant", userText: "selected user",
    thinking: "selected deliberation", toolCalls: [{ id: "ambiguous", name: "local_tool", arguments: { text: "safe" }, result_state: "ambiguous" }],
    unmatchedToolResults: 1, omitted_tool_calls: 2,
  } });
  for (const changed of [{ ...anchor, ordinal: 2 }, { ...anchor, timestamp: "2026-03-01T00:00:00.000Z" },
    { ...anchor, identity: { ...anchor.identity, sessionId: "foreign" } }]) {
    assert.deepEqual(SessionEvidence.projectRecordedAgentTurn(source, changed, policy), { state: "unavailable", reason: "turn_unavailable" });
  }
});

test("Recorded assistant chronology retains safe pre-tail keys under an independent encoded-byte budget", () => {
  const timestamp = "2026-02-01T00:00:00.000Z", sessionId = "界".repeat(160);
  const count = 7500, window = SESSION_EVIDENCE_MAX_TURNS + 1;
  const header = entry({ type: "session", version: 3, id: sessionId });
  const rows = Array.from({ length: count }, (_, index) => entry({ type: "message", id: `turn-${index}`,
    parentId: index ? `turn-${index - 1}` : null, timestamp, message: { role: "assistant", content: "unselected message text" } }));
  const budget = Array.from({ length: count }, (_, index) => Buffer.byteLength(JSON.stringify({ ordinal: index + 1, timestamp,
    identity: { basis: "entry", sessionId, entryId: `turn-${index}`, role: "assistant" } }))).reduce((sum, size) => sum + size, 0);
  const input = [header, ...rows].join("\n");
  assert.ok(Buffer.byteLength(input) < SESSION_EVIDENCE_MAX_BYTES && budget > SESSION_EVIDENCE_MAX_BYTES,
    "the metadata frame overflows while the decoded input still fits");
  const selected = SessionEvidence.projectRecordedAgentMetadata([header, ...rows.slice(0, window)].join("\n"), () => true);
  const admitted = selected?.[SessionEvidence.SESSION_EVIDENCE_CHRONOLOGY];
  assert.equal(selected?.turns.length, SESSION_EVIDENCE_MAX_TURNS);
  assert.equal(selected?.turns[0].ordinal, 2);
  assert.equal(admitted?.state, "available");
  assert.equal(admitted?.entries.length, window);
  assert.equal(admitted?.entries[0].identity.entryId, "turn-0");
  assert.ok(Object.isFrozen(admitted) && Object.isFrozen(admitted?.entries) && Object.isFrozen(admitted?.entries[0].identity));
  assert.equal(admitted?.entries[1].identity, selected?.turns[0].identity);
  assert.equal(Object.getOwnPropertyDescriptor(selected, SessionEvidence.SESSION_EVIDENCE_CHRONOLOGY)?.enumerable, false);
  assert.doesNotMatch(JSON.stringify(selected), /turn-0|unselected message text|recorded_branch_metadata/);
  const privateOlder = SessionEvidence.projectRecordedAgentMetadata([header, ...rows.slice(0, window)].join("\n"),
    candidate => (candidate as { entryId: string }).entryId !== "turn-0");
  assert.deepEqual(privateOlder?.turns, selected?.turns, "A private pre-tail key must not affect visible rows");
  assert.deepEqual(privateOlder?.[SessionEvidence.SESSION_EVIDENCE_CHRONOLOGY], {
    state: "unavailable", basis: "recorded_branch_metadata", reason: "identity_unavailable", entries: [],
  });
  const withheld = SessionEvidence.projectRecordedAgentMetadata(input, () => true);
  assert.equal(withheld?.turns.length, SESSION_EVIDENCE_MAX_TURNS);
  assert.equal(withheld?.assistantTurns, count);
  assert.deepEqual(withheld?.[SessionEvidence.SESSION_EVIDENCE_CHRONOLOGY], {
    state: "unavailable", basis: "recorded_branch_metadata", reason: "metadata_too_large", entries: [],
  });
});

test("Recorded turn detail follows the last branch and correlates redacted results by call ID", () => {
  const timestamp = "2026-02-01T00:00:00.000Z", sessionId = "session";
  const message = (id: string, parentId: string | null, role: string, fields: object) =>
    ({ type: "message", id, parentId, timestamp, message: { role, ...fields } });
  const source = [
    { type: "session", version: 3, id: sessionId, cwd: "/repo" },
    message("u1", null, "user", { content: "review" }),
    message("old", "u1", "assistant", { content: "discarded branch" }),
    message("old-user", "old", "user", { content: "discarded" }),
    message("a1", "u1", "assistant", {
      provider: "provider-canary", model: "model-canary", stopReason: "stop-canary", usage: { totalTokens: 12 },
      content: [
        { type: "thinking", thinking: "host-visible thought" },
        { type: "text", text: "checking" },
        { type: "toolCall", id: "call-a", name: "read", arguments: { path: "a", token: "hide" } },
        { type: "toolCall", id: "call-b", name: "bash", arguments: { command: "echo ok" } },
      ],
    }),
    message("r-b", "a1", "toolResult", { toolCallId: "call-b", content: [{ type: "text", text: "b" }], isError: false }),
    message("r-a", "r-b", "toolResult", { toolCallId: "call-a", content: [{ type: "text", text: "token=secret-value" }], isError: true }),
    message("orphan", "r-a", "toolResult", { toolCallId: "missing", content: [], isError: false }),
  ].map(entry).join("\n") + "\n";
  const policy = { metadataUnredacted: () => true, redactText: (text: string) => redactSessionEvidenceValue(text) as string, redactData: redactSessionEvidenceValue };
  const metadata = SessionEvidence.projectRecordedAgentMetadata(source, policy.metadataUnredacted);
  assert.equal(metadata?.assistantTurns, 1);
  assert.equal(metadata?.turns[0].identity.entryId, "a1");
  const turn = SessionEvidence.projectRecordedAgentTurn(source, metadata!.turns[0], policy);
  assert.deepEqual(turn, { state: "available", detail: {
    content_scope: "selected_recorded_turn", privacy_basis: "observed_run_metadata",
    userText: "review", assistantText: "checking", thinking: "host-visible thought", unmatchedToolResults: 1,
    toolCalls: [
      { id: "call-a", name: "read", arguments: { path: "a", token: "[REDACTED]" }, resultError: true, result: [{ type: "text", text: "token=[REDACTED]" }] },
      { id: "call-b", name: "bash", arguments: { command: "echo ok" }, resultError: false, result: [{ type: "text", text: "b" }] },
    ],
  } });
  assert.equal(SessionEvidence.projectRecordedAgentMetadata(source + "{malformed", policy.metadataUnredacted), undefined);
});

test("active session branch evidence distinguishes presence absence and uncertainty across long branches", () => {
  const branch = [
    { id: "root", parentId: null, type: "message" },
    { id: "batch", parentId: "root", type: "custom_message" },
    { id: "leaf", parentId: "batch", type: "message" },
  ];
  const inspect = (entries: readonly unknown[], matchId: string) => inspectActiveSessionEntries({
    entries,
    match: (item) => item.id === matchId ? (item.type === "custom_message" ? "present" : "conflict") : undefined,
  });
  assert.deepEqual(inspect(branch, "batch"), { examinedEntries: 2, status: "present" });
  assert.deepEqual(inspect(branch, "missing"), { examinedEntries: 3, status: "absent" });
  assert.deepEqual(inspect([], "missing"), { examinedEntries: 0, status: "absent" });
  const conflict = inspectActiveSessionEntries({
    entries: [{ id: "conflict", parentId: null }],
    match: () => "conflict",
  });
  assert.deepEqual(conflict, { examinedEntries: 1, status: "conflict" });

  const long = Array.from({ length: 400 }, (_, index) => ({
    id: `entry-${index}`,
    parentId: index === 0 ? null : `entry-${index - 1}`,
    type: "message",
    content: "x".repeat(10_000),
  }));
  assert.deepEqual(inspect(long, "missing"), { examinedEntries: 400, status: "absent" });
  assert.deepEqual(inspect(long, "entry-0"), { examinedEntries: 400, status: "conflict" });

  for (const [entries, reason] of [
    [[{ id: "broken", parentId: "missing" }], /parent is unavailable/],
    [[{ id: "root", parentId: null }, { id: "broken", parentId: "missing" }], /parent chain is inconsistent/],
    [[{ id: "root", parentId: null }, { id: "root", parentId: "root" }], /cycle/],
    [[{ parentId: null }], /entry id is malformed/],
    [[null], /entry is malformed/],
  ] as const) {
    const result = inspectActiveSessionEntries({ entries, match: () => undefined });
    assert.equal(result.status, "unknown");
    assert.match(result.reason ?? "", reason);
  }
  assert.equal(inspectActiveSessionEntries({ entries: null as never, match: () => undefined }).status, "unknown");
});

test("session evidence redaction handles nested values and circular objects", () => {
  const circular: Record<string, unknown> = {
    authorization: "Bearer secret",
    clientSecret: "client-secret",
    private_key: "private-secret",
    safeCount: 7,
    serialized: '{"token":"quoted-secret"}',
  };
  circular.self = circular;
  assert.deepEqual(redactSessionEvidenceValue(circular), {
    authorization: "[REDACTED]",
    clientSecret: "[REDACTED]",
    private_key: "[REDACTED]",
    safeCount: 7,
    serialized: '{"token":"[REDACTED]"}',
    self: "[CIRCULAR]",
  });

  const prefix = '{"note":"' + "x".repeat(13);
  for (const start of ["x".repeat(prefix.length), prefix]) {
    const tail = start === prefix ? '"}' : "";
    const value = start + "🌍tail" + tail;
    assert.equal(redactSessionEvidenceValue(value, start.length + 2), start + "…");
    assert.equal(redactSessionEvidenceValue(value, start.length + 3), start + "🌍…");
    assert.equal(redactSessionEvidenceValue(value, value.length), value);
  }
});

test("session evidence redaction preserves null unsets under sensitive keys", () => {
  assert.deepEqual(
    redactSessionEvidenceValue({
      env: { OPENAI_API_KEY: null, ANTHROPIC_API_KEY: "sk-live", CI: "1" },
    }),
    {
      env: { OPENAI_API_KEY: null, ANTHROPIC_API_KEY: "[REDACTED]", CI: "1" },
    },
  );
  assert.deepEqual(
    redactSessionEvidenceValue({ password: null, token: null }),
    { password: null, token: null },
  );
});
