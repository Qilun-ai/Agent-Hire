// Self-diagnosis: the agent reads Agent-Hire's own logs, and drafts a GitHub issue the user can
// review and submit when something is Agent-Hire's fault. Nothing is ever posted automatically.
import { open, readdir, stat } from "node:fs/promises";
import { platform, release } from "node:os";
import { join } from "node:path";

const ISSUES_URL = "https://github.com/Qilun-ai/Agent-Hire/issues/new";
/** Browsers and GitHub accept URLs of this length comfortably; longer bodies are cut. */
const MAX_ISSUE_URL = 7500;
const MAX_TAIL_BYTES = 2_000_000;

export type LogSource = "api" | "agent" | "scraper";

/**
 * Masks secrets and personal details before log text reaches the model or an issue draft:
 * API keys and tokens, bearer headers, key-like JSON fields, e-mail addresses and phone numbers.
 */
export function redact(text: string): string {
	return text
		.replace(/\b(sk-ant-|sk-or-|sk-|nvapi-|AIza|hf_|gh[opsu]_|xox[abp]-|oc_)[A-Za-z0-9_\-]{8,}/g, "$1[redacted]")
		.replace(/(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi, "$1[redacted]")
		.replace(/(^|[\s?&;,(])((?:token|key|api_key|apikey|access_token|secret|password)=)[^&\s"',)]+/gim, "$1$2[redacted]")
		.replace(/("(?:[a-z_]*(?:api_key|_key|token|secret|password))"\s*:\s*")[^"]+/gi, "$1[redacted]")
		.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
		.replace(/\+?\d[\d ().-]{8,}\d/g, (match) => (match.replace(/\D/g, "").length >= 9 ? "[phone]" : match));
}

/** The last `lines` lines of a file, reading at most the final 2 MB. */
async function tail(path: string, lines: number): Promise<string> {
	const size = (await stat(path)).size;
	const start = Math.max(0, size - MAX_TAIL_BYTES);
	const handle = await open(path, "r");
	try {
		const buffer = Buffer.alloc(size - start);
		await handle.read(buffer, 0, buffer.length, start);
		const text = buffer.toString("utf8").split("\n");
		if (start > 0) text.shift();
		if (text.at(-1) === "") text.pop();
		return text.slice(-lines).join("\n");
	} finally {
		await handle.close();
	}
}

/** Where the launcher writes api*.log and agent*.log (install folder logs/, or .run/ from a checkout). */
function logDirectory(env: NodeJS.ProcessEnv): string {
	return env.AGENT_HIRE_LOG_DIR || env.AGENT_HIRE_RUN_DIR || "";
}

export interface LogRequest {
	source: LogSource;
	lines: number;
	contains?: string;
	/** Scraper only: the run to read; the newest run when omitted. */
	runId?: string;
	/** Scraper only: the folder holding the runs (from the API's status). */
	runsDir?: string;
}

export interface LogResult {
	source: LogSource;
	files: string[];
	text: string;
	note?: string;
}

export async function readLogs(request: LogRequest, env: NodeJS.ProcessEnv = process.env): Promise<LogResult> {
	const lines = Math.min(Math.max(request.lines, 10), 1000);
	let files: string[] = [];
	if (request.source === "scraper") {
		const root = request.runsDir || env.AGENT_HIRE_SCRAPE_RUNS_DIR || "";
		if (!root) return { source: "scraper", files: [], text: "", note: "The scrape runs folder is not known." };
		let runId = request.runId;
		if (!runId) {
			const runs = (await readdir(root).catch(() => [] as string[])).filter((name) => /^\d{8}T\d{6}Z/.test(name)).sort();
			runId = runs.at(-1);
		}
		if (!runId || /[/\\]|\.\./.test(runId)) return { source: "scraper", files: [], text: "", note: "No scrape run found." };
		files = [join(root, runId, "scrape.log")];
	} else {
		const dir = logDirectory(env);
		if (!dir) return { source: request.source, files: [], text: "", note: "The log folder is not known (AGENT_HIRE_LOG_DIR is not set)." };
		const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.startsWith(request.source) && name.endsWith(".log"));
		files = names.sort().map((name) => join(dir, name));
	}
	const parts: string[] = [];
	const found: string[] = [];
	for (const file of files) {
		const text = await tail(file, request.contains ? 5000 : lines).catch(() => null);
		if (text === null) continue;
		found.push(file);
		let body = text;
		if (request.contains) {
			const needle = request.contains.toLowerCase();
			body = text.split("\n").filter((line) => line.toLowerCase().includes(needle)).slice(-lines).join("\n");
		}
		parts.push(files.length > 1 ? `== ${file.split(/[/\\]/).pop()}\n${body}` : body);
	}
	if (!found.length) return { source: request.source, files: [], text: "", note: `No ${request.source} log file found.` };
	return { source: request.source, files: found, text: redact(parts.join("\n\n")) };
}

export interface IssueDraft {
	title: string;
	whatHappened: string;
	expected?: string;
	steps?: string;
	logExcerpt?: string;
	version?: string;
}

/** A prefilled "new issue" link on GitHub. The user reviews the text and presses Submit themselves. */
export function issueUrl(draft: IssueDraft): { url: string; body: string; truncated: boolean } {
	const section = (heading: string, text?: string) => (text?.trim() ? `### ${heading}\n${redact(text.trim())}\n\n` : "");
	const environment = `Agent-Hire ${draft.version || "unknown version"} · ${platform()} ${release()} · Node ${process.versions.node}`;
	const head =
		section("What happened", draft.whatHappened) +
		section("What was expected", draft.expected) +
		section("Steps to reproduce", draft.steps) +
		`### Environment\n${environment}\n\n`;
	const footer = "_Drafted by the Agent-Hire agent; secrets, e-mail addresses and phone numbers were masked. Please check the text before submitting._";
	const title = redact(draft.title.trim()).slice(0, 120);
	const build = (excerpt: string) =>
		head + (excerpt ? `### Log excerpt\n\`\`\`\n${excerpt}\n\`\`\`\n\n` : "") + footer;
	const link = (body: string) => `${ISSUES_URL}?${new URLSearchParams({ title, body }).toString()}`;
	let excerpt = draft.logExcerpt ? redact(draft.logExcerpt.trim()) : "";
	let body = build(excerpt);
	let truncated = false;
	while (link(body).length > MAX_ISSUE_URL && excerpt) {
		excerpt = excerpt.slice(Math.floor(excerpt.length * 0.3));
		excerpt = excerpt.length < 200 ? "" : `…\n${excerpt.slice(excerpt.indexOf("\n") + 1)}`;
		body = build(excerpt);
		truncated = true;
	}
	if (link(body).length > MAX_ISSUE_URL) {
		body = body.slice(0, 4000) + "\n\n…(cut to fit the link)";
		truncated = true;
	}
	return { url: link(body), body, truncated };
}
