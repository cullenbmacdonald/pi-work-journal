import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const FAKE_AGENT_DIR = "/tmp/pi-work-journal-test-agent";

vi.mock("@earendil-works/pi-coding-agent", () => ({
	getAgentDir: () => FAKE_AGENT_DIR,
}));

vi.mock("@earendil-works/pi-tui", () => ({
	matchesKey: () => false,
	visibleWidth: (s: string) => s.length,
}));

let testables: Awaited<ReturnType<typeof loadTestables>>;
let extensionFactory: Awaited<ReturnType<typeof loadExtensionFactory>>;
const TEMP_DIRS: string[] = [];

async function loadTestables() {
	const mod = await import("../extensions/work-journal");
	return mod.__testables;
}

async function loadExtensionFactory() {
	const mod = await import("../extensions/work-journal");
	return mod.default;
}

beforeAll(async () => {
	testables = await loadTestables();
	extensionFactory = await loadExtensionFactory();
});

afterEach(() => {
	if (existsSync(FAKE_AGENT_DIR)) {
		rmSync(FAKE_AGENT_DIR, { recursive: true, force: true });
	}
	for (const dir of TEMP_DIRS.splice(0, TEMP_DIRS.length)) {
		if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
	}
});

function createSessionFile(projectSlug: string, filename: string, entries: object[]): string {
	const dir = join(FAKE_AGENT_DIR, "sessions", projectSlug);
	mkdirSync(dir, { recursive: true });
	const filePath = join(dir, filename);
	const content = entries.map((e) => JSON.stringify(e)).join("\n");
	writeFileSync(filePath, content, "utf-8");
	return filePath;
}

function makeMessageEntry(role: string, text: string, timestamp: number) {
	return {
		type: "message",
		timestamp: new Date(timestamp).toISOString(),
		message: {
			role,
			content: text,
			timestamp,
		},
	};
}

function createProjectWithVault() {
	const cwd = mkdtempSync(join(tmpdir(), "pi-work-journal-cwd-"));
	const vault = mkdtempSync(join(tmpdir(), "pi-work-journal-vault-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "work-journal.json"),
		JSON.stringify({ vaultPath: vault, filePattern: "{{date}}-worklog.md" }),
		"utf-8",
	);
	TEMP_DIRS.push(cwd, vault);
	return { cwd, vault };
}

describe("work-journal helpers", () => {
	it("resolves filenames with explicit date", () => {
		const result = testables.resolveFilename("{{date}}-worklog.md", "2026-05-22");
		expect(result).toBe("2026-05-22-worklog.md");
	});

	it("validates ISO dates strictly", () => {
		expect(testables.isIsoDateString("2026-05-22")).toBe(true);
		expect(testables.isIsoDateString("2024-02-29")).toBe(true);
		expect(testables.isIsoDateString("2025-02-29")).toBe(false);
		expect(testables.isIsoDateString("2026-5-2")).toBe(false);
		expect(testables.isIsoDateString("not-a-date")).toBe(false);
	});

	it("builds monday-sunday week range from a reference date", () => {
		const range = testables.getWeekRangeForDate("2026-05-22"); // Friday
		expect(range.startDate).toBe("2026-05-18");
		expect(range.endDate).toBe("2026-05-24");
	});

	it("expands date ranges inclusively", () => {
		const dates = testables.getDateStringsInRange("2026-05-18", "2026-05-20");
		expect(dates).toEqual(["2026-05-18", "2026-05-19", "2026-05-20"]);
	});

	it("extracts title/body from explicit title format", () => {
		const input = "Title: Fix session carryover\n\nUpdated prompt handling.";
		const result = testables.extractTitleAndBody(input);
		expect(result.title).toBe("Fix session carryover");
		expect(result.body).toContain("Updated prompt handling");
	});

	it("splits work into segments using large time gaps", () => {
		const base = Date.parse("2026-05-22T09:00:00.000Z");
		const messages = [
			{ role: "user", text: "a", timestampMs: base },
			{ role: "assistant", text: "b", timestampMs: base + 10 * 60 * 1000 },
			{ role: "user", text: "c", timestampMs: base + 2 * 60 * 60 * 1000 },
			{ role: "assistant", text: "d", timestampMs: base + 2 * 60 * 60 * 1000 + 5 * 60 * 1000 },
		];

		const segments = testables.splitIntoWorkSegments(messages, 90);
		expect(segments).toHaveLength(2);
		expect(segments[0]?.messageCount).toBe(2);
		expect(segments[1]?.messageCount).toBe(2);
	});

	it("builds EOD missing-only instruction", () => {
		const text = testables.buildEodMissingInstruction({
			project: "pi-work-journal",
			cwd: "/tmp/pi-work-journal",
			filePath: "/tmp/journal/2026-05-22.md",
			fileExists: true,
			existingContent: "# 2026-05-22\n\n### 09:00 — proj: did x",
			dailyLink: "[[2026-05-22]]",
			todayDate: "2026-05-22",
			sessionCount: 5,
			contributingSessionCount: 3,
			transcript: "[2026-05-22T09:00:00.000Z] user: ...",
		});

		expect(text).toContain("ONLY items missing");
		expect(text).toContain("Title: EOD missing items");
		expect(text).toContain("If everything is already covered");
	});

	it("builds weekly review instruction", () => {
		const text = testables.buildWeeklyReviewInstruction({
			project: "pi-work-journal",
			cwd: "/tmp/pi-work-journal",
			filePath: "/tmp/journal/2026-05-18_to_2026-05-24-weekly-review.md",
			startDate: "2026-05-18",
			endDate: "2026-05-24",
			worklogDayCount: 7,
			dailyLinks: "[[2026-05-18]] [[2026-05-19]]",
			existingWeeklyReviewContent: "",
			existingDailyJournals: "# 2026-05-18\n...",
		});

		expect(text).toContain("Weekly Review: 2026-05-18 → 2026-05-24");
		expect(text).toContain("## Uncompleted work");
		expect(text).toContain("Monday restart context");
	});

	it("normalizes and validates weekly review drafts", () => {
		const draft = "```markdown\n# Weekly Review: 2026-05-18 → 2026-05-24\n\n## Highlights\n- a\n\n## Lowlights\n- b\n\n## Uncompleted work\n- [ ] c\n\n## Monday restart context\n- d\n```";
		const normalized = testables.normalizeWeeklyReviewDraft(draft, "2026-05-18", "2026-05-24");
		expect(normalized.startsWith("# Weekly Review: 2026-05-18 → 2026-05-24")).toBe(true);
		expect(testables.isValidWeeklyReviewDraft(normalized, "2026-05-18", "2026-05-24")).toBe(true);
	});

	it("normalizes fenced markdown model output", () => {
		const input = "```markdown\n# 2026-05-22\n\n### 09:00 — proj: Start\n```";
		expect(testables.normalizeModelMarkdownOutput(input)).toBe("# 2026-05-22\n\n### 09:00 — proj: Start");
	});

	it("normalizes reconcile draft by slicing from day header", () => {
		const input =
			"Written to /tmp/file.md\n\n# 2026-05-22\n\n### 09:00 — proj: Start\n\nBody";
		expect(testables.normalizeReconcileDraft(input, "2026-05-22").startsWith("# 2026-05-22")).toBe(true);
	});

	it("rejects non-markdown reconcile summary text", () => {
		const bad = "Written to /tmp/worklog.md. The journal covers 13 entries.";
		expect(testables.isValidReconcileDraft(bad, "2026-05-22")).toBe(false);
		const good = "# 2026-05-22\n\n### 09:00 — proj: Start";
		expect(testables.isValidReconcileDraft(good, "2026-05-22")).toBe(true);
	});

	it("captures latest assistant snapshot with entry id", () => {
		const fakeCtx: any = {
			sessionManager: {
				getBranch: () => [
					{ type: "message", id: "1", message: { role: "assistant", content: "older" } },
					{ type: "message", id: "2", message: { role: "assistant", content: "latest" } },
				],
			},
		};
		const snap = testables.getLatestAssistantSnapshotFromBranch(fakeCtx);
		expect(snap.entryId).toBe("2");
		expect(snap.text).toBe("latest");
	});
});

describe("ensureWeekWorklogs", () => {
	it("creates placeholder worklog when a day has no Pi session activity", async () => {
		const { cwd, vault } = createProjectWithVault();
		const branch: any[] = [];
		const fakeCtx: any = {
			cwd,
			ui: { notify: vi.fn() },
			sessionManager: { getBranch: () => branch },
			sendUserMessage: vi.fn(async () => {}),
			waitForIdle: vi.fn(async () => {}),
		};

		const result = await testables.ensureWeekWorklogs({
			ctx: fakeCtx,
			startDate: "2026-05-19",
			endDate: "2026-05-19",
		});

		expect(result.noActivityDates).toEqual(["2026-05-19"]);
		expect(result.createdDates).toHaveLength(0);
		expect(result.failedDates).toHaveLength(0);
		const outPath = join(vault, "2026-05-19-worklog.md");
		expect(existsSync(outPath)).toBe(true);
		expect(readFileSync(outPath, "utf-8")).toContain("No recorded work");
		expect(fakeCtx.sendUserMessage).not.toHaveBeenCalled();
	});

	it("auto-reconciles a missing day when Pi activity exists", async () => {
		const { cwd, vault } = createProjectWithVault();
		const day = "2026-05-20";
		const ts = Date.parse("2026-05-20T10:00:00.000Z");
		createSessionFile("--project-auto--", "s1.jsonl", [
			makeMessageEntry("user", "did work", ts),
			makeMessageEntry("assistant", "implemented", ts + 60000),
		]);

		let id = 1;
		const fakeCtx: any = {
			cwd,
			ui: { notify: vi.fn() },
			sessionManager: { getBranch: () => [], getSessionFile: () => "parent.jsonl" },
			sendUserMessage: vi.fn(async () => {}),
			waitForIdle: vi.fn(async () => {}),
			newSession: vi.fn(async ({ withSession }: any) => {
				const dateBranch: any[] = [];
				const dateCtx: any = {
					cwd,
					ui: { notify: vi.fn() },
					sessionManager: { getBranch: () => dateBranch, getSessionFile: () => "date.jsonl" },
					sendUserMessage: vi.fn(async (instruction: string) => {
						const m = instruction.match(/Line 1 must be exactly: # (\d{4}-\d{2}-\d{2})/);
						const target = m?.[1] || day;
						dateBranch.push({
							type: "message",
							id: String(id++),
							message: {
								role: "assistant",
								content: `# ${target}\n\n### 10:00–10:10 — test: Reconciled\n\n- did work`,
							},
						});
					}),
					waitForIdle: vi.fn(async () => {}),
				};
				await withSession(dateCtx);
			}),
		};

		const result = await testables.ensureWeekWorklogs({ ctx: fakeCtx, startDate: day, endDate: day });
		expect(result.createdDates).toEqual([day]);
		expect(result.failedDates).toHaveLength(0);
		const outPath = join(vault, `${day}-worklog.md`);
		expect(readFileSync(outPath, "utf-8")).toContain("# 2026-05-20");
		expect(readFileSync(outPath, "utf-8")).toContain("Reconciled");
	});
});

describe("journal-weekly-review command", () => {
	it("runs missing-day reconcile inside newSession context (not command ctx)", async () => {
		const { cwd, vault } = createProjectWithVault();

		// Seed one day with activity so ensureWeekWorklogs must prompt the model.
		const activeDay = "2026-05-18";
		const ts = Date.parse("2026-05-18T09:00:00.000Z");
		createSessionFile("--weekly-cmd--", "s1.jsonl", [
			makeMessageEntry("user", "kickoff", ts),
			makeMessageEntry("assistant", "implemented", ts + 30000),
		]);

		const commands = new Map<string, any>();
		const fakePi: any = {
			registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
			setModel: vi.fn(async () => true),
		};
		extensionFactory(fakePi);
		const weekly = commands.get("journal-weekly-review");
		expect(weekly).toBeTruthy();

		const newBranch: any[] = [];
		let id = 1;
		const sendInNewCtx = vi.fn(async (instruction: string) => {
			if (instruction.includes("Line 1 must be exactly: # ")) {
				const m = instruction.match(/Line 1 must be exactly: # (\d{4}-\d{2}-\d{2})/);
				const day = m?.[1] || activeDay;
				newBranch.push({
					type: "message",
					id: String(id++),
					message: { role: "assistant", content: `# ${day}\n\n### 09:00 — test: Reconciled\n\n- done` },
				});
				return;
			}
			if (instruction.includes("# Weekly Review:")) {
				const m = instruction.match(/# Weekly Review: (\d{4}-\d{2}-\d{2}) → (\d{4}-\d{2}-\d{2})/);
				const start = m?.[1] || "2026-05-18";
				const end = m?.[2] || "2026-05-24";
				newBranch.push({
					type: "message",
					id: String(id++),
					message: {
						role: "assistant",
						content: `# Weekly Review: ${start} → ${end}\n\n## Highlights\n- shipped\n\n## Lowlights\n- context switching\n\n## Uncompleted work\n- [ ] follow up\n\n## Monday restart context\n- triage`,
					},
				});
			}
		});

		const originCtx: any = {
			cwd,
			ui: {
				notify: vi.fn(),
				custom: vi.fn(async () => "cancel"),
				editor: vi.fn(async () => ""),
			},
			modelRegistry: { find: vi.fn() },
			model: undefined,
			sessionManager: {
				getSessionFile: () => "origin.jsonl",
				getBranch: () => [],
			},
			newSession: vi.fn(async ({ withSession }: any) => {
				const newCtx: any = {
					cwd,
					ui: { notify: vi.fn() },
					sessionManager: {
						getBranch: () => newBranch,
						getSessionFile: () => "weekly.jsonl",
					},
					sendUserMessage: sendInNewCtx,
					waitForIdle: vi.fn(async () => {}),
					switchSession: vi.fn(async (_path: string, { withSession: withOrigin }: any) => withOrigin(originCtx)),
					newSession: vi.fn(async ({ withSession: withDateSession }: any) => {
						const dateBranch: any[] = [];
						const dateCtx: any = {
							cwd,
							ui: { notify: vi.fn() },
							sessionManager: { getBranch: () => dateBranch, getSessionFile: () => "date.jsonl" },
							sendUserMessage: vi.fn(async (instruction: string) => {
								sendInNewCtx(instruction);
								const m = instruction.match(/Line 1 must be exactly: # (\d{4}-\d{2}-\d{2})/);
								const target = m?.[1] || activeDay;
								dateBranch.push({
									type: "message",
									id: String(id++),
									message: { role: "assistant", content: `# ${target}\n\n### 09:00 — test: Reconciled\n\n- done` },
								});
							}),
							waitForIdle: vi.fn(async () => {}),
						};
						await withDateSession(dateCtx);
					}),
				};
				await withSession(newCtx);
			}),
		};

		await expect(weekly.handler("2026-05-18", originCtx)).resolves.toBeUndefined();
		expect(sendInNewCtx).toHaveBeenCalled();
		// If command ctx were incorrectly used, this would throw before reaching here.
		expect(existsSync(join(vault, "2026-05-18-worklog.md"))).toBe(true);
	});
});

describe("extractMessagesFromSessionFile", () => {
	it("extracts messages matching the target date", () => {
		const base = Date.parse("2026-05-22T14:00:00.000Z");
		const filePath = createSessionFile("--project-a--", "session1.jsonl", [
			makeMessageEntry("user", "hello", base),
			makeMessageEntry("assistant", "hi there", base + 5000),
			makeMessageEntry("user", "next day msg", Date.parse("2026-05-23T09:00:00.000Z")),
		]);

		const messages = testables.extractMessagesFromSessionFile(filePath, "2026-05-22");
		expect(messages).toHaveLength(2);
		expect(messages[0].role).toBe("user");
		expect(messages[0].text).toBe("hello");
		expect(messages[1].role).toBe("assistant");
		expect(messages[1].text).toBe("hi there");
	});

	it("prefers message.timestamp when it is an ISO string", () => {
		const preferredTs = "2026-05-22T00:10:00.000Z";
		const filePath = createSessionFile("--project-a--", "session-iso-ts.jsonl", [
			{
				type: "message",
				timestamp: "2026-05-21T23:59:00.000Z",
				message: {
					role: "user",
					content: "utc timestamp should win",
					timestamp: preferredTs,
				},
			},
		]);

		const preferredDate = new Date(preferredTs);
		const targetDate = `${preferredDate.getFullYear()}-${String(preferredDate.getMonth() + 1).padStart(2, "0")}-${String(
			preferredDate.getDate(),
		).padStart(2, "0")}`;

		const messages = testables.extractMessagesFromSessionFile(filePath, targetDate);
		expect(messages).toHaveLength(1);
		expect(messages[0].timestampMs).toBe(Date.parse(preferredTs));
	});

	it("ignores non-message entries", () => {
		const base = Date.parse("2026-05-22T14:00:00.000Z");
		const filePath = createSessionFile("--project-b--", "session2.jsonl", [
			{ type: "tool_call", timestamp: new Date(base).toISOString(), tool: "bash" },
			makeMessageEntry("user", "real message", base + 1000),
			{ type: "system", timestamp: new Date(base).toISOString() },
		]);

		const messages = testables.extractMessagesFromSessionFile(filePath, "2026-05-22");
		expect(messages).toHaveLength(1);
		expect(messages[0].text).toBe("real message");
	});

	it("returns empty array for non-existent file", () => {
		const messages = testables.extractMessagesFromSessionFile("/nonexistent/path.jsonl", "2026-05-22");
		expect(messages).toHaveLength(0);
	});

	it("handles malformed lines gracefully", () => {
		const dir = join(FAKE_AGENT_DIR, "sessions", "--project-c--");
		mkdirSync(dir, { recursive: true });
		const filePath = join(dir, "bad.jsonl");
		const base = Date.parse("2026-05-22T10:00:00.000Z");
		const content = [
			"not valid json",
			"",
			JSON.stringify(makeMessageEntry("user", "good line", base)),
			"{broken json{{{",
		].join("\n");
		writeFileSync(filePath, content, "utf-8");

		const messages = testables.extractMessagesFromSessionFile(filePath, "2026-05-22");
		expect(messages).toHaveLength(1);
		expect(messages[0].text).toBe("good line");
	});

	it("skips internal journal generation sessions", () => {
		const base = Date.parse("2026-05-22T10:00:00.000Z");
		const filePath = createSessionFile("--project-internal--", "journal.jsonl", [
			makeMessageEntry("user", "<!-- pi-work-journal:internal-generation-session -->\nReconcile prompt", base),
			makeMessageEntry("assistant", "# 2026-05-22\n\nGenerated journal", base + 1000),
		]);

		const messages = testables.extractMessagesFromSessionFile(filePath, "2026-05-22");
		expect(messages).toHaveLength(0);
	});
});

describe("getAllSessionFilePaths", () => {
	it("returns empty array when sessions dir does not exist", () => {
		const files = testables.getAllSessionFilePaths();
		expect(files).toHaveLength(0);
	});

	it("collects .jsonl files across all project directories", () => {
		const base = Date.parse("2026-05-22T10:00:00.000Z");
		createSessionFile("--project-alpha--", "s1.jsonl", [makeMessageEntry("user", "a", base)]);
		createSessionFile("--project-alpha--", "s2.jsonl", [makeMessageEntry("user", "b", base)]);
		createSessionFile("--project-beta--", "s3.jsonl", [makeMessageEntry("user", "c", base)]);

		const files = testables.getAllSessionFilePaths();
		expect(files).toHaveLength(3);
		expect(files.some((f: string) => f.includes("--project-alpha--"))).toBe(true);
		expect(files.some((f: string) => f.includes("--project-beta--"))).toBe(true);
	});

	it("ignores non-jsonl files", () => {
		const dir = join(FAKE_AGENT_DIR, "sessions", "--project-x--");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "notes.txt"), "not a session", "utf-8");
		writeFileSync(join(dir, "real.jsonl"), JSON.stringify(makeMessageEntry("user", "hi", Date.now())), "utf-8");

		const files = testables.getAllSessionFilePaths();
		expect(files).toHaveLength(1);
		expect(files[0]).toContain("real.jsonl");
	});
});

describe("collectMessagesAcrossAllSessions", () => {
	it("collects messages from multiple projects for a target date", () => {
		const base = Date.parse("2026-05-22T09:00:00.000Z");
		createSessionFile("--project-one--", "morning.jsonl", [
			makeMessageEntry("user", "started work on feature X", base),
			makeMessageEntry("assistant", "here is the implementation", base + 60000),
		]);
		createSessionFile("--project-two--", "afternoon.jsonl", [
			makeMessageEntry("user", "reviewing PR", base + 4 * 60 * 60 * 1000),
			makeMessageEntry("assistant", "looks good", base + 4 * 60 * 60 * 1000 + 30000),
		]);
		// Different date - should not be included
		createSessionFile("--project-one--", "yesterday.jsonl", [
			makeMessageEntry("user", "old message", Date.parse("2026-05-21T15:00:00.000Z")),
		]);

		const result = testables.collectMessagesAcrossAllSessions("2026-05-22");
		expect(result.messages).toHaveLength(4);
		expect(result.contributingSessionCount).toBe(2);
		expect(result.scannedSessionCount).toBeGreaterThanOrEqual(3);
		// Should be sorted by timestamp
		expect(result.messages[0].text).toBe("started work on feature X");
		expect(result.messages[3].text).toBe("looks good");
	});

	it("collects messages across a date range", () => {
		createSessionFile("--project-range--", "s1.jsonl", [
			makeMessageEntry("user", "monday", Date.parse("2026-05-18T09:00:00.000Z")),
			makeMessageEntry("assistant", "wednesday", Date.parse("2026-05-20T09:00:00.000Z")),
			makeMessageEntry("user", "next week", Date.parse("2026-05-25T09:00:00.000Z")),
		]);

		const result = testables.collectMessagesAcrossAllSessionsInRange("2026-05-18", "2026-05-24");
		expect(result.messages).toHaveLength(2);
		expect(result.messages[0].text).toBe("monday");
		expect(result.messages[1].text).toBe("wednesday");
	});

	it("deduplicates identical messages", () => {
		const base = Date.parse("2026-05-22T12:00:00.000Z");
		// Same message appearing in two files (e.g. branching)
		createSessionFile("--project-dup--", "s1.jsonl", [
			makeMessageEntry("user", "duplicated message", base),
		]);
		createSessionFile("--project-dup--", "s2.jsonl", [
			makeMessageEntry("user", "duplicated message", base),
		]);

		const result = testables.collectMessagesAcrossAllSessions("2026-05-22");
		expect(result.messages).toHaveLength(1);
	});

	it("returns zero messages when no sessions match the date", () => {
		const base = Date.parse("2026-05-21T10:00:00.000Z");
		createSessionFile("--project-z--", "old.jsonl", [
			makeMessageEntry("user", "yesterday work", base),
		]);

		const result = testables.collectMessagesAcrossAllSessions("2026-05-22");
		expect(result.messages).toHaveLength(0);
		expect(result.contributingSessionCount).toBe(0);
		expect(result.scannedSessionCount).toBe(1);
	});

	it("returns empty result when no sessions exist at all", () => {
		const result = testables.collectMessagesAcrossAllSessions("2026-05-22");
		expect(result.messages).toHaveLength(0);
		expect(result.scannedSessionCount).toBe(0);
		expect(result.contributingSessionCount).toBe(0);
	});
});
