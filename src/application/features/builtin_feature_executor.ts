import type { AspectsService } from "application/aspects/aspects_service.ts";
import type {
	ExtractionReport,
	PropertyExtractionService,
} from "application/aspects/property_extraction_service.ts";
import type { ChatMessage } from "domain/ai/chat_message.ts";
import {
	CALL_AGENT_FEATURE_UUID,
	EXTRACT_PROPERTIES_FEATURE_UUID,
} from "domain/configuration/builtin_features.ts";
import { type AntboxError, BadRequestError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { Logger } from "shared/logger.ts";
import { toYamlMetadata } from "../nodes/node_markdown.ts";
import type { NodeService } from "../nodes/node_service.ts";
import type { AuthenticationContext } from "../security/authentication_context.ts";

export interface AgentAnswerExecutor {
	runInternalAnswer(
		authContext: AuthenticationContext,
		agentUuid: string,
		text: string,
	): Promise<Either<AntboxError, ChatMessage>>;
}

interface BuiltinFeatureContext {
	nodeService: NodeService;
	agentsEngine?: AgentAnswerExecutor;
	aspectsService?: AspectsService;
	propertyExtractionService?: PropertyExtractionService;
}

export async function runBuiltinFeature<T>(
	dependencies: BuiltinFeatureContext,
	ctx: AuthenticationContext,
	featureUuid: string,
	params: Record<string, unknown>,
): Promise<Either<AntboxError, T> | undefined> {
	if (featureUuid === CALL_AGENT_FEATURE_UUID) {
		return await runCallAgentFeature(dependencies, ctx, params) as Either<AntboxError, T>;
	}

	if (featureUuid === EXTRACT_PROPERTIES_FEATURE_UUID) {
		return await runExtractPropertiesFeature(dependencies, ctx, params) as Either<AntboxError, T>;
	}

	return undefined;
}

async function runCallAgentFeature(
	dependencies: BuiltinFeatureContext,
	ctx: AuthenticationContext,
	params: Record<string, unknown>,
): Promise<Either<AntboxError, { status: "started" | "completed"; message?: ChatMessage }>> {
	if (!dependencies.agentsEngine) {
		return left(new BadRequestError("Agents engine not available"));
	}

	const agentUuid = params.agentUuid;
	if (typeof agentUuid !== "string" || agentUuid.trim().length === 0) {
		return left(new BadRequestError("Parameter 'agentUuid' must be a non-empty string"));
	}

	const prompt = params.prompt;
	if (typeof prompt !== "string" || prompt.trim().length === 0) {
		return left(new BadRequestError("Parameter 'prompt' must be a non-empty string"));
	}

	const uuids = Array.isArray(params.uuids)
		? params.uuids.filter((uuid): uuid is string => typeof uuid === "string")
		: [];
	const runSync = toBoolean(params.runSync, false);
	const finalPrompt = await buildCallAgentPrompt(dependencies.nodeService, ctx, uuids, prompt);

	if (finalPrompt.isLeft()) {
		return left(finalPrompt.value);
	}

	if (!runSync) {
		void dependencies.agentsEngine.runInternalAnswer(ctx, agentUuid.trim(), finalPrompt.value)
			.then((result) => {
				if (result.isLeft()) {
					Logger.error(
						`Background agent action ${CALL_AGENT_FEATURE_UUID} failed for agent ${agentUuid}: ${result.value.message}`,
					);
				}
			})
			.catch((error) => {
				Logger.error(
					`Background agent action ${CALL_AGENT_FEATURE_UUID} failed for agent ${agentUuid}:`,
					error,
				);
			});

		return right({ status: "started" });
	}

	const answerOrErr = await dependencies.agentsEngine.runInternalAnswer(
		ctx,
		agentUuid.trim(),
		finalPrompt.value,
	);
	if (answerOrErr.isLeft()) {
		return left(answerOrErr.value);
	}

	return right({
		status: "completed",
		message: answerOrErr.value,
	});
}

async function runExtractPropertiesFeature(
	dependencies: BuiltinFeatureContext,
	ctx: AuthenticationContext,
	params: Record<string, unknown>,
): Promise<Either<AntboxError, ExtractionReport>> {
	if (!dependencies.propertyExtractionService) {
		return left(new BadRequestError("Property extraction service not available"));
	}

	const uuids = Array.isArray(params.uuids)
		? params.uuids.filter((uuid): uuid is string => typeof uuid === "string")
		: [];
	const targets = Array.isArray(params.targets)
		? params.targets.filter((target): target is string => typeof target === "string")
		: [];

	return dependencies.propertyExtractionService.extractBatch(ctx, uuids, targets);
}

async function buildCallAgentPrompt(
	nodeService: NodeService,
	ctx: AuthenticationContext,
	uuids: string[],
	prompt: string,
): Promise<Either<AntboxError, string>> {
	const nodesOrErr = await Promise.all(uuids.map((uuid) => nodeService.get(ctx, uuid)));
	const nodes = nodesOrErr
		.filter((nodeOrErr) => nodeOrErr.isRight())
		.map((nodeOrErr) => nodeOrErr.value);

	const contentsOrErr = await nodeService.getContents(
		ctx,
		nodes.map((node) => node.uuid),
	);
	if (contentsOrErr.isLeft()) {
		return left(contentsOrErr.value);
	}

	const relevantNodes = nodes.map((node, index) => {
		const contentMd = contentsOrErr.value[node.uuid];
		return contentMd ? contentMd : `[ metadata for node ${index} ]\n${toYamlMetadata(node)}`;
	});

	return right(
		`${prompt.trimEnd()}\n\nRelevant nodes metadata:\n\n${relevantNodes.join("\n\n")}`,
	);
}

function toBoolean(value: unknown, defaultValue: boolean): boolean {
	if (typeof value === "boolean") {
		return value;
	}

	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (["true", "1", "yes", "y"].includes(normalized)) {
			return true;
		}

		if (["false", "0", "no", "n", ""].includes(normalized)) {
			return false;
		}
	}

	return defaultValue;
}
