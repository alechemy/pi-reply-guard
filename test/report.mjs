import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { effectivenessReport } from "../lib/report.mjs";

const now = Date.parse("2026-06-01T12:00:00Z");
const day = 86_400_000;
const custom = (customType, data, time, id) => ({ type: "custom", customType, data, id, timestamp: new Date(time).toISOString() });
const draft = (key, time, candidateHash = "original") => custom("reply-guard-draft", { id: key, candidateHash, text: "private draft text" }, time);
const repair = (data, time = now, id) => custom("reply-guard-repair", { delivery: "released", termination: "passed", rewrites: 0, ...data }, time, id);
const message = (id, model = "gpt-main", provider = "openai") => ({ type: "message", id, message: { role: "assistant", provider, model, content: "private assistant text" } });
const check = (id, sourceRule, outcome, extra) => ({ id, sourceRule, outcome, disposition: "active", incomplete: false, ...extra });
const violation = (id, rule) => check(id, rule, "violation");
const clear = (id, rule) => check(id, rule, "clear");
const candidate = (id, status, checks, extra) => ({ id, preserved: true, audit: { candidateHash: id, status, checks }, ...extra });
const row = (report, name) => report.split("\n").find((line) => line.startsWith(`${name} | `))?.split(" | ").slice(1);

async function sessions(t) {
  const root = await mkdtemp(join(tmpdir(), "reply-guard-report-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    async file(name, records, modified = now) {
      const file = join(root, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, records.map((record) => typeof record === "string" ? record : JSON.stringify(record)).join("\n"));
      await utimes(file, new Date(modified), new Date(modified));
    },
  };
}

function originalReply(draftId, targetId) {
  const original = candidate("original", "passed", [clear("dash", 13)]);
  return { draftId, targetId, selectedId: original.id, audit: original.audit, candidates: [original] };
}

test("effectivenessReport uses a rolling window on final result timestamps", async (t) => {
  const { root, file } = await sessions(t);
  const start = now - day;
  await file("project/in-window.jsonl", [
    draft("edge", start - 1250), message("answer"), repair(originalReply("edge", "answer"), start),
    draft("last", now - 5250), repair(originalReply("last", "answer"), now),
    repair(originalReply("old", "answer"), start - 1), repair(originalReply("future", "answer"), now + 1),
    custom("reply-guard-prepared", originalReply("prepared", "answer"), now),
    custom("reply-guard-verdict", originalReply("legacy", "answer"), now),
    repair({ ...originalReply("pending", "answer"), delivery: "pending" }),
    { ...repair(originalReply("invalid-time", "answer")), timestamp: "invalid" },
  ]);
  await file("project/old.jsonl", [repair(originalReply("old-file", "answer"), start - 10)], start - 1);
  await file("project/nested/session.jsonl", [repair(originalReply("nested", "answer"))]);
  await file("project/not-a-session.txt", [repair(originalReply("other-file", "answer"))]);
  await file("not-a-project.jsonl", [repair(originalReply("root-file", "answer"))]);
  const report = await effectivenessReport(root, 1, now);
  assert.match(report, /^Reply Guard effectiveness \(last 1 day\)\n2 released, 0 withheld/);
  assert.deepEqual(row(report, "openai/gpt-main"), ["2", "0", "0", "0", "0", "0", "0", "0", "3250/5250 (2)"]);
});

test("effectivenessReport measures changes, complete clears and rejected attempts separately", async (t) => {
  const { root, file } = await sessions(t);
  const original = candidate("original", "failed", [violation("dash", 13), violation("dash-other", 13), violation("quote", 19)]);
  const partial = candidate("partial", "failed", [clear("dash", 13), check("dash-other", 13, "violation", { incomplete: true }), check("quote", 19, "inapplicable")]);
  const rejected = candidate("rejected", "failed", [violation("preserve-meaning", undefined)], { preserved: false });
  const original2 = candidate("original", "failed", [violation("quote", 19)]);
  const fixed = candidate("fixed", "passed", [clear("quote", 19)]);
  const stored = (draftId, targetId, selected, candidates, extra) => repair({ draftId, targetId, selectedId: selected.id, audit: selected.audit, candidates, ...extra });
  await file("project/session.jsonl", [
    draft("changed", now - 100), message("a"),
    stored("changed", "a", partial, [original, partial, rejected], { rewrites: 2, localRewrites: 1, writerUsage: [{ attempt: 2, provider: "writer", model: "never-print" }], termination: "rewrite-limit" }),
    draft("fallback", now - 200), message("b"),
    stored("fallback", "b", original2, [original2], { rewrites: 1, writerUsage: [{ attempt: 1, usage: null }], termination: "writer-error" }),
    draft("fixed", now - 300), message("c", "vendor/model-v2:free", "openrouter"),
    stored("fixed", "c", fixed, [original2, fixed], { rewrites: 1, localRewrites: 1, writerUsage: [] }),
    draft("withheld", now - 400), message("d", "vendor/model-v2:free", "openrouter"),
    stored("withheld", "d", fixed, [original2, fixed], { rewrites: 1, delivery: "withheld", termination: "superseded" }),
  ]);
  const report = await effectivenessReport(root, 1, now);
  assert.match(report, /3 released, 1 withheld\.\nReleased verdicts: failed 2, passed 1\.\nActive coverage gaps on original or selected replies: 1\./);
  assert.match(report, /Known rewrite attempts: 5 \(2 local, 2 model, 1 unknown type\)/);
  assert.match(report, /Fully fixed replies: 1\./);
  assert.match(report, /Rejection reasons: candidate not released 1, no distinct audited candidate 1, preservation violation 1\./);
  assert.doesNotMatch(report, /never-print|private draft text|private assistant text/);
  assert.deepEqual(row(report, "All"), ["4", "6", "2", "1", "5", "3", "1", "2", "250/400 (4)"]);
  assert.deepEqual(row(report, "openai/gpt-main"), ["2", "4", "1", "1", "3", "2", "1", "1", "150/200 (2)"]);
  assert.deepEqual(row(report, "openrouter/vendor/model-v2:free"), ["2", "2", "1", "0", "2", "1", "0", "1", "350/400 (2)"]);
  assert.deepEqual(row(report, "13 dash"), ["1", "1", "1", "0", "2", "1", "0", "1", "100/100 (1)"]);
  assert.deepEqual(row(report, "13 dash-other"), ["1", "1", "0", "1", "2", "1", "0", "1", "100/100 (1)"]);
  assert.deepEqual(row(report, "19 quote"), ["4", "4", "1", "0", "5", "3", "1", "2", "250/400 (4)"]);
});

test("partial coverage and advisory gaps are distinct from cleared active flags", async (t) => {
  const { root, file } = await sessions(t);
  const missing = { incomplete: true, reasons: ["Protection or source mapping is unresolved in an evaluated range."] };
  const original = candidate("original", "failed", [violation("contrast", 9)]);
  const partial = candidate("partial", "incomplete", [check("contrast", 9, "partial", missing)]);
  const complete = candidate("complete", "passed", [clear("contrast", 9), check("advice", 30, "unavailable", { disposition: "advisory", incomplete: true })]);
  const rejected = candidate("rejected", "incomplete", [check("preserve-meaning", undefined, "unavailable", { incomplete: true, reasons: ["Meaning-preservation confidence is inconclusive."] })], { preserved: false });
  await file("project/session.jsonl", [partial, complete, original].map((selected, i) => repair({
    draftId: `d${i}`, selectedId: selected.id, audit: selected.audit, rewrites: 1,
    termination: selected === partial ? "partial-coverage" : selected === original ? "checker-unavailable" : "passed",
    candidates: [original, selected === original ? rejected : selected],
  })));
  const report = await effectivenessReport(root, 1, now);
  assert.match(report, /Fully fixed replies: 1\./);
  assert.match(report, /judgments on part of the text: 1/);
  assert.match(report, /Termination: .*partial-coverage 1/);
  assert.match(report, /unresolved Markdown spans 1/);
  assert.match(report, /preservation inconclusive 1/);
  assert.deepEqual(row(report, "9 contrast"), ["3", "3", "1", "1", "3", "1", "1", "2", "unknown (0)"]);
});

test("effectivenessReport deduplicates fork and branch copies and prefers release over interruption", async (t) => {
  const { root, file } = await sessions(t);
  const release = repair(originalReply("same-draft", "target"), now - 50, "settled");
  const observe = repair({ ...originalReply(undefined, "obs"), mode: "observe", termination: "observed" }, now - 20, "observed-entry");
  await file("one/branch.jsonl", [
    draft("same-draft", now - 200), message("target", "wrong-branch-model"),
    repair({ draftId: "same-draft", targetId: "target", delivery: "withheld", termination: "interrupted", rewrites: null }),
  ]);
  await file("two/release.jsonl", [draft("same-draft", now - 200), message("target"), release, message("obs", "observed-model"), observe, release]);
  await file("three/fork.jsonl", [release, observe]);
  const report = await effectivenessReport(root, 1, now);
  assert.match(report, /2 released, 0 withheld\.\nReleased verdicts: passed 2/);
  assert.doesNotMatch(report, /interrupted|wrong-branch-model/);
  assert.deepEqual(row(report, "openai/gpt-main"), ["1", "0", "0", "0", "0", "0", "0", "0", "150/150 (1)"]);
  assert.deepEqual(row(report, "openai/observed-model"), ["1", "0", "0", "0", "0", "0", "0", "0", "unknown (0)"]);
});

test("effectivenessReport skips unrelated payloads and keeps missing or malformed metadata private", async (t) => {
  const { root, file } = await sessions(t);
  const original = candidate("original", "failed", [null, violation("dash", 13), check("advice", 30, "violation", { disposition: "advisory" })]);
  const selected = candidate("revision", "passed", [check("dash", 13, "clear", { incomplete: true })]);
  const toolPayload = "SKIP_TOOL_" + "x".repeat(80_000);
  const preparedPayload = "SKIP_PREPARED_" + "x".repeat(80_000);
  await file("secret-project/secret-session.jsonl", [
    { type: "message", id: "tool", message: { role: "toolResult", content: toolPayload, details: { role: "assistant" } } },
    custom("reply-guard-prepared", { draft: preparedPayload, nested: { customType: "reply-guard-repair" } }, now),
    '{"type":"custom","customType":"reply-guard-repair","malformed":',
    message("invalid-model", "C:/private"),
    repair({ draftId: "missing-draft", targetId: "invalid-model", termination: "SECRET_TERMINATION", rewrites: null, selectedId: selected.id, audit: { ...selected.audit, error: "SECRET_ERROR" }, candidates: [null, original, selected] }),
    message("invalid-provider", "valid-id", "secret\nprovider"),
    repair({ targetId: "invalid-provider", delivery: "withheld", termination: "interrupted", rewrites: null, candidates: "invalid", audit: null }),
  ]);
  const parse = JSON.parse;
  const spy = t.mock.method(JSON, "parse", (line, ...args) => parse(line, ...args));
  const report = await effectivenessReport(root, 1, now);
  assert.ok(!spy.mock.calls.some(({ arguments: [line] }) => typeof line === "string" && /SKIP_TOOL_|SKIP_PREPARED_/.test(line)));
  assert.match(report, /1 released, 1 withheld\.\nReleased verdicts: passed 1\.\nActive coverage gaps on original or selected replies: 2/);
  assert.match(report, /Known rewrite attempts: 1 \(0 local, 0 model, 1 unknown type\)\.\nReplies with no recorded rewrite count: 2/);
  assert.match(report, /Termination: interrupted 1, unknown 1/);
  assert.match(report, /Advisory checks on originals: 1 flag/);
  assert.deepEqual(row(report, "unknown"), ["2", "1", "0", "2", "1", "0", "0", "1", "unknown (0)"]);
  assert.doesNotMatch(report, /secret|SECRET|SKIP_|private|invalid-model/);
});

test("effectivenessReport reports the median and nearest-rank p95 for matched drafts", async (t) => {
  const { root, file } = await sessions(t);
  const original = candidate("original", "failed", [violation("dash", 13)]);
  const records = [message("target")];
  for (let i = 1; i <= 20; i++) {
    const key = `draft-${i}`;
    records.push(draft(key, now - i * 10), repair({ draftId: key, targetId: "target", selectedId: original.id, audit: original.audit }));
  }
  await file("project/session.jsonl", records);
  const report = await effectivenessReport(root, 1, now);
  assert.equal(row(report, "openai/gpt-main").at(-1), "105/190 (20)");
  assert.equal(row(report, "13 dash").at(-1), "105/190 (20)");
});

test("effectivenessReport handles absent history and uses a 30-day default", async (t) => {
  const { root, file } = await sessions(t);
  assert.equal(await effectivenessReport(join(root, "absent"), 1, now), "Reply Guard effectiveness (last 1 day)\nNo completed Reply Guard results in this window.");
  await file("project/session.jsonl", [repair(originalReply(undefined, "target"), now - 29 * day)]);
  assert.match(await effectivenessReport(root, undefined, now), /^Reply Guard effectiveness \(last 30 days\)\n1 released/);
  assert.equal(await effectivenessReport(root, "secret days", now), "Report days must be a positive integer within range.");
});
