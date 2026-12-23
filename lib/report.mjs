import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dayMs = 24 * 60 * 60 * 1000;
const terminations = new Set([
  "passed", "observed", "repair-unavailable", "configuration-error", "checker-unavailable", "partial-coverage",
  "rewrite-limit", "repeated-candidate", "interrupted", "cancelled", "superseded", "mode-changed",
  "writer-configuration", "writer-context-limit", "writer-cancelled", "writer-tool-call", "writer-error",
  "writer-malformed", "writer-empty", "writer-timeout",
]);
const interrupted = new Set(["interrupted", "cancelled", "superseded", "mode-changed"]);
const outcomes = new Set(["violation", "clear", "inapplicable"]);
const guardLine = /"customType"\s*:\s*"reply-guard-(?:draft|repair)"/;
const recordType = /^\s*\{\s*"type"\s*:\s*"([^"\\]+)"/;
const messageRole = /"message"\s*:\s*\{\s*"role"\s*:\s*"([^"\\]+)"/;
const entries = (value) => Array.isArray(value) ? value : [];
const id = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined;
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function timestamp(value) {
  if (typeof value === "number") return value;
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
}

function relevantLine(line) {
  const type = recordType.exec(line)?.[1];
  if (type === "custom" || !type) {
    if (line.startsWith('{"type":"custom","customType":')) return /^\{"type":"custom","customType":"reply-guard-(draft|repair)"/.test(line);
    if (guardLine.test(line)) return true;
  }
  if (type && type !== "message") return false;
  const role = messageRole.exec(line)?.[1];
  return role ? role === "assistant" : /"role"\s*:\s*"assistant"/.test(line);
}

function mainModel(message) {
  const { provider, model } = message;
  if (typeof provider !== "string" || typeof model !== "string") return;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(provider) || model.length > 128) return;
  if (/^(?:[a-z0-9][a-z0-9._@+-]*\/)?[a-z0-9][a-z0-9._:@+-]*$/i.test(model)) return `${provider}/${model}`;
}

function auditFor(audit, candidateId) {
  if (audit && typeof audit === "object" && (!candidateId || audit.candidateHash === undefined || audit.candidateHash === candidateId)) return audit;
}

export function coverageDetails(checks) {
  const details = new Set();
  for (const check of checks) {
    if (check?.disposition !== "active" || !check.incomplete) continue;
    if (entries(check.unknown).length) details.add("unresolved Markdown spans");
    for (const reason of [...entries(check.reasons), check.reason]) {
      if (typeof reason !== "string") continue;
      if (/Protection or source|reproduction intent/.test(reason)) details.add("unresolved Markdown spans");
      else if (/context limit|per-question limit/.test(reason)) details.add("context too long");
      else if (/input budget/.test(reason)) details.add("classifier input budget reached");
      else if (/request budget/.test(reason)) details.add("classifier request budget reached");
      else if (/deadline/.test(reason)) details.add("audit cancelled or deadline reached");
      else if (/transport failed|request failed/.test(reason)) details.add("classifier transport failed");
      else if (/served model|registry|classifier answer|Classifier response/.test(reason)) details.add("classifier unavailable or invalid response");
      else if (/Stale/.test(reason)) details.add("stale rule");
    }
  }
  return [...details];
}

function incompleteAudit(audit) {
  return !Array.isArray(audit?.checks) || audit.incomplete === true || audit.status === "incomplete"
    || audit.checks.some((check) => check?.disposition === "active" && (check.incomplete === true || !outcomes.has(check.outcome)));
}

function ruleResults(original, selected, released, changed) {
  const rules = [];
  const selectedChecks = new Map();
  for (const check of entries(selected?.checks)) {
    if (check?.disposition === "active" && id(check.id)) selectedChecks.set(check.id, selectedChecks.has(check.id) ? null : check);
  }
  for (const check of entries(original?.checks)) {
    if (check?.disposition !== "active" || !count(check.sourceRule)) continue;
    const label = id(check.id) && /^[a-z][a-z0-9-]{0,63}$/.test(check.id) ? check.id : "unknown";
    const match = selectedChecks.get(id(check.id));
    const covered = match?.sourceRule === check.sourceRule && match.incomplete !== true && outcomes.has(match.outcome);
    const flags = Number(check.outcome === "violation");
    const cleared = Number(changed && flags && covered && match.outcome === "clear");
    const incomplete = check.incomplete === true || !outcomes.has(check.outcome) || released && !covered;
    rules.push([`${check.sourceRule} ${label}`, { flags, cleared, incomplete }]);
  }
  return rules;
}

function rejectionReason(candidate) {
  const checks = entries(candidate.audit?.checks).filter((check) => typeof check?.id === "string" && check.id.startsWith("preserve-"));
  if (checks.some((check) => check.outcome === "violation")) return "preservation violation";
  if (candidate.preserved === false || candidate.audit?.preservation?.accepted === false) {
    if (checks.some((check) => entries(check.reasons).includes("Meaning-preservation confidence is inconclusive."))) return "preservation inconclusive";
    const [gap] = coverageDetails(checks);
    if (gap) return gap;
    return checks.some((check) => check.incomplete === true || check.outcome === "unavailable")
      ? "preservation incomplete" : "preservation unconfirmed";
  }
  return "candidate not released";
}

function summarize(data, draft, model, time) {
  const candidates = new Map(entries(data.candidates).filter((candidate) => id(candidate?.id)).map((candidate) => [candidate.id, candidate]));
  const released = data.delivery === "released";
  const selectedId = id(data.selectedId) ?? id(data.audit?.candidateHash);
  const originalId = draft?.hash ?? candidates.keys().next().value ?? (data.mode === "observe" || data.rewrites === 0 ? selectedId : undefined);
  const selectedCandidate = candidates.get(selectedId);
  const selected = auditFor(data.audit, selectedId) ?? auditFor(selectedCandidate?.audit, selectedId);
  const auditIsOriginal = originalId !== undefined && originalId === selectedId || !id(data.selectedId) && !released;
  const original = auditFor(candidates.get(originalId)?.audit, originalId)
    ?? (auditIsOriginal ? auditFor(data.audit, originalId) : undefined);
  const releaseVerified = released && !!selected && selectedCandidate?.preserved !== false && selected.preservation?.accepted !== false;
  const originalReleased = releaseVerified && !!originalId && originalId === selectedId;
  const changed = releaseVerified && !!originalId && !!selectedId && originalId !== selectedId;
  const rules = ruleResults(original, selected, releaseVerified, changed);
  const flags = rules.reduce((sum, [, rule]) => sum + rule.flags, 0);
  const cleared = rules.reduce((sum, [, rule]) => sum + rule.cleared, 0);
  const fixed = changed && flags > 0 && flags === cleared && selected?.status === "passed" && !incompleteAudit(selected);
  const checks = [...entries(original?.checks), ...entries(selected?.checks)];
  const gaps = coverageDetails(checks);
  const partial = checks.some((check) => check?.disposition === "active" && (check.outcome === "partial" ||
    check.outcome === "violation" && check.incomplete && entries(check.omitted).length));
  const reasons = new Map();
  let audited = 0;
  let rejected = 0;
  for (const candidate of candidates.values()) {
    if (!originalId || candidate.id === originalId) continue;
    audited++;
    if (releaseVerified && candidate.id === selectedId) continue;
    rejected++;
    increment(reasons, rejectionReason(candidate));
  }
  const reported = count(data.rewrites);
  const reportedLocal = count(data.localRewrites);
  const local = reportedLocal > reported ? undefined : reportedLocal;
  const loggedModel = new Set(entries(data.writerUsage).map((usage) => count(usage?.attempt))
    .filter((attempt) => attempt > 0 && (reported === undefined || attempt <= reported))).size;
  const attempts = Math.max(reported ?? (local ?? 0) + loggedModel, audited, +changed);
  const modelAttempts = local !== undefined && reported === attempts ? attempts - local : Math.min(loggedModel, attempts - (local ?? 0));
  if (!released || originalReleased || changed) {
    const withoutCandidate = attempts - +changed - rejected;
    if (withoutCandidate > 0) increment(reasons, "no distinct audited candidate", withoutCandidate);
    rejected = attempts - +changed;
  }
  return {
    time, model, rules, flags, cleared, released, changed, fixed, attempts, rejected, reasons, gaps, partial,
    advisoryFlags: entries(original?.checks).filter((check) => check?.disposition === "advisory" && check.outcome === "violation").length,
    advisoryIncomplete: original?.advisoryIncomplete === true,
    status: released && ["passed", "failed", "incomplete"].includes(selected?.status) ? selected.status : undefined,
    fallback: originalReleased && attempts > 0,
    incomplete: (released && !releaseVerified) || incompleteAudit(original) || incompleteAudit(selected) || rules.some(([, rule]) => rule.incomplete),
    wait: Number.isFinite(draft?.time) && draft.time <= time ? time - draft.time : undefined,
    missingAttempts: reported === undefined, local: local ?? 0, modelAttempts,
    rank: released ? 2 : interrupted.has(data.termination) ? 0 : 1,
    termination: terminations.has(data.termination) ? data.termination : "unknown",
  };
}

async function scanSession(file, start, now, results) {
  const drafts = new Map();
  const models = new Map();
  const stream = createReadStream(file);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!relevantLine(line)) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.type === "message" && entry.message?.role === "assistant" && id(entry.id)) {
        const model = mainModel(entry.message);
        if (model) models.set(entry.id, model);
        continue;
      }
      if (entry?.type !== "custom") continue;
      const data = entry.data;
      const time = timestamp(entry.timestamp);
      if (entry.customType === "reply-guard-draft" && id(data?.id)) {
        drafts.set(data.id, { time, hash: id(data.candidateHash) });
      }
      if (entry.customType !== "reply-guard-repair" || !["released", "withheld"].includes(data?.delivery)) continue;
      if (!Number.isFinite(time) || time < start || time > now) continue;
      const draftId = id(data.draftId);
      const targetId = id(data.targetId);
      const key = draftId ? `draft:${draftId}` : id(entry.id) ? JSON.stringify([entry.id, time, targetId]) : Symbol();
      const prior = results.get(key);
      const result = summarize(data, drafts.get(draftId), models.get(targetId), time);
      if (!prior || result.rank > prior.rank || result.rank === prior.rank && time > prior.time) results.set(key, result);
      else if (result.rank === prior.rank && time === prior.time) {
        prior.model ??= result.model;
        prior.wait ??= result.wait;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

function increment(map, key, amount = 1) {
  map.set(key, (map.get(key) ?? 0) + amount);
}

function totals() {
  return { replies: 0, flags: 0, cleared: 0, incomplete: 0, attempts: 0, rejected: 0, fallback: 0, changed: 0, wait: [] };
}

function add(group, result, rule = result) {
  group.flags += rule.flags;
  group.cleared += rule.cleared;
  group.incomplete += +rule.incomplete;
  group.replies++;
  if (rule !== result && !rule.flags) return;
  group.attempts += result.attempts;
  group.rejected += result.rejected;
  group.fallback += +result.fallback;
  group.changed += +result.changed;
  if (result.wait !== undefined) group.wait.push(result.wait);
}

function row(label, group) {
  const { wait, replies, flags, cleared, incomplete, attempts, rejected, fallback, changed } = group;
  wait.sort((a, b) => a - b);
  const n = wait.length;
  const middle = Math.floor(n / 2);
  const median = n % 2 ? wait[middle] : (wait[middle - 1] + wait[middle]) / 2;
  const latency = n ? `${median}/${wait[Math.ceil(n * 0.95) - 1]} (${n})` : "unknown (0)";
  return [label, replies, flags, cleared, incomplete, attempts, rejected, fallback, changed, latency].join(" | ");
}

function breakdown(map) {
  return [...map].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([key, n]) => `${key} ${n}`).join(", ");
}

async function directories(path) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return []; throw error; }
}

export async function effectivenessReport(sessionsDir, days = 30, now = Date.now()) {
  if (!Number.isSafeInteger(days) || days < 1 || !Number.isSafeInteger(days * dayMs)) return "Report days must be a positive integer within range.";
  if (!Number.isFinite(now)) return "Report time is invalid.";
  const start = now - days * dayMs;
  const lines = [`Reply Guard effectiveness (last ${days} ${days === 1 ? "day" : "days"})`];
  const results = new Map();
  let unreadable = 0;
  try {
    for (const project of await directories(sessionsDir)) {
      if (!project.isDirectory()) continue;
      const dir = join(sessionsDir, project.name);
      try {
        for (const session of await directories(dir)) {
          if (!session.isFile() || !session.name.endsWith(".jsonl")) continue;
          const file = join(dir, session.name);
          try {
            if ((await stat(file)).mtimeMs >= start) await scanSession(file, start, now, results);
          } catch { unreadable++; }
        }
      } catch { unreadable++; }
    }
  } catch { unreadable++; }
  if (unreadable) lines.push(`Unreadable session folders or files: ${unreadable}.`);
  if (!results.size) return [...lines, "No completed Reply Guard results in this window."].join("\n");

  const total = totals();
  const models = new Map();
  const rules = new Map();
  const reasons = new Map();
  const stops = new Map();
  const gaps = new Map();
  const statuses = new Map();
  let released = 0, fixed = 0, unknownAttempts = 0, local = 0, modelAttempts = 0;
  let advisoryFlags = 0, advisoryGaps = 0, partial = 0;
  for (const result of results.values()) {
    add(total, result);
    released += +result.released;
    if (result.released) increment(statuses, result.status ?? "unknown");
    for (const gap of result.gaps) increment(gaps, gap);
    partial += +result.partial;
    advisoryFlags += result.advisoryFlags;
    advisoryGaps += +result.advisoryIncomplete;
    fixed += +result.fixed;
    unknownAttempts += +result.missingAttempts;
    local += result.local;
    modelAttempts += result.modelAttempts;
    increment(stops, result.termination);
    for (const [reason, n] of result.reasons) increment(reasons, reason, n);
    const model = result.model ?? "unknown";
    if (!models.has(model)) models.set(model, totals());
    add(models.get(model), result);
    for (const [label, rule] of result.rules) {
      if (!rules.has(label)) rules.set(label, totals());
      add(rules.get(label), result, rule);
    }
  }
  lines.push(`${released} released, ${total.replies - released} withheld.`);
  if (released) lines.push(`Released verdicts: ${breakdown(statuses)}.`);
  lines.push(`Active coverage gaps on original or selected replies: ${total.incomplete}.`);
  if (partial) lines.push(`Replies with judgments on part of the text: ${partial}.`);
  if (gaps.size) lines.push(`Recorded gaps (can overlap): ${breakdown(gaps)}.`);
  lines.push(`Advisory checks on originals: ${advisoryFlags} flag${advisoryFlags === 1 ? "" : "s"}, ${advisoryGaps} replies with incomplete coverage.`);
  lines.push(`Known rewrite attempts: ${total.attempts} (${local} local, ${modelAttempts} model, ${total.attempts - local - modelAttempts} unknown type).`);
  if (unknownAttempts) lines.push(`Replies with no recorded rewrite count: ${unknownAttempts}.`);
  lines.push(`Fully fixed replies: ${fixed}. A fix clears all original active flags and passes all required checks.`);
  lines.push(`Termination: ${breakdown(stops)}.`);
  if (reasons.size) lines.push(`Rejection reasons: ${breakdown(reasons)}.`);
  const columns = "Flags | Cleared | Incomplete | Attempts | Rejected | Fallback | Changed | Wait ms (median/p95, n)";
  lines.push("", `Main model | Replies | ${columns}`, row("All", total));
  for (const [model, group] of [...models].sort(([a], [b]) => a.localeCompare(b))) lines.push(row(model, group));
  if (rules.size) {
    lines.push("", `Active rule | Replies | ${columns}`);
    for (const [label, group] of [...rules].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))) lines.push(row(label, group));
    lines.push("Rule rewrite and wait counts cover replies originally flagged for that rule.");
  }
  lines.push("", "Flags count active findings on the original. Cleared counts flags that passed on the release.",
    "Incomplete counts replies with gaps on the original or selected reply.",
    "Rejected counts attempts that did not reach the user. Fallback counts original replies released after a repair attempt.");
  return lines.join("\n");
}
