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
import {
	type AntboxError,
	BadRequestError,
	ForbiddenError,
	NotFoundError,
} from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import type { EventBus } from "shared/event_bus.ts";
import { FidGenerator } from "shared/fid_generator.ts";
import type { KeyedMutex } from "shared/keyed_mutex.ts";
import { normalizeMimetype } from "shared/mimetype.ts";
import type { ValidationResult } from "shared/specification.ts";
import { createRootFolder } from "./root_folder.ts";
import type { StorageProvider } from "./storage_provider.ts";

export interface FilingDependencies {
	readonly repository: NodeRepository;
	readonly storage: StorageProvider;
	readonly bus: EventBus;
	readonly mutex: KeyedMutex;
	readonly tenant: string;
	/** System-level node lookup (used for parent paths and folder cycle checks). */
	readonly getNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>;
	/**
	 * Lookup for `{aspect:prop.field}` referenced nodes. In user-initiated create/update this
	 * enforces Read permission for the caller; in admin refile it reads as system.
	 */
	readonly getReferencedNode?: (uuid: string) => Promise<Either<AntboxError, NodeLike>>;
	/**
	 * Snapshot of the node before an update. When present, dynamic `$uuid={aspect:prop}` anchors
	 * are treated as already authorized (read as system, no Write check on the anchor) only when
	 * the same effective anchored location already applied to the node, the anchor value did not
	 * change, and the node already resides at the folder resolved by that location under the
	 * anchor.
	 */
	readonly previousNode?: NodeLike;
	/**
	 * Optional Write check on dynamic anchor folders (`$uuid={aspect:prop}`). Set in user-initiated
	 * create/update so users cannot file into folders they cannot write to; omitted in admin refile.
	 */
	readonly canWriteAnchor?: (folder: FolderNode) => boolean;
	/**
	 * Optional Write check on destination folders. Set for anonymous principals so a location only
	 * applies when anonymous has Write on the destination folder.
	 */
	readonly canWriteDestination?: (folder: FolderNode) => boolean;
	readonly checkChildFilters: (folder: FolderNode, node: NodeLike) => Promise<ValidationResult>;
	readonly saveSearchContent: (node: NodeLike, body: string) => Promise<void>;
	/** Optional per-run folder lookup cache (parentUuid + title -> FolderNode | null). */
	readonly folderCache?: Map<string, FolderNode | null>;
}

export interface FilingResolution {
	/** Resolved destination folder (undefined only in dryRun when create-if-missing simulated missing folders). */
	readonly folder?: FolderNode;
	/** Last existing ancestor folder (equals `folder` unless `simulatedMissing` is true). */
	readonly lastExistingFolder: FolderNode;
	/** Display path of the destination folder, e.g. "/Facturas/2026/2026-08" or "/". */
	readonly folderPath: string;
	/** Computed title before collision suffixing, when the template defines a title segment. */
	readonly desiredTitle?: string;
	/** Validated file extension appended/preserved on `desiredTitle` (empty string if none). */
	readonly titleExtension: string;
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
const TITLE_PROBE_BATCH_SIZE = 20;
const MIN_NODE_TITLE_LENGTH = 3;
const SYSTEM_UUID_PATTERN = /^--[a-z0-9-]+--$/i;
const VALID_EXTENSION_REGEX = /^\.[A-Za-z0-9]{1,8}$/;

const MIMETYPE_TO_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
	"application/pdf": [".pdf"],
	"text/plain": [".txt", ".text", ".log", ".md", ".csv", ".tsv", ".ini", ".cfg", ".conf"],
	"text/markdown": [".md", ".markdown"],
	"text/csv": [".csv"],
	"text/tab-separated-values": [".tsv"],
	"text/html": [".html", ".htm"],
	"text/css": [".css"],
	"text/xml": [".xml"],
	"application/xml": [".xml"],
	"text/javascript": [".js", ".mjs", ".cjs"],
	"application/javascript": [".js", ".mjs", ".cjs"],
	"application/json": [".json"],
	"application/rtf": [".rtf"],
	"text/rtf": [".rtf"],
	"application/msword": [".doc"],
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
	"application/vnd.ms-excel": [".xls"],
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx"],
	"application/vnd.ms-powerpoint": [".ppt"],
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": [".pptx"],
	"application/vnd.oasis.opendocument.text": [".odt"],
	"application/vnd.oasis.opendocument.spreadsheet": [".ods"],
	"application/vnd.oasis.opendocument.presentation": [".odp"],
	"image/jpeg": [".jpg", ".jpeg", ".jpe"],
	"image/jpg": [".jpg", ".jpeg", ".jpe"],
	"image/png": [".png"],
	"image/gif": [".gif"],
	"image/webp": [".webp"],
	"image/svg+xml": [".svg"],
	"image/tiff": [".tif", ".tiff"],
	"image/bmp": [".bmp"],
	"image/heic": [".heic"],
	"image/heif": [".heif"],
	"image/avif": [".avif"],
	"image/x-icon": [".ico"],
	"image/vnd.microsoft.icon": [".ico"],
	"audio/mpeg": [".mp3"],
	"audio/wav": [".wav"],
	"audio/x-wav": [".wav"],
	"audio/ogg": [".ogg", ".oga", ".opus"],
	"audio/mp4": [".m4a"],
	"audio/flac": [".flac"],
	"video/mp4": [".mp4", ".m4v"],
	"video/webm": [".webm"],
	"video/quicktime": [".mov"],
	"video/x-msvideo": [".avi"],
	"video/x-matroska": [".mkv"],
	"application/zip": [".zip"],
	"application/x-zip-compressed": [".zip"],
	"application/gzip": [".gz", ".gzip"],
	"application/x-gzip": [".gz", ".gzip"],
	"application/x-tar": [".tar"],
	"application/x-7z-compressed": [".7z"],
	"application/vnd.rar": [".rar"],
	"application/x-rar-compressed": [".rar"],
	"application/yaml": [".yaml", ".yml"],
	"text/yaml": [".yaml", ".yml"],
	"application/x-yaml": [".yaml", ".yml"],
	"application/toml": [".toml"],
	"message/rfc822": [".eml"],
	"application/vnd.ms-outlook": [".msg"],
	"application/pkcs7-signature": [".p7s"],
};

const KNOWN_EXTENSIONS: ReadonlySet<string> = new Set(
	Object.values(MIMETYPE_TO_EXTENSIONS).flat(),
);

/**
 * Checks whether moving `folderUuid` under `targetParentUuid` would create a folder cycle
 * (moving a folder into itself or one of its descendants).
 */
export async function wouldCreateFolderCycle(
	folderUuid: string,
	targetParentUuid: string,
	getNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>,
): Promise<Either<AntboxError, boolean>> {
	if (targetParentUuid === folderUuid) {
		return right(true);
	}

	const visited = new Set<string>([folderUuid]);
	let currentUuid = targetParentUuid;

	while (currentUuid && currentUuid !== Nodes.ROOT_FOLDER_UUID) {
		if (visited.has(currentUuid)) {
			return right(true);
		}
		visited.add(currentUuid);
		const parentOrErr = await getNode(currentUuid);
		if (parentOrErr.isLeft()) {
			return left(parentOrErr.value);
		}
		currentUuid = parentOrErr.value.parent;
	}

	return right(false);
}

/**
 * Pre-checks caller Read access on dynamic `$uuid={aspect:prop}` anchors undergoing a real change
 * before `NodeAspectRules` runs system-level UUID existence/target checks, so nonexistent and
 * unreadable anchor UUIDs always produce the exact same error (`anchor '<uuid>' not found`).
 */
export async function precheckDynamicAnchorReadability(
	node: NodeLike,
	locations: EffectiveAspectLocations,
	hierarchy: AspectHierarchySnapshot,
	deps: Pick<
		FilingDependencies,
		"getNode" | "getReferencedNode" | "canWriteAnchor" | "previousNode"
	>,
): Promise<Either<AntboxError, void>> {
	if (!deps.canWriteAnchor) {
		return right(undefined);
	}
	const readRefNode = deps.getReferencedNode ?? deps.getNode;

	for (const rawTemplate of locations.locations) {
		const parsed = parseLocationTemplate(rawTemplate);
		if (parsed.isLeft() || parsed.value.anchor?.kind !== "property") continue;
		const { aspectUuid, propName } = parsed.value.anchor;
		const rawVal = readAspectPropertyValue(node, aspectUuid, propName, hierarchy);
		if (typeof rawVal !== "string" || rawVal.trim().length === 0) continue;

		const anchorUuid = rawVal.trim();
		if (SYSTEM_UUID_PATTERN.test(anchorUuid)) continue;

		const alreadyAuthorized = await isDynamicAnchorAlreadyAuthorized(
			deps.previousNode,
			locations,
			rawTemplate,
			aspectUuid,
			propName,
			anchorUuid,
			hierarchy,
			deps.getNode,
		);
		if (alreadyAuthorized) continue;

		const readableOrErr = await readRefNode(anchorUuid);
		if (readableOrErr.isLeft()) {
			return left(new BadRequestError(`anchor '${anchorUuid}' not found`));
		}
	}

	return right(undefined);
}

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
	const readRefNode = deps.getReferencedNode ?? deps.getNode;

	for (const rawTemplate of locations.locations) {
		const parsedOrErr = parseLocationTemplate(rawTemplate);
		if (parsedOrErr.isLeft()) {
			reasons.push(`${rawTemplate}: ${parsedOrErr.value}`);
			continue;
		}
		const template = parsedOrErr.value;

		// 0. Resolve optional `$uuid=` anchor before evaluating relative segments (never created)
		let startFolder: FolderNode = createRootFolder();
		let anchorPath = "/";

		if (template.anchor) {
			let anchorUuid: string;
			let isDynamicRealChange = false;

			if (template.anchor.kind === "literal") {
				anchorUuid = template.anchor.uuid;
			} else {
				const rawAnchorVal = readAspectPropertyValue(
					node,
					template.anchor.aspectUuid,
					template.anchor.propName,
					hierarchy,
				);
				if (typeof rawAnchorVal !== "string" || rawAnchorVal.trim().length === 0) {
					reasons.push(
						`${rawTemplate}: anchor property '${template.anchor.rawRef}' is empty`,
					);
					continue;
				}
				anchorUuid = rawAnchorVal.trim();

				if (deps.canWriteAnchor) {
					const alreadyAuthorized = await isDynamicAnchorAlreadyAuthorized(
						deps.previousNode,
						locations,
						rawTemplate,
						template.anchor.aspectUuid,
						template.anchor.propName,
						anchorUuid,
						hierarchy,
						deps.getNode,
					);
					isDynamicRealChange = !alreadyAuthorized;
				}
			}

			if (SYSTEM_UUID_PATTERN.test(anchorUuid)) {
				if (isDynamicRealChange) {
					return left(new BadRequestError(`anchor '${anchorUuid}' is not a folder`));
				}
				reasons.push(`${rawTemplate}: anchor '${anchorUuid}' is not a folder`);
				continue;
			}

			// Literal anchors, admin refile, and already-authorized dynamic anchors read as system.
			// Dynamic real changes check caller Read and Write and fail immediately without fallback.
			const anchorNodeOrErr = isDynamicRealChange
				? await readRefNode(anchorUuid)
				: await deps.getNode(anchorUuid);
			if (anchorNodeOrErr.isLeft()) {
				// Same message for nonexistent and unreadable anchors so existence is not leaked
				if (isDynamicRealChange) {
					return left(new BadRequestError(`anchor '${anchorUuid}' not found`));
				}
				reasons.push(`${rawTemplate}: anchor '${anchorUuid}' not found`);
				continue;
			}

			const anchorNode = anchorNodeOrErr.value;
			if (!Nodes.isFolder(anchorNode)) {
				if (isDynamicRealChange) {
					return left(new BadRequestError(`anchor '${anchorUuid}' is not a folder`));
				}
				reasons.push(`${rawTemplate}: anchor '${anchorUuid}' is not a folder`);
				continue;
			}

			if (isDynamicRealChange && deps.canWriteAnchor && !deps.canWriteAnchor(anchorNode)) {
				return left(new ForbiddenError("anchor folder is not writable"));
			}

			// Prevent moving a folder into itself or one of its descendants before creating any subfolders
			if (Nodes.isFolder(node)) {
				const cycleOrErr = await wouldCreateFolderCycle(
					node.uuid,
					anchorNode.uuid,
					deps.getNode,
				);
				if (cycleOrErr.isLeft()) {
					return left(cycleOrErr.value);
				}
				if (cycleOrErr.value) {
					return left(
						new BadRequestError("Cannot move a folder into itself or its descendants"),
					);
				}
			}

			startFolder = anchorNode;
			anchorPath = await buildFolderPath(anchorNode.uuid, deps.getNode);
		}

		// 1. Evaluate all folder segments
		const folderTitles: string[] = [];
		let segmentError: string | undefined;
		for (const segment of template.folderSegments) {
			const evaluated = await evaluateSegment(segment, node, undefined, hierarchy, readRefNode);
			if (!evaluated.ok) {
				segmentError = evaluated.error;
				break;
			}
			if (Array.from(evaluated.value).length < MIN_NODE_TITLE_LENGTH) {
				segmentError =
					`folder segment '${evaluated.value}' is shorter than ${MIN_NODE_TITLE_LENGTH} characters`;
				break;
			}
			folderTitles.push(evaluated.value);
		}
		if (segmentError) {
			reasons.push(`${rawTemplate}: ${segmentError}`);
			continue;
		}

		// 1b. Pre-validate non-@ title segment fields before creating any folders so missing
		// values never leave behind empty folder trees under create-if-missing.
		let precomputedTitle: { title: string; extension: string } | undefined;
		if (template.titleSegment) {
			const hasParentRef = template.titleSegment.some(
				(part) => part.kind === "field" && part.ref.kind !== "related" && part.ref.isParent,
			);
			if (!hasParentRef) {
				const evaluatedTitle = await evaluateSegment(
					template.titleSegment,
					node,
					undefined,
					hierarchy,
					readRefNode,
				);
				if (!evaluatedTitle.ok) {
					reasons.push(`${rawTemplate}: ${evaluatedTitle.error}`);
					continue;
				}
				const withExt = applyFileExtension(
					evaluatedTitle.value,
					originalTitle,
					Nodes.isFile(node),
					node.mimetype,
				);
				if (Array.from(withExt.title).length < MIN_NODE_TITLE_LENGTH) {
					reasons.push(
						`${rawTemplate}: computed title '${withExt.title}' is shorter than ${MIN_NODE_TITLE_LENGTH} characters`,
					);
					continue;
				}
				precomputedTitle = withExt;
			} else {
				const precheckError = await precheckNonParentParts(
					template.titleSegment,
					node,
					hierarchy,
					readRefNode,
				);
				if (precheckError) {
					reasons.push(`${rawTemplate}: ${precheckError}`);
					continue;
				}
			}
		}

		// 2. Resolve (or create, when create-if-missing and !dryRun) the folder chain from startFolder
		let currentFolder: FolderNode = startFolder;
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
				deps.folderCache,
			);
			if (existing) {
				if (Nodes.isFolder(node) && existing.uuid === node.uuid) {
					return left(
						new BadRequestError("Cannot move a folder into itself or its descendants"),
					);
				}
				currentFolder = existing;
				resolvedTitles.push(existing.title);
				continue;
			}

			if (locations.locationPolicy === "existing") {
				pathError = "path does not exist";
				break;
			}

			if (deps.canWriteDestination && !deps.canWriteDestination(currentFolder)) {
				pathError = "destination folder is not writable";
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

		// 3. Check destination folder permissions (for anonymous), lock, and child filters
		if (!simulatedMissing) {
			if (deps.canWriteDestination && !deps.canWriteDestination(currentFolder)) {
				reasons.push(`${rawTemplate}: destination folder is not writable`);
				continue;
			}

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
		let titleExtension = "";
		if (template.titleSegment) {
			if (precomputedTitle) {
				desiredTitle = precomputedTitle.title;
				titleExtension = precomputedTitle.extension;
			} else {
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
					readRefNode,
				);
				if (!evaluatedTitle.ok) {
					reasons.push(`${rawTemplate}: ${evaluatedTitle.error}`);
					continue;
				}

				const withExt = applyFileExtension(
					evaluatedTitle.value,
					originalTitle,
					Nodes.isFile(node),
					node.mimetype,
				);
				if (Array.from(withExt.title).length < MIN_NODE_TITLE_LENGTH) {
					reasons.push(
						`${rawTemplate}: computed title '${withExt.title}' is shorter than ${MIN_NODE_TITLE_LENGTH} characters`,
					);
					continue;
				}
				desiredTitle = withExt.title;
				titleExtension = withExt.extension;
			}
		}

		const folderPath = template.anchor
			? (resolvedTitles.length > 0
				? (anchorPath === "/"
					? `/${resolvedTitles.join("/")}`
					: `${anchorPath}/${resolvedTitles.join("/")}`)
				: anchorPath)
			: (resolvedTitles.length > 0 ? `/${resolvedTitles.join("/")}` : "/");
		return right({
			folder: simulatedMissing ? undefined : currentFolder,
			lastExistingFolder: currentFolder,
			folderPath,
			desiredTitle,
			titleExtension,
			hasComputedTitle: template.titleSegment !== undefined,
			simulatedMissing,
		});
	}

	return left(new BadRequestError(`No location applies: ${reasons.join("; ")}`));
}

/**
 * Resolves title collisions within `folderUuid` (exact NFC match, excluding `excludeNodeUuid`),
 * appending ` (2)`, ` (3)`, ... before `titleExtension` (the validated extension appended to the
 * computed title, or `""` when none was appended). Uses targeted title queries instead of listing
 * every child of the folder.
 */
export async function resolveUniqueTitleInFolder(
	repository: NodeRepository,
	folderUuid: string,
	desiredTitle: string,
	titleExtension: string,
	excludeNodeUuid?: string,
): Promise<string> {
	const normalizedDesired = desiredTitle.normalize("NFC");
	const exactTaken = await findConflictingTitles(
		repository,
		folderUuid,
		[normalizedDesired],
		excludeNodeUuid,
	);
	if (!exactTaken.has(normalizedDesired)) {
		return normalizedDesired;
	}

	const normalizedExt = titleExtension.normalize("NFC");
	const hasExt = normalizedExt.length > 0 && normalizedDesired.endsWith(normalizedExt);
	const stem = hasExt
		? normalizedDesired.slice(0, normalizedDesired.length - normalizedExt.length)
		: normalizedDesired;
	const ext = hasExt ? normalizedExt : "";

	for (let start = 2;; start += TITLE_PROBE_BATCH_SIZE) {
		const batch: string[] = [];
		for (let n = start; n < start + TITLE_PROBE_BATCH_SIZE; n++) {
			batch.push(`${stem} (${n})${ext}`.normalize("NFC"));
		}

		const taken = await findConflictingTitles(repository, folderUuid, batch, excludeNodeUuid);
		for (const candidate of batch) {
			if (!taken.has(candidate)) {
				return candidate;
			}
		}
	}
}

async function findConflictingTitles(
	repository: NodeRepository,
	folderUuid: string,
	candidates: readonly string[],
	excludeNodeUuid?: string,
): Promise<Set<string>> {
	const variants = new Set<string>();
	for (const candidate of candidates) {
		const nfc = candidate.normalize("NFC");
		const nfd = candidate.normalize("NFD");
		variants.add(nfc);
		if (nfd !== nfc) variants.add(nfd);
	}
	const queryList = [...variants];
	const titleFilter = queryList.length === 1
		? (["title", "==", queryList[0]] as const)
		: (["title", "in", queryList] as const);

	const taken = new Set<string>();
	for (let pageToken = 1;; pageToken++) {
		const page = await repository.filter(
			[
				["parent", "==", folderUuid],
				[titleFilter[0], titleFilter[1], titleFilter[2]],
			],
			FOLDER_PAGE_SIZE,
			pageToken,
		);
		if (page.nodes.length === 0) break;
		for (const child of page.nodes) {
			if (child.uuid !== excludeNodeUuid) {
				taken.add(child.title.normalize("NFC"));
			}
		}
	}
	return taken;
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
		return left(new NotFoundError(`Aspect '${aspectUuid}' not found`));
	}

	const aspectLocations = hierarchy.effectiveLocationsOf(aspectUuid);
	if (!aspectLocations) {
		return left(new BadRequestError(`Aspect '${aspectUuid}' does not define locations`));
	}

	const folderCache = deps.folderCache ?? new Map<string, FolderNode | null>();
	const runDeps: FilingDependencies = { ...deps, folderCache };

	const affectedAspects = hierarchy.selfAndDescendantsOf(aspectUuid);
	const nodes: NodeLike[] = [];
	const seen = new Set<string>();

	for (let pageToken = 1;; pageToken++) {
		const page = await runDeps.repository.filter(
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
		const from = await buildFolderPath(node.parent, runDeps.getNode);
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
			runDeps,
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

		// Prevent moving a folder into itself or one of its descendants (in both dryRun and live)
		if (Nodes.isFolder(node)) {
			const cycleOrErr = await wouldCreateFolderCycle(
				node.uuid,
				resolved.lastExistingFolder.uuid,
				runDeps.getNode,
			);
			if (cycleOrErr.isLeft()) {
				failed++;
				items.push({
					uuid: node.uuid,
					title: node.title,
					from,
					status: "error",
					reason: cycleOrErr.value.message,
				});
				continue;
			}
			if (cycleOrErr.value) {
				failed++;
				items.push({
					uuid: node.uuid,
					title: node.title,
					from,
					status: "error",
					reason: "Cannot move a folder into itself or its descendants",
				});
				continue;
			}
		}

		if (dryRun) {
			const finalTitle = resolved.hasComputedTitle
				? (resolved.simulatedMissing || !resolved.folder
					? resolved.desiredTitle!
					: await resolveUniqueTitleInFolder(
						runDeps.repository,
						resolved.folder.uuid,
						resolved.desiredTitle!,
						resolved.titleExtension,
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
			const freshOrErr = await runDeps.repository.getById(node.uuid);
			if (freshOrErr.isLeft()) return left(freshOrErr.value);
			const fresh = freshOrErr.value;

			if (Nodes.isFolder(fresh)) {
				const cycleOrErr = await wouldCreateFolderCycle(
					fresh.uuid,
					destFolder.uuid,
					runDeps.getNode,
				);
				if (cycleOrErr.isLeft()) return left(cycleOrErr.value);
				if (cycleOrErr.value) {
					return left(
						new BadRequestError("Cannot move a folder into itself or its descendants"),
					);
				}
			}

			const finalTitle = resolved.hasComputedTitle
				? await resolveUniqueTitleInFolder(
					runDeps.repository,
					destFolder.uuid,
					resolved.desiredTitle!,
					resolved.titleExtension,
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

			const prevParent = fresh.parent;
			const prevTitleNfc = fresh.title.normalize("NFC");

			const updOrErr = fresh.update(updates);
			if (updOrErr.isLeft()) return left(updOrErr.value);

			const saveOrErr = await runDeps.repository.update(fresh);
			if (saveOrErr.isLeft()) return left(saveOrErr.value);

			// Keep folderCache consistent if a folder itself was moved or renamed
			if (Nodes.isFolder(fresh)) {
				folderCache.delete(folderCacheKey(prevParent, prevTitleNfc));
				folderCache.delete(folderCacheKey(fresh.parent, fresh.title.normalize("NFC")));
			}

			const contentsOrErr = await runDeps.repository.getContents([fresh.uuid]);
			const existingMarkdown = contentsOrErr.isRight()
				? contentsOrErr.value[fresh.uuid]
				: undefined;
			await runDeps.saveSearchContent(fresh, existingMarkdown ?? "");

			const changes: NodeUpdateChanges = {
				uuid: fresh.uuid,
				mimetype: fresh.mimetype,
				oldValues,
				newValues,
			};
			runDeps.bus.publish(new NodeUpdatedEvent(Users.ROOT_USER_EMAIL, runDeps.tenant, changes));

			return right({
				uuid: fresh.uuid,
				title: node.title,
				from,
				to: joinDisplayPath(resolved.folderPath, finalTitle),
				status: "move",
			});
		};

		const moveOrErr = resolved.hasComputedTitle
			? await runDeps.mutex.run(`${runDeps.tenant}:title:${destFolder.uuid}`, applyMove)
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

async function precheckNonParentParts(
	parts: readonly LocationPart[],
	node: NodeLike,
	hierarchy: AspectHierarchySnapshot,
	getReferencedNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>,
): Promise<string | undefined> {
	for (const part of parts) {
		if (part.kind !== "field") continue;
		if (part.ref.kind !== "related" && part.ref.isParent) continue;
		const rawValue = await readLocationFieldValue(
			part.ref,
			node,
			undefined,
			hierarchy,
			getReferencedNode,
		);
		const formatted = formatLocationValue(rawValue, part.format);
		if (formatted === undefined) {
			return `missing value for '${part.rawRef}'`;
		}
	}
	return undefined;
}

async function evaluateSegment(
	parts: readonly LocationPart[],
	node: NodeLike,
	parentFolder: NodeLike | undefined,
	hierarchy: AspectHierarchySnapshot,
	getReferencedNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>,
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
			getReferencedNode,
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
	getReferencedNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>,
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

	const relatedOrErr = await getReferencedNode(refUuid);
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

async function isDynamicAnchorAlreadyAuthorized(
	previousNode: NodeLike | undefined,
	locations: EffectiveAspectLocations,
	rawTemplate: string,
	anchorAspectUuid: string,
	anchorPropName: string,
	anchorUuid: string,
	hierarchy: AspectHierarchySnapshot,
	getNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>,
): Promise<boolean> {
	if (!previousNode || !Nodes.hasAspects(previousNode)) {
		return false;
	}

	const prevAspects = previousNode.aspects ?? [];
	const prevLocOrErr = prevAspects.length > 0
		? hierarchy.effectiveLocationsForAspects(prevAspects)
		: right(undefined);
	if (prevLocOrErr.isLeft() || !prevLocOrErr.value) {
		return false;
	}

	const prevLoc = prevLocOrErr.value;
	if (prevLoc.definedBy !== locations.definedBy || !prevLoc.locations.includes(rawTemplate)) {
		return false;
	}

	const prevVal = readAspectPropertyValue(
		previousNode,
		anchorAspectUuid,
		anchorPropName,
		hierarchy,
	);
	if (typeof prevVal !== "string" || prevVal.trim() !== anchorUuid) {
		return false;
	}

	const relPath = await relativeFolderPathFromAnchor(previousNode.parent, anchorUuid, getNode);
	if (relPath === undefined) {
		return false;
	}

	const matchesTemplate = async (
		candidateRaw: string,
	): Promise<{ evaluated: boolean; matched: boolean }> => {
		const parsed = parseLocationTemplate(candidateRaw);
		if (parsed.isLeft() || parsed.value.anchor?.kind !== "property") {
			return { evaluated: false, matched: false };
		}
		const candAnchorVal = readAspectPropertyValue(
			previousNode,
			parsed.value.anchor.aspectUuid,
			parsed.value.anchor.propName,
			hierarchy,
		);
		if (typeof candAnchorVal !== "string" || candAnchorVal.trim() !== anchorUuid) {
			return { evaluated: false, matched: false };
		}

		const expectedTitles: string[] = [];
		for (const segment of parsed.value.folderSegments) {
			const evaluated = await evaluateSegment(
				segment,
				previousNode,
				undefined,
				hierarchy,
				getNode,
			);
			if (!evaluated.ok) {
				return { evaluated: false, matched: false };
			}
			expectedTitles.push(evaluated.value.normalize("NFC"));
		}

		const matched = expectedTitles.length === relPath.length &&
			expectedTitles.every((title, i) => title === relPath[i]);
		return { evaluated: true, matched };
	};

	const primary = await matchesTemplate(rawTemplate);
	if (primary.matched) {
		return true;
	}

	// If this template already evaluated to a different folder under create-if-missing, the node was
	// not previously filed by this template (e.g. a newly published anchored location while the node
	// happens to live in another subfolder of the anchor). Under "existing" or when this template's
	// dynamic folder segments did not evaluate on the previous node, also check sibling templates
	// anchored to the same folder UUID.
	if (primary.evaluated && locations.locationPolicy !== "existing") {
		return false;
	}

	for (const siblingRaw of prevLoc.locations) {
		if (siblingRaw === rawTemplate) continue;
		const sibling = await matchesTemplate(siblingRaw);
		if (sibling.matched) {
			return true;
		}
	}

	return false;
}

async function relativeFolderPathFromAnchor(
	parentUuid: string,
	anchorUuid: string,
	getNode: (uuid: string) => Promise<Either<AntboxError, NodeLike>>,
): Promise<string[] | undefined> {
	if (parentUuid === anchorUuid) {
		return [];
	}

	const titles: string[] = [];
	const visited = new Set<string>();
	let current = parentUuid;

	while (current && current !== Nodes.ROOT_FOLDER_UUID && !visited.has(current)) {
		if (current === anchorUuid) {
			return titles;
		}
		visited.add(current);
		const nodeOrErr = await getNode(current);
		if (nodeOrErr.isLeft()) {
			return undefined;
		}
		titles.unshift(nodeOrErr.value.title.normalize("NFC"));
		current = nodeOrErr.value.parent;
	}

	return current === anchorUuid ? titles : undefined;
}

function folderCacheKey(parentUuid: string, titleNfc: string): string {
	return `${parentUuid}\0${titleNfc}`;
}

async function findFolderByExactTitle(
	repository: NodeRepository,
	parentUuid: string,
	segmentTitle: string,
	folderCache?: Map<string, FolderNode | null>,
): Promise<FolderNode | undefined> {
	const targetNfc = segmentTitle.normalize("NFC");
	const cacheKey = folderCacheKey(parentUuid, targetNfc);
	if (folderCache?.has(cacheKey)) {
		return folderCache.get(cacheKey) ?? undefined;
	}

	const targetNfd = segmentTitle.normalize("NFD");
	const titleFilter = targetNfd === targetNfc
		? (["title", "==", targetNfc] as const)
		: (["title", "in", [targetNfc, targetNfd]] as const);

	const matches: FolderNode[] = [];

	for (let pageToken = 1;; pageToken++) {
		const page = await repository.filter(
			[
				["parent", "==", parentUuid],
				["mimetype", "==", Nodes.FOLDER_MIMETYPE],
				[titleFilter[0], titleFilter[1], titleFilter[2]],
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

	if (matches.length === 0) {
		folderCache?.set(cacheKey, null);
		return undefined;
	}
	matches.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
	folderCache?.set(cacheKey, matches[0]);
	return matches[0];
}

async function ensureChildFolder(
	parentFolder: FolderNode,
	segmentTitle: string,
	deps: FilingDependencies,
): Promise<Either<AntboxError, FolderNode>> {
	const targetNfc = segmentTitle.normalize("NFC");
	const key = `${deps.tenant}:folder:${parentFolder.uuid}/${targetNfc}`;
	return deps.mutex.run(key, async () => {
		// Bypass negative cache inside mutex in case a concurrent caller just created it
		const existing = await findFolderByExactTitle(
			deps.repository,
			parentFolder.uuid,
			segmentTitle,
		);
		if (existing) {
			deps.folderCache?.set(folderCacheKey(parentFolder.uuid, targetNfc), existing);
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

		deps.folderCache?.set(folderCacheKey(parentFolder.uuid, targetNfc), folder);
		await deps.saveSearchContent(folder, "");
		deps.bus.publish(new NodeCreatedEvent(Users.ROOT_USER_EMAIL, deps.tenant, folder.metadata));
		return right(folder);
	});
}

/**
 * Extracts a file extension from `filename` only if it matches `/^\.[A-Za-z0-9]{1,8}$/` and is
 * coherent with `mimetype`. Prevents numeric amounts like `"FT 1500.50"` or duplicate suffixes
 * like `"X.pdf 2"` from being misread as file extensions.
 */
export function extractFileExtension(filename: string, mimetype?: string): string {
	const lastDot = filename.lastIndexOf(".");
	if (lastDot <= 0 || lastDot === filename.length - 1) return "";
	const ext = filename.slice(lastDot);
	if (!VALID_EXTENSION_REGEX.test(ext)) return "";

	const lowerExt = ext.toLowerCase();
	const baseMime = normalizeMimetype(mimetype ?? "").split(";")[0].trim();

	if (baseMime && Object.hasOwn(MIMETYPE_TO_EXTENSIONS, baseMime)) {
		return MIMETYPE_TO_EXTENSIONS[baseMime].includes(lowerExt) ? ext : "";
	}

	// For generic or unknown mimetypes, reject purely numeric suffixes (e.g. ".50", ".00")
	if (!/[A-Za-z]/.test(ext)) return "";

	// For specific unknown mimetypes (not generic octet-stream), reject extensions that belong
	// exclusively to a different known mimetype
	if (baseMime && baseMime !== "application/octet-stream" && KNOWN_EXTENSIONS.has(lowerExt)) {
		return "";
	}

	return ext;
}

function applyFileExtension(
	computedTitle: string,
	originalTitle: string,
	isFile: boolean,
	mimetype?: string,
): { title: string; extension: string } {
	if (!isFile) return { title: computedTitle, extension: "" };
	const ext = extractFileExtension(originalTitle, mimetype);
	if (!ext) return { title: computedTitle, extension: "" };
	if (computedTitle.toLowerCase().endsWith(ext.toLowerCase())) {
		const existingExt = computedTitle.slice(computedTitle.length - ext.length);
		return { title: computedTitle, extension: existingExt };
	}
	return { title: `${computedTitle}${ext}`, extension: ext };
}

function joinDisplayPath(folderPath: string, title: string): string {
	return folderPath === "/" ? `/${title}` : `${folderPath}/${title}`;
}
