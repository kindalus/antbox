import type { AspectData } from "domain/configuration/aspect_data.ts";

/**
 * Computes non-blocking warnings for an uploaded aspect.
 * Warnings are surfaced to the caller and logged, never persisted on the aspect record.
 */
export function aspectWarnings(aspect: AspectData, all: readonly AspectData[]): string[] {
	const warnings: string[] = [];

	if (!aspect.description || aspect.description.trim().length === 0) {
		warnings.push(
			`Aspect '${aspect.uuid}' has no description; the RAG agent works better with one`,
		);
	}

	const knownAspectUuids = new Set(all.map((item) => item.uuid));
	knownAspectUuids.add(aspect.uuid);

	for (const property of aspect.properties) {
		if (property.target === undefined) continue;
		const targets = Array.isArray(property.target) ? property.target : [property.target];
		for (const targetUuid of targets) {
			if (!knownAspectUuids.has(targetUuid)) {
				warnings.push(
					`Property '${aspect.uuid}:${property.name}' targets unknown aspect '${targetUuid}'`,
				);
			}
		}
	}

	return warnings;
}
