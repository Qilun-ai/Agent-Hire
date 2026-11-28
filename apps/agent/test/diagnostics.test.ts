import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueUrl, readLogs, redact } from "../src/tools/diagnostics.js";

test("redact masks keys, tokens, e-mail addresses and phone numbers", () => {
	const text = [
		"key=AIzaSyA1234567890abcdefghijklmnop used",
		"Authorization: Bearer abcdefghijklmnop.qrstuv",
		'{"opencode_api_key": "oc_secretsecret", "model": "m1"}',
		"GET /agent/events?token=abc123def456 200",
		"mail john.smith@example.com phone +1 (555) 010-0142",
		"took 1234 ms, 237 companies",
	].join("\n");
	const out = redact(text);
	assert.ok(!out.includes("AIzaSyA1234567890"), out);
	assert.ok(!out.includes("abcdefghijklmnop.qrstuv"));
	assert.ok(!out.includes("oc_secretsecret"));
	assert.ok(!out.includes("abc123def456"));
	assert.ok(!out.includes("john.smith@example.com"));
	assert.ok(!out.includes("010-0142"));
	assert.ok(out.includes("took 1234 ms, 237 companies"), "ordinary numbers stay");
	assert.ok(out.includes('"model": "m1"'));
});

test("readLogs tails the API logs, filters lines and reads the newest scrape run", async () => {
	const root = mkdtempSync(join(tmpdir(), "agent-hire-logs-"));
	const logs = join(root, "logs");
	mkdirSync(logs);
	const lines = Array.from({ length: 50 }, (_, i) => (i === 40 ? "ERROR scrape of acme failed key=sk-abcdefghijklmnop" : `line ${i}`));
	writeFileSync(join(logs, "api.log"), lines.join("\n") + "\n");
	writeFileSync(join(logs, "agent.log"), "agent started\n");

	const tailed = await readLogs({ source: "api", lines: 10 }, { AGENT_HIRE_LOG_DIR: logs });
	assert.equal(tailed.text.split("\n").length, 10);
	assert.ok(tailed.text.endsWith("line 49"));

	const filtered = await readLogs({ source: "api", lines: 100, contains: "error" }, { AGENT_HIRE_LOG_DIR: logs });
	assert.equal(filtered.text, "ERROR scrape of acme failed key=[redacted]");

	const runs = join(root, "runs");
	mkdirSync(join(runs, "20261101T000000Z-aaaaaa"), { recursive: true });
	mkdirSync(join(runs, "20261128T000000Z-bbbbbb"), { recursive: true });
	writeFileSync(join(runs, "20261101T000000Z-aaaaaa", "scrape.log"), "old run\n");
	writeFileSync(join(runs, "20261128T000000Z-bbbbbb", "scrape.log"), "new run\n");
	const scraper = await readLogs({ source: "scraper", lines: 50 }, { AGENT_HIRE_SCRAPE_RUNS_DIR: runs });
	assert.equal(scraper.text, "new run");
	const escape = await readLogs({ source: "scraper", lines: 50, runId: "../logs" }, { AGENT_HIRE_SCRAPE_RUNS_DIR: runs });
	assert.equal(escape.text, "", "run ids cannot leave the runs folder");

	const missing = await readLogs({ source: "api", lines: 10 }, {});
	assert.equal(missing.text, "");
	assert.ok(missing.note);
});

test("issueUrl builds a masked GitHub new-issue link that fits in a URL", () => {
	const draft = issueUrl({
		title: "Scrape stops for john@example.com",
		whatHappened: "Scraping Workday sites returns 0 jobs.",
		steps: "1. Scrape Acme\n2. Look at the count",
		logExcerpt: Array.from({ length: 2000 }, (_, i) => `log line ${i} token=secret${i}`).join("\n"),
		version: "0.2.0-test",
	});
	assert.ok(draft.url.startsWith("https://github.com/Qilun-ai/Agent-Hire/issues/new?"));
	assert.ok(draft.url.length <= 7500, String(draft.url.length));
	assert.ok(draft.truncated);
	const params = new URL(draft.url).searchParams;
	assert.equal(params.get("title"), "Scrape stops for [email]");
	const body = params.get("body") ?? "";
	assert.ok(body.includes("Scraping Workday sites returns 0 jobs."));
	assert.ok(body.includes("Agent-Hire 0.2.0-test"));
	assert.ok(body.includes("log line 1999"), "the newest log lines are kept");
	assert.ok(!/token=secret/.test(body));
});
