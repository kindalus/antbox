import type {
	AspectHierarchySnapshot,
	EffectiveAspectLocations,
} from "domain/aspects/aspect_hierarchy.ts";
import {
	formatLocationValue,
	type LocationFieldRef,
	type LocationPart,
	parseLocationTemplate,
	sanitizeSegment,
} from "domain/aspects/location_template.ts";
import type { NodeLike } from "domain/node_like.ts";
import { FolderNode } from "domain/nodes/folder_node.ts";
import { NodeCreatedEvent } from "domain/nodes/node_created_event.ts";
import type { NodeMetadata } from "domain/nodes/node_metadata.ts";
import type { NodeRepository } from "domain/nodes/node_repository.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { type NodeUpdateChanges, NodeUpdatedEvent } from "domain/nodes/node_updated_event.ts";
import { Users } from "domain/users_groups/users.ts";
import { type AntboxError, BadRequestError } from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import type { EventBus } from "shared/event_bus.ts";
import { FidGenerator } from "shared/fid_generator.ts";
import type { KeyedMutex } from "shared/keyed_mutex.ts";
import type { ValidationResult } from "shared/specification.ts";
import { createRootFolder } from "./root_folder.ts";
import type { StorageProvider } from "./storage_provider.ts";

export interface FilingDependencies {
	readonly repository: NodeRepository;
	readonly storage: StorageProvider;
	readonly bus: EventBus;
	readonly mutex: KeyedMutex;
	readonly tenant: string;
	readonly getNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>;
	readonly checkChildFilters: (folder: FolderNode, node: NodeLike) => Promise<ValidationResult>;
	readonly saveSearchContent: (node: NodeLike, body: string) => Promise<void>;
}

export interface FilingResolution {
	/** Resolved destination folder (undefined only in dryRun when create-if-missing simulated missing folders). */
	readonly folder?: FolderNode;
	/** Display path of the destination folder, e.g. "/Facturas/2026/2026-08" or "/". */
	readonly folderPath: string;
	/** Computed title before collision suffixing, when the template defines a title segment. */
	readonly desiredTitle?: string;
	readonly hasComputedTitle: boolean;
	readonly simulatedMissing: boolean;
}

export interface RefileItem {
	readonly uuid: string;
	readonly title: string;
	readonly from: string;
	readonly to?: string;
	readonly status: "move" | "unchanged" | "error";
	readonly reason?: string;
}

export interface RefileResult {
	readonly dryRun: boolean;
	readonly total: number;
	readonly moved: number;
	readonly unchanged: number;
	readonly failed: number;
	readonly items: RefileItem[];
}

const FOLDER_PAGE_SIZE = 200;

/**
 * Evaluates an aspect's `locations` list in strict order and returns the first destination that
 * applies. In `dryRun: false` with `create-if-missing`, creates missing intermediate folders as
 * system under `deps.mutex`. Never mutates `node`.
 */
export async function resolveFilingTarget(
	node: NodeLike,
	originalTitle: string,
	locations: EffectiveAspectLocations,
	hierarchy: AspectHierarchySnapshot,
	dryRun: boolean,
	deps: FilingDependencies,
): Promise<Either<AntboxError, FilingResolution>> {
	const reasons: string[] = [];

	for (const rawTemplate of locations.locations) {
		const parsedOrErr = parseLocationTemplate(rawTemplate);
		if (parsedOrErr.isLeft()) {
			reasons.push(`${rawTemplate}: ${parsedOrErr.value}`);
			continue;
		}
		const template = parsedOrErr.value;

		// 1. Evaluate all folder segments
		const folderTitles: string[] = [];
		let segmentError: string | undefined;
		for (const segment of template.folderSegments) {
			const evaluated = await evaluateSegment(segment, node, undefined, hierarchy, deps.getNode);
			if (!evaluated.ok) {
				segmentError = evaluated.error;
				break;
			}
			folderTitles.push(evaluated.value);
		}
		if (segmentError) {
			reasons.push(`${rawTemplate}: ${segmentError}`);
			continue;
		}

		// 2. Resolve (or create, when create-if-missing and !dryRun) the folder chain from root
		let currentFolder: FolderNode = createRootFolder();
		const resolvedTitles: string[] = [];
		let simulatedMissing = false;
		let pathError: string | undefined;

		for (const segTitle of folderTitles) {
			if (simulatedMissing) {
				resolvedTitles.push(segTitle);
				continue;
			}

			const existing = await findFolderByExactTitle(
				deps.repository,
				currentFolder.uuid,
				segTitle,
			);
			if (existing) {
				currentFolder = existing;
				resolvedTitles.push(existing.title);
				continue;
			}

			if (locations.locationPolicy === "existing") {
				pathError = "path does not exist";
				break;
			}

			if (currentFolder.locked) {
				pathError = "destination folder is locked";
				break;
			}

			if (dryRun) {
				simulatedMissing = true;
				resolvedTitles.push(segTitle);
				continue;
			}

			const createdOrErr = await ensureChildFolder(currentFolder, segTitle, deps);
			if (createdOrErr.isLeft()) {
				pathError = createdOrErr.value.message;
				break;
			}
			currentFolder = createdOrErr.value;
			resolvedTitles.push(currentFolder.title);
		}

		if (pathError) {
			reasons.push(`${rawTemplate}: ${pathError}`);
			continue;
		}

		// 3. Check destination folder lock and child filters (when folder exists)
		if (!simulatedMissing) {
			if (currentFolder.locked) {
				reasons.push(`${rawTemplate}: destination folder is locked`);
				continue;
			}

			const filterResult = await deps.checkChildFilters(currentFolder, node);
			if (filterResult.isLeft()) {
				reasons.push(`${rawTemplate}: destination folder filters reject node`);
				continue;
			}
		}

		// 4. Compute title segment (if the template defines one; @ reads destination folder)
		let desiredTitle: string | undefined;
		if (template.titleSegment) {
			const parentForAt: NodeLike | undefined = simulatedMissing
				? ({
					title: resolvedTitles[resolvedTitles.length - 1] ?? "Root",
					mimetype: Nodes.FOLDER_MIMETYPE,
				} as unknown as NodeLike)
				: currentFolder;

			const evaluatedTitle = await evaluateSegment(
				template.titleSegment,
				node,
				parentForAt,
				hierarchy,
				deps.getNode,
			);
			if (!evaluatedTitle.ok) {
				reasons.push(`${rawTemplate}: ${evaluatedTitle.error}`);
				continue;
			}

			desiredTitle = applyFileExtension(evaluatedTitle.value, originalTitle, Nodes.isFile(node));
		}

		const folderPath = resolvedTitles.length > 0 ? `/${resolvedTitles.join("/")}` : "/";
		return right({
			folder: simulatedMissing ? undefined : currentFolder,
			folderPath,
			desiredTitle,
			hasComputedTitle: template.titleSegment !== undefined,
			simulatedMissing,
		});
	}

	return left(new BadRequestError(`No location applies: ${reasons.join("; ")}`));
}

/**
 * Resolves title collisions within `folderUuid` (exact NFC match, excluding `excludeNodeUuid`),
 * appending ` (2)`, ` (3)`, ... before the file extension for file nodes.
 */
export async function resolveUniqueTitleInFolder(
	repository: NodeRepository,
	folderUuid: string,
	desiredTitle: string,
	isFile: boolean,
	excludeNodeUuid?: string,
): Promise<string> {
	const existingTitles = new Set<string>();

	for (let pageToken = 1;; pageToken++) {
		const page = await repository.filter(
			[["parent", "==", folderUuid]],
			FOLDER_PAGE_SIZE,
			pageToken,
		);
		if (page.nodes.length === 0) break;
		for (const child of page.nodes) {
			if (child.uuid !== excludeNodeUuid) {
				existingTitles.add(child.title.normalize("NFC"));
			}
		}
	}

	const normalizedDesired = desiredTitle.normalize("NFC");
	if (!existingTitles.has(normalizedDesired)) {
		return normalizedDesired;
	}

	const ext = isFile ? extractFileExtension(normalizedDesired) : "";
	const stem = ext.length > 0
		? normalizedDesired.slice(0, normalizedDesired.length - ext.length)
		: normalizedDesired;

	for (let n = 2;; n++) {
		const candidate = `${stem} (${n})${ext}`.normalize("NFC");
		if (!existingTitles.has(candidate)) {
			return candidate;
		}
	}
}

/**
 * Computes the human-readable folder path for a node's `parent` UUID (e.g. "/Contabilidade" or "/").
 */
export async function buildFolderPath(
	parentUuid: string,
	getNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>,
): Promise<string> {
	if (!parentUuid || parentUuid === Nodes.ROOT_FOLDER_UUID) {
		return "/";
	}

	const titles: string[] = [];
	const visited = new Set<string>();
	let current = parentUuid;

	while (current && current !== Nodes.ROOT_FOLDER_UUID && !visited.has(current)) {
		visited.add(current);
		const nodeOrErr = await getNode(current);
		if (nodeOrErr.isLeft()) break;
		titles.unshift(nodeOrErr.value.title);
		current = nodeOrErr.value.parent;
	}

	return titles.length > 0 ? `/${titles.join("/")}` : "/";
}

/**
 * Executes a re-filing pass for all nodes carrying `aspectUuid` or any of its descendants.
 */
export async function refileNodesForAspect(
	aspectUuid: string,
	dryRun: boolean,
	hierarchy: AspectHierarchySnapshot,
	deps: FilingDependencies,
): Promise<Either<AntboxError, RefileResult>> {
	if (!hierarchy.has(aspectUuid)) {
		return left(new BadRequestError(`Aspect '${aspectUuid}' not found`));
	}

	const aspectLocations = hierarchy.effectiveLocationsOf(aspectUuid);
	if (!aspectLocations) {
		return left(new BadRequestError(`Aspect '${aspectUuid}' does not define locations`));
	}

	const affectedAspects = hierarchy.selfAndDescendantsOf(aspectUuid);
	const nodes: NodeLike[] = [];
	const seen = new Set<string>();

	for (let pageToken = 1;; pageToken++) {
		const page = await deps.repository.filter(
			[["aspects", "contains-any", affectedAspects]],
			FOLDER_PAGE_SIZE,
			pageToken,
		);
		if (page.nodes.length === 0) break;
		for (const node of page.nodes) {
			if (!seen.has(node.uuid)) {
				seen.add(node.uuid);
				nodes.push(node);
			}
		}
	}

	const items: RefileItem[] = [];
	let moved = 0;
	let unchanged = 0;
	let failed = 0;

	for (const node of nodes) {
		const from = await buildFolderPath(node.parent, deps.getNode);
		const declaredAspects = Nodes.hasAspects(node) ? (node.aspects ?? []) : [];

		const locOrErr = hierarchy.effectiveLocationsForAspects(declaredAspects);
		if (locOrErr.isLeft()) {
			failed++;
			items.push({
				uuid: node.uuid,
				title: node.title,
				from,
				status: "error",
				reason: locOrErr.value,
			});
			continue;
		}
		if (!locOrErr.value) {
			unchanged++;
			items.push({ uuid: node.uuid, title: node.title, from, status: "unchanged" });
			continue;
		}

		const resolvedOrErr = await resolveFilingTarget(
			node,
			node.title,
			locOrErr.value,
			hierarchy,
			dryRun,
			deps,
		);
		if (resolvedOrErr.isLeft()) {
			failed++;
			items.push({
				uuid: node.uuid,
				title: node.title,
				from,
				status: "error",
				reason: resolvedOrErr.value.message,
			});
			continue;
		}

		const resolved = resolvedOrErr.value;
		if (dryRun) {
			const finalTitle = resolved.hasComputedTitle
				? (resolved.simulatedMissing || !resolved.folder
					? resolved.desiredTitle!
					: await resolveUniqueTitleInFolder(
						deps.repository,
						resolved.folder.uuid,
						resolved.desiredTitle!,
						Nodes.isFile(node),
						node.uuid,
					))
				: node.title;

			const sameParent = !resolved.simulatedMissing && resolved.folder?.uuid === node.parent;
			const sameTitle = finalTitle.normalize("NFC") === node.title.normalize("NFC");
			if (sameParent && sameTitle) {
				unchanged++;
				items.push({ uuid: node.uuid, title: node.title, from, status: "unchanged" });
			} else {
				moved++;
				items.push({
					uuid: node.uuid,
					title: node.title,
					from,
					to: joinDisplayPath(resolved.folderPath, finalTitle),
					status: "move",
				});
			}
			continue;
		}

		// Actual move (dryRun === false) as system
		const destFolder = resolved.folder!;
		const applyMove = async (): Promise<Either<AntboxError, RefileItem>> => {
			const freshOrErr = await deps.repository.getById(node.uuid);
			if (freshOrErr.isLeft()) return left(freshOrErr.value);
			const fresh = freshOrErr.value;

			const finalTitle = resolved.hasComputedTitle
				? await resolveUniqueTitleInFolder(
					deps.repository,
					destFolder.uuid,
					resolved.desiredTitle!,
					Nodes.isFile(fresh),
					fresh.uuid,
				)
				: fresh.title;

			const sameParent = destFolder.uuid === fresh.parent;
			const sameTitle = finalTitle.normalize("NFC") === fresh.title.normalize("NFC");
			if (sameParent && sameTitle) {
				return right({ uuid: fresh.uuid, title: fresh.title, from, status: "unchanged" });
			}

			const oldValues: Partial<NodeMetadata> = {};
			const newValues: Partial<NodeMetadata> = {};
			const updates: Partial<NodeMetadata> = {};

			if (!sameParent) {
				oldValues.parent = fresh.parent;
				newValues.parent = destFolder.uuid;
				updates.parent = destFolder.uuid;
			}
			if (!sameTitle) {
				oldValues.title = fresh.title;
				newValues.title = finalTitle;
				updates.title = finalTitle;
				const nextFid = FidGenerator.generate(finalTitle);
				if (nextFid !== fresh.fid) {
					oldValues.fid = fresh.fid;
					newValues.fid = nextFid;
					updates.fid = nextFid;
				}
			}

			const updOrErr = fresh.update(updates);
			if (updOrErr.isLeft()) return left(updOrErr.value);

			const saveOrErr = await deps.repository.update(fresh);
			if (saveOrErr.isLeft()) return left(saveOrErr.value);

			const contentsOrErr = await deps.repository.getContents([fresh.uuid]);
			const existingMarkdown = contentsOrErr.isRight()
				? contentsOrErr.value[fresh.uuid]
				: undefined;
			await deps.saveSearchContent(fresh, existingMarkdown ?? "");

			const changes: NodeUpdateChanges = {
				uuid: fresh.uuid,
				mimetype: fresh.mimetype,
				oldValues,
				newValues,
			};
			deps.bus.publish(new NodeUpdatedEvent(Users.ROOT_USER_EMAIL, deps.tenant, changes));

			return right({
				uuid: fresh.uuid,
				title: node.title,
				from,
				to: joinDisplayPath(resolved.folderPath, finalTitle),
				status: "move",
			});
		};

		const moveOrErr = resolved.hasComputedTitle
			? await deps.mutex.run(`${deps.tenant}:title:${destFolder.uuid}`, applyMove)
			: await applyMove();

		if (moveOrErr.isLeft()) {
			failed++;
			items.push({
				uuid: node.uuid,
				title: node.title,
				from,
				status: "error",
				reason: moveOrErr.value.message,
			});
		} else if (moveOrErr.value.status === "unchanged") {
			unchanged++;
			items.push(moveOrErr.value);
		} else {
			moved++;
			items.push(moveOrErr.value);
		}
	}

	return right({
		dryRun,
		total: items.length,
		moved,
		unchanged,
		failed,
		items,
	});
}

async function evaluateSegment(
	parts: readonly LocationPart[],
	node: NodeLike,
	parentFolder: NodeLike | undefined,
	hierarchy: AspectHierarchySnapshot,
	getNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>,
): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
	let output = "";

	for (const part of parts) {
		if (part.kind === "literal") {
			output += part.text;
			continue;
		}

		const rawValue = await readLocationFieldValue(
			part.ref,
			node,
			parentFolder,
			hierarchy,
			getNode,
		);
		const formatted = formatLocationValue(rawValue, part.format);
		if (formatted === undefined) {
			return { ok: false, error: `missing value for '${part.rawRef}'` };
		}
		output += formatted;
	}

	const sanitized = sanitizeSegment(output);
	if (!sanitized) {
		return { ok: false, error: "segment evaluated to empty value" };
	}
	return { ok: true, value: sanitized };
}

async function readLocationFieldValue(
	ref: LocationFieldRef,
	node: NodeLike,
	parentFolder: NodeLike | undefined,
	hierarchy: AspectHierarchySnapshot,
	getNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>,
): Promise<unknown> {
	if (ref.kind === "node") {
		const target = ref.isParent ? parentFolder : node;
		if (!target) return undefined;
		return (target as unknown as Record<string, unknown>)[ref.field];
	}

	if (ref.kind === "aspect") {
		const target = ref.isParent ? parentFolder : node;
		if (!target || !Nodes.hasAspects(target)) return undefined;
		return readAspectPropertyValue(target, ref.aspectUuid, ref.propName, hierarchy);
	}

	// ref.kind === "related": single uuid property on `node` -> read field on referenced node
	if (!Nodes.hasAspects(node)) return undefined;
	const refUuid = readAspectPropertyValue(node, ref.aspectUuid, ref.propName, hierarchy);
	if (typeof refUuid !== "string" || refUuid.length === 0) return undefined;

	const relatedOrErr = await getNode(refUuid);
	if (relatedOrErr.isLeft()) return undefined;
	const related = relatedOrErr.value;

	if (ref.targetField.kind === "node") {
		return (related as unknown as Record<string, unknown>)[ref.targetField.field];
	}

	if (!Nodes.hasAspects(related)) return undefined;
	return readAspectPropertyValue(
		related,
		ref.targetField.aspectUuid,
		ref.targetField.propName,
		hierarchy,
	);
}

function readAspectPropertyValue(
	node: NodeLike,
	aspectUuid: string,
	propName: string,
	hierarchy: AspectHierarchySnapshot,
): unknown {
	if (!Nodes.hasAspects(node)) return undefined;
	const resolution = hierarchy.resolvePropertyKey(aspectUuid, propName);
	if (resolution.status === "ambiguous") return undefined;
	const key = resolution.status === "inherited" ? resolution.key : `${aspectUuid}:${propName}`;
	return node.properties[key];
}

async function findFolderByExactTitle(
	repository: NodeRepository,
	parentUuid: string,
	segmentTitle: string,
): Promise<FolderNode | undefined> {
	const targetNfc = segmentTitle.normalize("NFC");
	const matches: FolderNode[] = [];

	for (let pageToken = 1;; pageToken++) {
		const page = await repository.filter(
			[
				["parent", "==", parentUuid],
				["mimetype", "==", Nodes.FOLDER_MIMETYPE],
			],
			FOLDER_PAGE_SIZE,
			pageToken,
		);
		if (page.nodes.length === 0) break;
		for (const node of page.nodes) {
			if (Nodes.isFolder(node) && node.title.normalize("NFC") === targetNfc) {
				matches.push(node);
			}
		}
	}

	if (matches.length === 0) return undefined;
	matches.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
	return matches[0];
}

async function ensureChildFolder(
	parentFolder: FolderNode,
	segmentTitle: string,
	deps: FilingDependencies,
): Promise<Either<AntboxError, FolderNode>> {
	const key = `${deps.tenant}:folder:${parentFolder.uuid}/${segmentTitle.normalize("NFC")}`;
	return deps.mutex.run(key, async () => {
		const existing = await findFolderByExactTitle(
			deps.repository,
			parentFolder.uuid,
			segmentTitle,
		);
		if (existing) {
			return right(existing);
		}

		const folderOrErr = FolderNode.create({
			title: segmentTitle,
			fid: FidGenerator.generate(segmentTitle),
			parent: parentFolder.uuid,
			owner: Users.ROOT_USER_EMAIL,
			group: parentFolder.group,
			permissions: structuredClone(parentFolder.permissions),
		});
		if (folderOrErr.isLeft()) {
			return left(folderOrErr.value);
		}

		const folder = folderOrErr.value;
		const mkdirOrErr = await deps.storage.mkdir(folder.uuid, {
			title: folder.title,
			parent: folder.parent,
		});
		if (mkdirOrErr.isLeft()) {
			return left(mkdirOrErr.value);
		}

		const addOrErr = await deps.repository.add(folder);
		if (addOrErr.isLeft()) {
			await deps.storage.rmdir(folder.uuid);
			return left(addOrErr.value);
		}

		await deps.saveSearchContent(folder, "");
		deps.bus.publish(new NodeCreatedEvent(Users.ROOT_USER_EMAIL, deps.tenant, folder.metadata));
		return right(folder);
	});
}

function extractFileExtension(filename: string): string {
	const lastDot = filename.lastIndexOf(".");
	if (lastDot <= 0 || lastDot === filename.length - 1) return "";
	return filename.slice(lastDot);
}

function applyFileExtension(computedTitle: string, originalTitle: string, isFile: boolean): string {
	if (!isFile) return computedTitle;
	const ext = extractFileExtension(originalTitle);
	if (!ext) return computedTitle;
	if (computedTitle.toLowerCase().endsWith(ext.toLowerCase())) {
		return computedTitle;
	}
	return `${computedTitle}${ext}`;
}

function joinDisplayPath(folderPath: string, title: string): string {
	return folderPath === "/" ? `/${title}` : `${folderPath}/${title}`;
}
