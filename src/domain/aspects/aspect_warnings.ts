import type { AspectData } from "domain/configuration/aspect_data.ts";

/**
 * Computes non-blocking warnings for an uploaded aspect.
 * Warnings are surfaced to the caller and logged, never persisted on the aspect record.
 */
export function aspectWarnings(aspect: AspectData, _all: readonly AspectData[]): string[] {
	const warnings: string[] = [];

	if (!aspect.description || aspect.description.trim().length === 0) {
		warnings.push(
			`Aspect '${aspect.uuid}' has no description; the RAG agent works better with one`,
		);
	}

	return warnings;
}
