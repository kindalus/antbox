import type { NodeFilters } from "domain/nodes/node_filter.ts";

/**
 * AspectProperty - Property definition for an aspect
 */
export type AspectValidationListValue = string | number;
export type AspectOnDeletePolicy = "restrict" | "unset";
export type AspectLocationPolicy = "existing" | "create-if-missing";

export interface AspectProperty {
	/**
	 * Property name - kebab-case, regex /^[a-z][a-z0-9-]{2,}$/
	 */
	name: string;
	title: string;
	description?: string;
	labels?: Record<string, string>;
	aliases?: string[];
	type: "uuid" | "string" | "number" | "boolean" | "object" | "array" | "date";
	arrayType?: "string" | "number" | "uuid";
	contentType?: string;
	readonly?: boolean;
	searchable?: boolean;
	validationRegex?: string;
	validationList?: AspectValidationListValue[];
	validationFilters?: NodeFilters;
	required?: boolean;
	defaultValue?: string | number | boolean;
	target?: string | string[];
	minItems?: number;
	maxItems?: number;
	onDelete?: AspectOnDeletePolicy;
}

export interface AspectPropertyRefinement {
	required?: true;
	readonly?: true;
	validationList?: AspectValidationListValue[];
	validationRegex?: string;
	validationFilters?: NodeFilters;
	minItems?: number;
	maxItems?: number;
}

/**
 * AspectData - Immutable configuration data for aspects
 * Aspects define metadata schemas for nodes
 *
 * Note: Aspects can be updated (filters and properties can change)
 */
export interface AspectData {
	readonly uuid: string;
	readonly title: string;
	readonly description?: string;
	readonly labels?: Record<string, string>;
	readonly aliases?: string[];
	readonly scopeNote?: string;
	readonly extends?: string[];
	readonly refinements?: Record<string, AspectPropertyRefinement>;
	readonly locations?: string[];
	readonly locationPolicy?: AspectLocationPolicy;
	readonly filters: NodeFilters;
	readonly properties: AspectProperty[];
	readonly createdTime: string;
	readonly modifiedTime: string;
}
