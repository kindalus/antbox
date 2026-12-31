import process from "node:process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import fs from "node:fs/promises";
import { describe, it } from "bdd";
import { expect } from "expect";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type Message,
} from "@earendil-works/pi-ai";
import { int, obj } from "@earendil-works/pi-schema";
import { PI_SESSION_SETTINGS, PiAgentSessionRunner } from "./pi_agent_session.ts";
import { loadPiCodingAgent } from "./pi_coding_agent.ts";

const pi = await loadPiCodingAgent();

describe("PiAgentSessionRunner", () => {
	it("exposes only the supplied Antbox skills to Pi", async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), "antbox-pi-skills-test-"));
		try {
			const skillDir = `${dir}/test-skill`;
			await fs.mkdir(skillDir);
			const skillFile = `${skillDir}/SKILL.md`;
			await fs.writeFile(
				skillFile,
				"---\nname: test-skill\ndescription: Test skill\n---\nInstructions",
			);
			const faux = fauxProvider({ provider: "skills-test" });
			faux.setResponses([
				(context) => {
					expect(getCurrentSystemPrompt(context.messages)).toContain("test-skill");
					return fauxAssistantMessage("skill-visible");
				},
			]);
			const runtime = await pi.ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStore: new InMemoryModelsStore(),
				refreshOnCreate: false,
			});
			runtime.registerNativeProvider(faux.provider);
			const runner = new PiAgentSessionRunner(runtime, 1_000);
			const manager = await runner.createInMemoryManager(dir);
			const output = await runner.run({
				cwd: dir,
				model: faux.getModel(),
				thinkingLevel: "off",
				systemPrompt: "Only Antbox resources are allowed.",
				tools: [pi.createReadTool(dir) as never],
				skills: [{
					frontmatter: { name: "test-skill", description: "Test skill" },
					skillDir,
					skillFile,
				}],
				sessionManager: manager,
				userText: "run",
			});
			expect(output.messages.at(-1)?.role).toBe("assistant");
		} finally {
			await fs.rm(dir, { recursive: true });
		}
	});

	it("aborts a run at its internal deadline", async () => {
		const faux = fauxProvider({ provider: "timeout-test" });
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("slow_tool", {}, { id: "slow-call" }),
				{ stopReason: "toolUse" },
			),
		]);
		const runtime = await pi.ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(faux.provider);
		const runner = new PiAgentSessionRunner(runtime, 5);
		const parameters = obj({});
		const slowTool: AgentTool<typeof parameters> = {
			name: "slow_tool",
			label: "Slow tool",
			description: "Waits long enough to trigger the deadline",
			parameters,
			execute: async () => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const manager = await runner.createInMemoryManager(process.cwd());
		const reported: Message[] = [];
		await expect(runner.run({
			cwd: process.cwd(),
			model: faux.getModel(),
			thinkingLevel: "off",
			systemPrompt: "Test timeout",
			tools: [slowTool],
			skills: [],
			sessionManager: manager,
			userText: "run",
			onFailure: (messages) => reported.push(...messages),
		})).rejects.toThrow("exceeded five minutes");
		expect(reported.some((message) => message.role === "assistant")).toBe(true);
	});

	it("reports the messages generated before a provider failure", async () => {
		const faux = fauxProvider({ provider: "failure-test" });
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("noop_tool", {}, { id: "noop-call" }),
				{ stopReason: "toolUse" },
			),
		]);
		const runtime = await pi.ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(faux.provider);
		const runner = new PiAgentSessionRunner(runtime, 1_000);
		const parameters = obj({});
		const noopTool: AgentTool<typeof parameters> = {
			name: "noop_tool",
			label: "Noop tool",
			description: "Completes immediately",
			parameters,
			execute: () => Promise.resolve({ content: [{ type: "text", text: "done" }], details: {} }),
		};
		const manager = await runner.createInMemoryManager(process.cwd());

		const reported: Message[] = [];
		await expect(runner.run({
			cwd: process.cwd(),
			model: faux.getModel(),
			thinkingLevel: "off",
			systemPrompt: "Test failure",
			tools: [noopTool],
			skills: [],
			sessionManager: manager,
			userText: "run",
			onFailure: (messages) => reported.push(...messages),
		})).rejects.toThrow("No more faux responses queued");

		const assistants = reported.filter((message) => message.role === "assistant");
		expect(faux.state.callCount).toBe(2);
		expect(assistants.length).toBe(2);
		expect(assistants[0].usage.totalTokens).toBeGreaterThan(0);
	});

	it("returns a validation error to the model on invalid tool arguments and runs a valid retry", async () => {
		const faux = fauxProvider({ provider: "validation-test" });
		const seenParams: Array<{ count: number }> = [];
		const toolResults: Array<{ isError: boolean; text: string }> = [];

		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("count_tool", { count: "not-a-number" }, { id: "bad-call" }),
				{ stopReason: "toolUse" },
			),
			(context) => {
				for (const msg of context.messages) {
					if (msg.role === "toolResult" && msg.toolCallId === "bad-call") {
						toolResults.push({
							isError: msg.isError,
							text: msg.content
								.filter((c) => c.type === "text")
								.map((c) => c.text)
								.join(""),
						});
					}
				}
				return fauxAssistantMessage(
					fauxToolCall("count_tool", { count: 7 }, { id: "good-call" }),
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("completed"),
		]);

		const runtime = await pi.ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(faux.provider);
		const runner = new PiAgentSessionRunner(runtime, 5_000);
		const parameters = obj({ count: int({ minimum: 1 }) });
		const countTool: AgentTool<typeof parameters> = {
			name: "count_tool",
			label: "Count tool",
			description: "Counts things",
			parameters,
			execute: (_id, params) => {
				seenParams.push(params);
				return Promise.resolve({
					content: [{ type: "text", text: `counted:${params.count}` }],
					details: {},
				});
			},
		};

		const manager = await runner.createInMemoryManager(process.cwd());
		const output = await runner.run({
			cwd: process.cwd(),
			model: faux.getModel(),
			thinkingLevel: "off",
			systemPrompt: "Test tool argument validation",
			tools: [countTool],
			skills: [],
			sessionManager: manager,
			userText: "run",
		});

		expect(toolResults.length).toBe(1);
		expect(toolResults[0].isError).toBe(true);
		expect(toolResults[0].text).toContain('Validation failed for tool "count_tool"');
		expect(seenParams).toEqual([{ count: 7 }]);
		expect(output.messages.at(-1)?.role).toBe("assistant");
	});

	it("returns an error result when tool call arguments have malformed JSON", async () => {
		const faux = fauxProvider({ provider: "malformed-json-test" });
		let executed = false;
		let errorText = "";
		let wasError = false;

		faux.setResponses([
			fauxAssistantMessage(
				{
					type: "toolCall",
					id: "malformed-call",
					name: "count_tool",
					arguments: {},
					argumentsError: 'Unexpected end of JSON input: {"count":',
				},
				{ stopReason: "toolUse" },
			),
			(context) => {
				const result = context.messages.find(
					(msg) => msg.role === "toolResult" && msg.toolCallId === "malformed-call",
				);
				if (result && result.role === "toolResult") {
					wasError = result.isError;
					errorText = result.content
						.filter((c) => c.type === "text")
						.map((c) => c.text)
						.join("");
				}
				return fauxAssistantMessage("recovered");
			},
		]);

		const runtime = await pi.ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(faux.provider);
		const runner = new PiAgentSessionRunner(runtime, 5_000);
		const parameters = obj({ count: int({ minimum: 1 }) });
		const countTool: AgentTool<typeof parameters> = {
			name: "count_tool",
			label: "Count tool",
			description: "Counts things",
			parameters,
			execute: () => {
				executed = true;
				return Promise.resolve({ content: [{ type: "text", text: "ok" }], details: {} });
			},
		};

		const manager = await runner.createInMemoryManager(process.cwd());
		await runner.run({
			cwd: process.cwd(),
			model: faux.getModel(),
			thinkingLevel: "off",
			systemPrompt: "Test malformed JSON arguments",
			tools: [countTool],
			skills: [],
			sessionManager: manager,
			userText: "run",
		});

		expect(executed).toBe(false);
		expect(wasError).toBe(true);
		expect(errorText).toContain('Invalid arguments for tool "count_tool"');
	});

	it('coerces stringified integer "42" to number 42 for int() parameters', async () => {
		const faux = fauxProvider({ provider: "coercion-test" });
		const seenParams: Array<{ count: number; typeofCount: string }> = [];

		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("count_tool", { count: "42" }, { id: "coerce-call" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const runtime = await pi.ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(faux.provider);
		const runner = new PiAgentSessionRunner(runtime, 5_000);
		const parameters = obj({ count: int({ minimum: 1 }) });
		const countTool: AgentTool<typeof parameters> = {
			name: "count_tool",
			label: "Count tool",
			description: "Counts things",
			parameters,
			execute: (_id, params) => {
				seenParams.push({ count: params.count, typeofCount: typeof params.count });
				return Promise.resolve({
					content: [{ type: "text", text: `counted:${params.count}` }],
					details: {},
				});
			},
		};

		const manager = await runner.createInMemoryManager(process.cwd());
		await runner.run({
			cwd: process.cwd(),
			model: faux.getModel(),
			thinkingLevel: "off",
			systemPrompt: "Test coercion",
			tools: [countTool],
			skills: [],
			sessionManager: manager,
			userText: "run",
		});

		expect(seenParams).toEqual([{ count: 42, typeofCount: "number" }]);
	});

	it("preserves initialMessages history in the model context and keeps the agent system prompt", async () => {
		const faux = fauxProvider({ provider: "history-test" });
		let seenSystemPrompt = "";
		let seenUserTexts: string[] = [];
		let seenAssistantTexts: string[] = [];

		faux.setResponses([
			(context) => {
				seenSystemPrompt = getCurrentSystemPrompt(context.messages) ?? "";
				seenUserTexts = context.messages
					.filter((m) => m.role === "user")
					.map((m) =>
						typeof m.content === "string"
							? m.content
							: m.content.filter((c) => c.type === "text").map((c) => c.text).join("")
					);
				seenAssistantTexts = context.messages
					.filter((m) => m.role === "assistant")
					.map((m) => m.content.filter((c) => c.type === "text").map((c) => c.text).join(""));
				return fauxAssistantMessage("second reply");
			},
		]);

		const runtime = await pi.ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(faux.provider);
		const runner = new PiAgentSessionRunner(runtime, 5_000);
		const manager = await runner.createInMemoryManager(process.cwd());
		const initialMessages: Message[] = [
			{ role: "user", content: "first question", timestamp: Date.now() - 2_000 },
			fauxAssistantMessage("first answer"),
		];

		const output = await runner.run({
			cwd: process.cwd(),
			model: faux.getModel(),
			thinkingLevel: "off",
			systemPrompt: "Agent custom system prompt.",
			tools: [],
			skills: [],
			sessionManager: manager,
			initialMessages,
			userText: "follow-up question",
		});

		expect(seenSystemPrompt).toContain("Agent custom system prompt.");
		expect(seenUserTexts).toEqual(["first question", "follow-up question"]);
		expect(seenAssistantTexts).toEqual(["first answer"]);
		expect(output.messages.every((m) => m.role === "assistant" || m.role === "toolResult"))
			.toBe(true);
		expect(output.messages.length).toBe(1);
	});

	it("accepts extra unexpected arguments for tools defined with open: true", async () => {
		const faux = fauxProvider({ provider: "open-schema-test" });
		const seenParams: Array<{ count: number }> = [];

		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("open_tool", { count: 5, extraField: "ignored-or-passed" }, {
					id: "open-call",
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("ok"),
		]);

		const runtime = await pi.ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(faux.provider);
		const runner = new PiAgentSessionRunner(runtime, 5_000);
		const parameters = obj({ count: int({ minimum: 1 }) }, { open: true });
		const openTool: AgentTool<typeof parameters> = {
			name: "open_tool",
			label: "Open tool",
			description: "Accepts extra properties",
			parameters,
			execute: (_id, params) => {
				seenParams.push({ count: params.count });
				return Promise.resolve({
					content: [{ type: "text", text: `counted:${params.count}` }],
					details: {},
				});
			},
		};

		const manager = await runner.createInMemoryManager(process.cwd());
		const output = await runner.run({
			cwd: process.cwd(),
			model: faux.getModel(),
			thinkingLevel: "off",
			systemPrompt: "Test open schema",
			tools: [openTool],
			skills: [],
			sessionManager: manager,
			userText: "run",
		});

		expect(seenParams).toEqual([{ count: 5 }]);
		expect(output.messages.some((m) => m.role === "toolResult" && m.isError)).toBe(false);
	});

	it("disables background cacheWarming in Pi in-memory session settings", () => {
		expect(PI_SESSION_SETTINGS.cacheWarming).toBe("off");
		const settings = pi.SettingsManager.inMemory(PI_SESSION_SETTINGS);
		expect(settings.getCacheWarmingMode()).toBe("off");
	});

	it("sees each previous message exactly once on the second turn of a persistent session (F7)", async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), "antbox-pi-persist-test-"));
		try {
			const faux = fauxProvider({ provider: "persist-turn-test" });
			let secondTurnUsers: string[] = [];
			let secondTurnAssistants: string[] = [];

			faux.setResponses([
				fauxAssistantMessage("first reply"),
				(context) => {
					secondTurnUsers = context.messages
						.filter((m) => m.role === "user")
						.map((m) =>
							typeof m.content === "string"
								? m.content
								: m.content.filter((c) => c.type === "text").map((c) => c.text)
									.join("")
						);
					secondTurnAssistants = context.messages
						.filter((m) => m.role === "assistant")
						.map((m) =>
							m.content.filter((c) => c.type === "text").map((c) => c.text).join("")
						);
					return fauxAssistantMessage("second reply");
				},
			]);

			const runtime = await pi.ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStore: new InMemoryModelsStore(),
				refreshOnCreate: false,
			});
			runtime.registerNativeProvider(faux.provider);
			const runner = new PiAgentSessionRunner(runtime, 5_000);

			// Turn 1
			const manager1 = await runner.createPersistentManager(dir, dir, "session-1", {
				tenant: "test",
			});
			await runner.run({
				cwd: dir,
				model: faux.getModel(),
				thinkingLevel: "off",
				systemPrompt: "Persistent session prompt.",
				tools: [],
				skills: [],
				sessionManager: manager1,
				userText: "turn one",
			});

			const sessionFile = manager1.getSessionFile();
			expect(sessionFile).toBeDefined();

			// Turn 2: reopen persistent session and send next message
			const manager2 = await runner.openPersistentManager(sessionFile!);
			await runner.run({
				cwd: dir,
				model: faux.getModel(),
				thinkingLevel: "off",
				systemPrompt: "Persistent session prompt.",
				tools: [],
				skills: [],
				sessionManager: manager2,
				userText: "turn two",
			});

			expect(secondTurnUsers).toEqual(["turn one", "turn two"]);
			expect(secondTurnAssistants).toEqual(["first reply"]);
		} finally {
			await fs.rm(dir, { recursive: true });
		}
	});
});
