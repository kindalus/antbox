import {
	isNodeFilters2D,
	type NodeFilter,
	type NodeFilters,
	type NodeFilters1D,
	selfReferenceField,
} from "./node_filter.ts";

export interface ContradictoryGroup {
	readonly groupIndex: number;
	readonly reason: string;
}

interface OrderedBound<T extends number | string> {
	value: T;
	inclusive: boolean;
}

function normalizeField(field: string): string {
	return field.startsWith("properties.") ? field.slice("properties.".length) : field;
}

function listContains(list: readonly unknown[], value: unknown): boolean {
	return list.some((item) => Object.is(item, value));
}

function checkFieldContradiction(
	field: string,
	filters: readonly NodeFilter[],
): string | undefined {
	// Track equality/membership sets per JS literal type so mixed-type literals
	// (e.g. [x == 1, x in ["1"]] or [x == 5, x > "3"]) are treated as compatible.
	const allowedByType = new Map<string, unknown[]>();
	let hasEmptyIn = false;
	const excluded: unknown[] = [];

	const requiredContains: unknown[] = [];
	const forbiddenContains: unknown[] = [];
	const containsAnyLists: unknown[][] = [];

	let minNum: OrderedBound<number> | undefined;
	let maxNum: OrderedBound<number> | undefined;
	let minStr: OrderedBound<string> | undefined;
	let maxStr: OrderedBound<string> | undefined;

	for (const [, operator, value] of filters) {
		// ${field} values are resolved dynamically at write time, not literals.
		if (selfReferenceField(value) !== undefined) continue;

		switch (operator) {
			case "==": {
				const t = typeof value;
				const current = allowedByType.get(t);
				allowedByType.set(
					t,
					current === undefined ? [value] : current.filter((item) => Object.is(item, value)),
				);
				break;
			}
			case "!=": {
				excluded.push(value);
				break;
			}
			case "in": {
				if (!Array.isArray(value)) break;
				if (value.length === 0) {
					hasEmptyIn = true;
					break;
				}
				const grouped = new Map<string, unknown[]>();
				for (const item of value) {
					const t = typeof item;
					const list = grouped.get(t) ?? [];
					list.push(item);
					grouped.set(t, list);
				}
				for (const [t, items] of grouped.entries()) {
					const current = allowedByType.get(t);
					allowedByType.set(
						t,
						current === undefined
							? [...items]
							: current.filter((item) => listContains(items, item)),
					);
				}
				break;
			}
			case "not-in": {
				if (Array.isArray(value)) excluded.push(...value);
				break;
			}
			case "contains": {
				requiredContains.push(value);
				break;
			}
			case "contains-all": {
				if (Array.isArray(value)) requiredContains.push(...value);
				break;
			}
			case "not-contains": {
				forbiddenContains.push(value);
				break;
			}
			case "contains-none": {
				if (Array.isArray(value)) forbiddenContains.push(...value);
				break;
			}
			case "contains-any": {
				if (Array.isArray(value)) containsAnyLists.push(value);
				break;
			}
			case ">":
			case ">=": {
				const inclusive = operator === ">=";
				if (typeof value === "number") {
					if (
						!minNum || value > minNum.value ||
						(value === minNum.value && !inclusive)
					) {
						minNum = { value, inclusive };
					}
				} else if (typeof value === "string") {
					if (
						!minStr || value > minStr.value ||
						(value === minStr.value && !inclusive)
					) {
						minStr = { value, inclusive };
					}
				}
				break;
			}
			case "<":
			case "<=": {
				const inclusive = operator === "<=";
				if (typeof value === "number") {
					if (
						!maxNum || value < maxNum.value ||
						(value === maxNum.value && !inclusive)
					) {
						maxNum = { value, inclusive };
					}
				} else if (typeof value === "string") {
					if (
						!maxStr || value < maxStr.value ||
						(value === maxStr.value && !inclusive)
					) {
						maxStr = { value, inclusive };
					}
				}
				break;
			}
			case "match":
				break;
		}
	}

	if (hasEmptyIn) {
		return `contradictory equality/set conditions on '${field}'`;
	}

	if (minNum && maxNum && isEmptyRange(minNum, maxNum)) {
		return `contradictory numeric range on '${field}'`;
	}

	if (minStr && maxStr && isEmptyRange(minStr, maxStr)) {
		return `contradictory range on '${field}'`;
	}

	if (allowedByType.size > 0) {
		let totalSurviving = 0;
		for (const [, allowed] of allowedByType.entries()) {
			const surviving = allowed.filter((item) => {
				if (listContains(excluded, item)) return false;
				if (!satisfiesNumericBounds(item, minNum, maxNum)) return false;
				if (!satisfiesStringBounds(item, minStr, maxStr)) return false;
				return true;
			});
			totalSurviving += surviving.length;
		}
		if (totalSurviving === 0) {
			return `contradictory equality/set conditions on '${field}'`;
		}
	}

	for (const required of requiredContains) {
		if (listContains(forbiddenContains, required)) {
			return `contradictory contains/not-contains on '${field}' for ${JSON.stringify(required)}`;
		}
	}

	for (const list of containsAnyLists) {
		if (list.length === 0 || list.every((item) => listContains(forbiddenContains, item))) {
			return `contradictory contains-any on '${field}'`;
		}
	}

	return undefined;
}

function isEmptyRange<T extends number | string>(
	min: OrderedBound<T>,
	max: OrderedBound<T>,
): boolean {
	if (min.value > max.value) return true;
	if (min.value === max.value && (!min.inclusive || !max.inclusive)) return true;
	return false;
}

function satisfiesNumericBounds(
	item: unknown,
	min: OrderedBound<number> | undefined,
	max: OrderedBound<number> | undefined,
): boolean {
	if (!min && !max) return true;
	if (typeof item !== "number") return true;
	if (min && (min.inclusive ? item < min.value : item <= min.value)) return false;
	if (max && (max.inclusive ? item > max.value : item >= max.value)) return false;
	return true;
}

function satisfiesStringBounds(
	item: unknown,
	min: OrderedBound<string> | undefined,
	max: OrderedBound<string> | undefined,
): boolean {
	if (!min && !max) return true;
	if (typeof item !== "string") return true;
	if (min && (min.inclusive ? item < min.value : item <= min.value)) return false;
	if (max && (max.inclusive ? item > max.value : item >= max.value)) return false;
	return true;
}

function checkGroupContradiction(group: NodeFilters1D): string | undefined {
	if (group.length === 0) return undefined;

	const byField = new Map<string, NodeFilter[]>();
	for (const filter of group) {
		const field = normalizeField(filter[0]);
		const list = byField.get(field) ?? [];
		list.push(filter);
		byField.set(field, list);
	}

	for (const [field, fieldFilters] of byField.entries()) {
		const reason = checkFieldContradiction(field, fieldFilters);
		if (reason) return reason;
	}

	return undefined;
}

/**
 * Returns every AND group in `filters` that has simple literal contradictions on the same field.
 * An empty filter list or an empty group matches all nodes and is never contradictory.
 */
export function contradictoryGroups(filters: NodeFilters): ContradictoryGroup[] {
	if (filters.length === 0) return [];
	const groups: NodeFilters1D[] = isNodeFilters2D(filters) ? filters : [filters];

	const result: ContradictoryGroup[] = [];
	for (const [groupIndex, group] of groups.entries()) {
		const reason = checkGroupContradiction(group);
		if (reason) {
			result.push({ groupIndex, reason });
		}
	}
	return result;
}

/**
 * True only when every OR group in `filters` is contradictory, so no node can ever match.
 */
export function areAllFilterGroupsContradictory(
	filters: NodeFilters,
): { contradictory: boolean; reasons: string[] } {
	if (filters.length === 0) return { contradictory: false, reasons: [] };
	const groupCount = isNodeFilters2D(filters) ? filters.length : 1;
	const found = contradictoryGroups(filters);
	if (found.length === groupCount) {
		return { contradictory: true, reasons: found.map((g) => g.reason) };
	}
	return { contradictory: false, reasons: [] };
}
