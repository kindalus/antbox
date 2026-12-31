import { fileMimetype } from "shared/mimetype.ts";
import { NodeFactory } from "domain/node_factory.ts";
import { toPropertyError } from "domain/validation_schemas.ts";
import type { AspectableNode, NodeLike } from "domain/node_like.ts";

import { NodeCreatedEvent } from "domain/nodes/node_created_event.ts";
import { NodeDeletedEvent } from "domain/nodes/node_deleted_event.ts";
import { rewriteSearchFilters } from "domain/aspects/aspect_filters.ts";
import {
	FULLTEXT_FILTER_ERROR,
	hasFulltextFilter,
	isNodeFilters2D,
	type NodeFilters,
} from "domain/nodes/node_filter.ts";
import { NodeUpdateChanges, NodeUpdatedEvent } from "domain/nodes/node_updated_event.ts";

import type { AuthenticationContext } from "../security/authentication_context.ts";

import type { NodeMetadata } from "domain/nodes/node_metadata.ts";
import { NodeFileNotFoundError } from "domain/nodes/node_file_not_found_error.ts";
import { NodeNotFoundError } from "domain/nodes/node_not_found_error.ts";
import type { NodeFilterResult } from "domain/nodes/node_repository.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { SmartFolderNode } from "domain/nodes/smart_folder_node.ts";
import { SmartFolderNodeNotFoundError } from "domain/nodes/smart_folder_node_not_found_error.ts";
import type { FolderNode } from "domain/nodes/folder_node.ts";
import type { ValidationResult } from "shared/specification.ts";
import { Groups } from "domain/users_groups/groups.ts";
import { Users } from "domain/users_groups/users.ts";
import {
	AntboxError,
	BadRequestError,
	ForbiddenError,
	NotFoundError,
	UnauthorizedError,
	UnknownError,
} from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { FidGenerator } from "shared/fid_generator.ts";
import { KeyedMutex } from "shared/keyed_mutex.ts";
import { UuidGenerator } from "shared/uuid_generator.ts";
import { ValidationError } from "shared/validation_error.ts";
import { AuthorizationService } from "../security/authorization_service.ts";
import { GroupsService } from "../security/groups_service.ts";
import { z } from "zod";
import { FindService } from "./find_service.ts";
import type { FindDocumentsOptions, FindDocumentsResult } from "./find_documents.ts";
import type { NodeServiceContext } from "./node_service_context.ts";

import { AspectHierarchy } from "application/aspects/aspect_hierarchy.ts";
import type { AspectHierarchySnapshot } from "domain/aspects/aspect_hierarchy.ts";
import { NodeAspectRules } from "./node_aspect_rules.ts";
import { NodeLocking } from "./node_locking.ts";
import { NodeLookup } from "./node_lookup.ts";
import { ParentFolderUpdateHandler } from "./parent_folder_update_handler.ts";
import { filtersSatisfiedBy } from "./parent_filters.ts";
import { calculateNodeUpdateChanges } from "./node_update_changes.ts";
import {
	applyUnsetReferences,
	filterUnsetPlansForDeletedNodes,
	type NodeUnsetPlan,
	prepareDeleteReferences,
} from "./node_references.ts";
import {
	type FilingDependencies,
	precheckDynamicAnchorReadability,
	refileNodesForAspect,
	type RefileResult,
	resolveFilingTarget,
	resolveUniqueTitleInFolder,
	wouldCreateFolderCycle,
} from "./node_filing.ts";
import { createRootFolder } from "./root_folder.ts";
import { exportAllFiles } from "./node_export_all.ts";
import { embeddingMarkdownBody, toEmbeddingMarkdown } from "./node_markdown.ts";
import { Logger } from "shared/logger.ts";
import type { RagDocument } from "domain/ai/rag_document.ts";

export interface NodeUpdateOptions {
	forceEvent?: boolean;
	/** Internal flag used by PropertyExtractionService to persist `propertiesExtraction`. */
	allowSystemPropertiesExtraction?: boolean;
	/**
	 * Real caller context used for dynamic `$uuid={aspect:prop}` anchor and referenced-node
	 * permission checks when `update` runs under an elevated internal context (such as a workflow
	 * instance).
	 */
	anchorAuthCtx?: AuthenticationContext;
}

interface DeleteSubtreeNode {
	readonly node: NodeLike;
	readonly children: DeleteSubtreeNode[];
}

const SEARCH_MIGRATION_BATCH = 100;

/** Removes the `fulltext` field older clients may still send; nodes no longer have it. */
function withoutFulltext(metadata: Partial<NodeMetadata>): Partial<NodeMetadata> {
	const { fulltext: _fulltext, ...rest } = metadata as Partial<NodeMetadata> & {
		fulltext?: unknown;
	};
	return rest;
}

// Check input shapes before derived values and property merges; models enforce domain rules.
const NodeMetadataInputSchema = z.object({
	uuid: z.string().nullish(),
	title: z.string().nullish(),
	fid: z.string().nullish(),
	description: z.string().nullish(),
	mimetype: z.string().nullish(),
	parent: z.string().nullish(),
	owner: z.string().nullish(),
	createdTime: z.string().nullish(),
	modifiedTime: z.string().nullish(),
	tags: z.array(z.string()).nullish(),
	aspects: z.array(z.string()).nullish(),
	related: z.array(z.string()).nullish(),
	properties: z.record(z.string(), z.unknown()).nullish(),
	extractProperties: z.array(z.string()).nullish(),
});

const MAX_FOLDER_EXTRACT_PROPERTIES = 10;

function actorGroupsOf(ctx: AuthenticationContext): string[] | undefined {
	if (
		ctx.mode === "Action" ||
		ctx.principal.email === Users.WORKFLOW_INSTANCE_USER_EMAIL ||
		ctx.principal.email === Users.LOCK_SYSTEM_USER_EMAIL
	) {
		return undefined;
	}
	const groups = ctx.principal.groups ?? [];
	return [...new Set(groups.filter((g): g is string => typeof g === "string" && g.length > 0))];
}

function normalizeFolderExtractProperties(
	raw: readonly string[],
	hierarchy: { has(uuid: string): boolean },
	existing?: readonly string[],
): Either<BadRequestError, string[]> {
	if (raw.length > MAX_FOLDER_EXTRACT_PROPERTIES) {
		return left(
			new BadRequestError(
				`extractProperties cannot exceed ${MAX_FOLDER_EXTRACT_PROPERTIES} aspects`,
			),
		);
	}
	const existingSet = new Set(existing ?? []);
	const seen = new Set<string>();
	const deduped: string[] = [];
	const droppedStale: string[] = [];
	const unknown: string[] = [];
	for (const item of raw) {
		if (seen.has(item)) continue;
		seen.add(item);
		if (!hierarchy.has(item)) {
			if (existingSet.has(item)) {
				droppedStale.push(item);
			} else {
				unknown.push(item);
			}
		} else {
			deduped.push(item);
		}
	}
	if (unknown.length > 0) {
		return left(
			new BadRequestError(`Unknown aspect(s) in extractProperties: ${unknown.join(", ")}`),
		);
	}
	if (droppedStale.length > 0) {
		Logger.warn(
			`NodeService: removing stale unknown aspect(s) from folder extractProperties: ${
				droppedStale.join(", ")
			}`,
		);
	}
	return right(deduped);
}

/** Coordinates node persistence, storage, authorization, validation, and events. */
export class NodeService {
	private readonly parentFolderUpdateHandler: ParentFolderUpdateHandler;
	private readonly authorizationService: AuthorizationService;
	private readonly aspectHierarchy: AspectHierarchy;
	private readonly findService: FindService;
	private readonly nodeAspectRules: NodeAspectRules;
	private readonly nodeLocking: NodeLocking;
	private readonly nodeLookup: NodeLookup;
	readonly #filingMutex = new KeyedMutex();
	#storageWrites: Promise<void> = Promise.resolve();

	constructor(private readonly context: NodeServiceContext) {
		this.authorizationService = new AuthorizationService();
		this.aspectHierarchy = context.aspectHierarchy ??
			new AspectHierarchy(context.configRepo, { cache: false });
		this.findService = new FindService(
			this.context,
			this.authorizationService,
			this.aspectHierarchy,
		);
		this.nodeLookup = new NodeLookup(context.repository);
		this.nodeLocking = new NodeLocking(
			context.repository,
			this.nodeLookup,
			this.authorizationService,
		);
		this.nodeAspectRules = new NodeAspectRules(
			context.configRepo,
			(uuid) => this.nodeLookup.get(uuid),
			this.aspectHierarchy,
		);

		this.parentFolderUpdateHandler = new ParentFolderUpdateHandler(this.context);

		this.context.bus.subscribe(NodeCreatedEvent.EVENT_ID, this.parentFolderUpdateHandler);
		this.context.bus.subscribe(NodeUpdatedEvent.EVENT_ID, this.parentFolderUpdateHandler);
		this.context.bus.subscribe(NodeDeletedEvent.EVENT_ID, this.parentFolderUpdateHandler);
	}

	async copy(
		ctx: AuthenticationContext,
		uuid: string,
		parent: string,
		title?: string,
	): Promise<Either<AntboxError, NodeMetadata>> {
		return this.#copyNode(ctx, uuid, parent, title);
	}

	/**
	 * Checks one node against filters, resolving `@field` conditions against its parent folder as
	 * searches do. The parent is read without permission checks, like the search resolution.
	 */
	async filtersSatisfiedBy(
		filters: NodeFilters,
		node: NodeLike | NodeMetadata,
		resolveSelf = true,
	): Promise<ValidationResult> {
		const hierarchyOrErr = await this.aspectHierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			return left(ValidationError.from(hierarchyOrErr.value));
		}
		return filtersSatisfiedBy(
			filters,
			node as NodeLike,
			(uuid) => this.nodeLookup.get(uuid),
			hierarchyOrErr.value,
			resolveSelf,
		);
	}

	/**
	 * Checks whether `ctx` is currently allowed to modify `uuid` (parent Write permission, lock
	 * status, and workflow restriction) without mutating anything.
	 */
	async canModify(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, void>> {
		const nodeOrErr = await this.nodeLookup.get(uuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		const parentOrErr = await this.nodeLookup.getFolder(nodeOrErr.value.parent);
		if (parentOrErr.isLeft()) {
			return left(
				new UnknownError(`Parent folder not found for node uuid='${uuid}'`),
			);
		}

		return this.#checkModifiable(ctx, nodeOrErr.value, parentOrErr.value);
	}

	#checkModifiable(
		ctx: AuthenticationContext,
		node: NodeLike,
		parentFolder: FolderNode,
	): Either<AntboxError, void> {
		const allowedOrErr = this.authorizationService.isPrincipalAllowedTo(
			ctx,
			parentFolder,
			"Write",
		);
		if (allowedOrErr.isLeft()) {
			return left(allowedOrErr.value);
		}

		const lockCheckOrErr = this.nodeLocking.checkModification(ctx, node);
		if (lockCheckOrErr.isLeft()) {
			return left(lockCheckOrErr.value);
		}

		if (
			node.metadata.workflowInstanceUuid &&
			ctx.principal.email !== Users.WORKFLOW_INSTANCE_USER_EMAIL
		) {
			return left(
				new BadRequestError(
					"Cannot modify node involved in a workflow instance. Use workflow transitions to modify.",
				),
			);
		}

		return right(undefined);
	}

	/** Child filters of a folder, whose `@` conditions read that same folder. */
	async #childFiltersSatisfiedBy(folder: FolderNode, node: NodeLike): Promise<ValidationResult> {
		const hierarchyOrErr = await this.aspectHierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			return left(ValidationError.from(hierarchyOrErr.value));
		}
		const hierarchy = hierarchyOrErr.value;
		return filtersSatisfiedBy(
			folder.filters,
			node,
			(uuid) =>
				uuid === folder.uuid ? Promise.resolve(right(folder)) : this.nodeLookup.get(uuid),
			hierarchy,
		);
	}

	async refileAspect(
		ctx: AuthenticationContext,
		aspectUuid: string,
		dryRun = true,
	): Promise<Either<AntboxError, RefileResult>> {
		if (!ctx.principal.groups.includes(Groups.ADMINS_GROUP_UUID)) {
			return left(new ForbiddenError("Only admins can refile aspects"));
		}

		const hierarchyOrErr = await this.aspectHierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			return left(hierarchyOrErr.value);
		}
		return refileNodesForAspect(
			aspectUuid,
			dryRun,
			hierarchyOrErr.value,
			this.#filingDeps(ctx, true),
		);
	}

	#filingDeps(
		ctx: AuthenticationContext,
		systemRead: boolean,
		anchorAuthCtx?: AuthenticationContext,
	): FilingDependencies {
		const effectiveCtx = anchorAuthCtx ?? ctx;
		const isAnonymous = effectiveCtx.principal.email === Users.ANONYMOUS_USER_EMAIL ||
			effectiveCtx.principal.groups.includes(Groups.ANONYMOUS_GROUP_UUID);

		return {
			repository: this.context.repository,
			storage: this.context.storage,
			bus: this.context.bus,
			mutex: this.#filingMutex,
			tenant: ctx.tenant,
			getNode: (uuid) => this.nodeLookup.get(uuid),
			getReferencedNode: systemRead
				? (uuid) => this.nodeLookup.get(uuid)
				: (uuid) => this.#getReadableNode(effectiveCtx, uuid),
			...(!systemRead
				? {
					canWriteAnchor: (folder: FolderNode) =>
						this.authorizationService.isPrincipalAllowedTo(effectiveCtx, folder, "Write")
							.isRight(),
				}
				: {}),
			...(!systemRead && isAnonymous
				? {
					canWriteDestination: (folder: FolderNode) =>
						this.authorizationService.isPrincipalAllowedTo(effectiveCtx, folder, "Write")
							.isRight(),
				}
				: {}),
			checkChildFilters: (folder, node) => this.#childFiltersSatisfiedBy(folder, node),
			saveSearchContent: (node, body) => this.#saveSearchContent(node, body),
		};
	}

	async #getReadableNode(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, NodeLike>> {
		const nodeOrErr = await this.nodeLookup.get(uuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}
		if (Nodes.isFolder(nodeOrErr.value)) {
			const allowedOrErr = this.authorizationService.isPrincipalAllowedTo(
				ctx,
				nodeOrErr.value,
				"Read",
			);
			if (allowedOrErr.isLeft()) {
				return left(allowedOrErr.value);
			}
		}
		if (nodeOrErr.value.uuid !== Nodes.ROOT_FOLDER_UUID) {
			const parentOrErr = await this.nodeLookup.getFolder(nodeOrErr.value.parent);
			if (parentOrErr.isLeft()) {
				return left(parentOrErr.value);
			}
			const allowedOrErr = this.authorizationService.isPrincipalAllowedTo(
				ctx,
				parentOrErr.value,
				"Read",
			);
			if (allowedOrErr.isLeft()) {
				return left(allowedOrErr.value);
			}
		}
		return right(nodeOrErr.value);
	}

	async #createNodeInRepository(
		ctx: AuthenticationContext,
		metadata: Partial<NodeMetadata>,
		filingOriginalTitle?: string,
	): Promise<Either<AntboxError, NodeLike>> {
		const validationError = this.#validateMetadata(metadata);
		if (validationError) return left(validationError);
		metadata = withoutFulltext(metadata);
		delete metadata.locked;
		delete metadata.lockedBy;
		delete metadata.unlockAuthorizedGroups;
		delete metadata.propertiesExtraction;
		if (ctx.principal.email !== Users.WORKFLOW_INSTANCE_USER_EMAIL) {
			delete metadata.workflowInstanceUuid;
			delete metadata.workflowState;
		}

		const uuid = metadata.uuid ?? UuidGenerator.generate();

		const hierarchyOrErr = await this.aspectHierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			return left(hierarchyOrErr.value);
		}
		const hierarchy = hierarchyOrErr.value;
		const declaredAspects = Array.isArray(metadata.aspects) ? metadata.aspects : [];
		const effectiveLocationsOrErr = declaredAspects.length > 0
			? hierarchy.effectiveLocationsForAspects(declaredAspects)
			: right<string, undefined>(undefined);
		const effectiveLocations = effectiveLocationsOrErr.isRight()
			? effectiveLocationsOrErr.value
			: undefined;

		let parentFolder: FolderNode;
		const parentProvided = Boolean(metadata.parent);

		if (parentProvided) {
			const parentOrErr = await this.nodeLookup.getFolder(metadata.parent!);
			if (parentOrErr.isLeft()) {
				return left(parentOrErr.value);
			}
			parentFolder = parentOrErr.value;
		} else {
			if (effectiveLocationsOrErr.isLeft()) {
				return left(ValidationError.from(new BadRequestError(effectiveLocationsOrErr.value)));
			}
			if (!effectiveLocations) {
				return left(new BadRequestError("Parent is required"));
			}
			if (
				ctx.principal.email === Users.ANONYMOUS_USER_EMAIL ||
				ctx.principal.groups.includes(Groups.ANONYMOUS_GROUP_UUID)
			) {
				return left(new UnauthorizedError());
			}
			parentFolder = createRootFolder();
		}

		const group = metadata.group ?? ctx.principal.groups[0];

		const nodeOrErr = NodeFactory.from({
			...metadata,
			uuid,
			parent: parentFolder.uuid,
			fid: metadata.fid ?? FidGenerator.generate(metadata.title ?? ""),
			owner: metadata.owner ?? ctx.principal.email,
			group: group === Groups.ANONYMOUS_GROUP_UUID ? parentFolder.group : group,
		});

		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		if (parentProvided) {
			const allowedOrErr = this.authorizationService.isPrincipalAllowedTo(
				ctx,
				parentFolder,
				"Write",
			);
			if (allowedOrErr.isLeft()) {
				return left(allowedOrErr.value);
			}
			// When aspect locations will file the node elsewhere, do not block on parentFolder's
			// lock (destination folder lock is checked during filing instead).
			if (!effectiveLocations && parentFolder.locked) {
				return left(
					new BadRequestError("Cannot add nodes to a locked folder. Unlock the folder first."),
				);
			}
		}

		if (Nodes.isFolder(nodeOrErr.value) && hasFulltextFilter(nodeOrErr.value.filters)) {
			return left(new BadRequestError(FULLTEXT_FILTER_ERROR));
		}

		if (
			Nodes.isFolder(nodeOrErr.value) &&
			metadata.extractProperties !== undefined &&
			metadata.extractProperties !== null
		) {
			const normalizedOrErr = normalizeFolderExtractProperties(
				metadata.extractProperties,
				hierarchy,
			);
			if (normalizedOrErr.isLeft()) {
				return left(normalizedOrErr.value);
			}
			const upd = nodeOrErr.value.update({ extractProperties: normalizedOrErr.value });
			if (upd.isLeft()) return left(upd.value);
		}

		if (Nodes.isSmartFolder(nodeOrErr.value)) {
			const sfFilters = nodeOrErr.value.filters;
			const checked = rewriteSearchFilters(
				isNodeFilters2D(sfFilters) ? sfFilters : [sfFilters],
				hierarchy,
			);
			if (checked.isLeft()) {
				return left(new BadRequestError(checked.value));
			}
		}

		if (Nodes.isFolder(nodeOrErr.value) && !metadata.permissions) {
			nodeOrErr.value.update({ permissions: parentFolder.permissions });
		}

		if (effectiveLocations) {
			const precheckOrErr = await precheckDynamicAnchorReadability(
				nodeOrErr.value,
				effectiveLocations,
				hierarchy,
				this.#filingDeps(ctx, false),
			);
			if (precheckOrErr.isLeft()) {
				return left(precheckOrErr.value);
			}
		}

		const aspectValidation = await this.nodeAspectRules.validateAndUpdate(nodeOrErr.value);
		if (aspectValidation.isLeft()) {
			return left(aspectValidation.value);
		}

		if (effectiveLocations) {
			const resolvedOrErr = await resolveFilingTarget(
				nodeOrErr.value,
				filingOriginalTitle ?? nodeOrErr.value.title,
				effectiveLocations,
				hierarchy,
				false,
				this.#filingDeps(ctx, false),
			);
			if (resolvedOrErr.isLeft()) {
				return left(resolvedOrErr.value);
			}

			const resolved = resolvedOrErr.value;
			const destFolder = resolved.folder!;

			const persistFiled = async (): Promise<Either<AntboxError, void>> => {
				if (resolved.hasComputedTitle) {
					const finalTitle = await resolveUniqueTitleInFolder(
						this.context.repository,
						destFolder.uuid,
						resolved.desiredTitle!,
						resolved.titleExtension,
						nodeOrErr.value.uuid,
					);
					const upd = nodeOrErr.value.update({
						parent: destFolder.uuid,
						title: finalTitle,
						fid: FidGenerator.generate(finalTitle),
					});
					if (upd.isLeft()) return left(upd.value);
				} else {
					const upd = nodeOrErr.value.update({ parent: destFolder.uuid });
					if (upd.isLeft()) return left(upd.value);
				}

				if (Nodes.isFolder(nodeOrErr.value) && !metadata.permissions) {
					nodeOrErr.value.update({ permissions: destFolder.permissions });
				}

				return this.context.repository.add(nodeOrErr.value);
			};

			const addOrErr = resolved.hasComputedTitle
				? await this.#filingMutex.run(`${ctx.tenant}:title:${destFolder.uuid}`, persistFiled)
				: await persistFiled();

			if (addOrErr.isLeft()) {
				return left(addOrErr.value);
			}
		} else {
			const filtersSatisfied = await this.#childFiltersSatisfiedBy(
				parentFolder,
				nodeOrErr.value,
			);
			if (filtersSatisfied.isLeft()) {
				return left(
					new BadRequestError(
						`Node does not satisfy parent filters: ${filtersSatisfied.value}`,
					),
				);
			}

			const voidOrErr = await this.context.repository.add(nodeOrErr.value);
			if (voidOrErr.isLeft()) {
				return left(voidOrErr.value);
			}
		}

		await this.#saveSearchContent(nodeOrErr.value, "");

		return right(nodeOrErr.value);
	}

	async create(
		ctx: AuthenticationContext,
		metadata: Partial<NodeMetadata>,
	): Promise<Either<AntboxError, NodeMetadata>> {
		return this.#create(ctx, metadata);
	}

	async #create(
		ctx: AuthenticationContext,
		metadata: Partial<NodeMetadata>,
		filingOriginalTitle?: string,
	): Promise<Either<AntboxError, NodeMetadata>> {
		metadata = { ...metadata };
		delete metadata.size;
		const nodeOrErr = await this.#createNodeInRepository(ctx, metadata, filingOriginalTitle);

		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		if (Nodes.isFolder(nodeOrErr.value)) {
			const mkdirOrErr = await this.context.storage.mkdir(nodeOrErr.value.uuid, {
				title: nodeOrErr.value.title,
				parent: nodeOrErr.value.parent,
			});
			if (mkdirOrErr.isLeft()) {
				await this.context.repository.delete(nodeOrErr.value.uuid);
				return left(mkdirOrErr.value);
			}
		}

		// Publish NodeCreatedEvent
		const evt = new NodeCreatedEvent(
			ctx.principal.email,
			ctx.tenant,
			nodeOrErr.value.metadata,
			actorGroupsOf(ctx),
		);
		this.context.bus.publish(evt);

		return right(nodeOrErr.value.metadata);
	}

	async createFile(
		ctx: AuthenticationContext,
		file: File,
		metadata: Partial<NodeMetadata>,
	): Promise<Either<AntboxError, NodeMetadata>> {
		return this.#withStorageLimitLock(() => this.#createFile(ctx, file, metadata));
	}

	async #createFile(
		ctx: AuthenticationContext,
		file: File,
		metadata: Partial<NodeMetadata>,
		filingOriginalTitle?: string,
	): Promise<Either<AntboxError, NodeMetadata>> {
		const validationError = this.#validateMetadata(metadata);
		if (validationError) return left(validationError);
		const uploadedType = fileMimetype(file);
		const fileType = uploadedType === "text/javascript" ? "application/javascript" : uploadedType;
		const requestedType = metadata.mimetype === "text/javascript"
			? "application/javascript"
			: metadata.mimetype;

		const fileMetadata = {
			...metadata,
			title: metadata.title ?? file.name,
			fid: metadata.fid ?? FidGenerator.generate(metadata.title ?? file.name),
			mimetype: fileType || requestedType,
			size: file.size,
		};

		if (fileMetadata.mimetype?.startsWith("application/vnd.antbox")) {
			return left(new BadRequestError("File uploads cannot use reserved node mimetypes"));
		}

		const limitsOrErr = await this.context.tenantLimitsGuard?.ensureCanCreateFile(file.size) ??
			right(undefined);
		if (limitsOrErr.isLeft()) {
			return left(limitsOrErr.value);
		}

		const nodeOrErr = await this.#createNodeInRepository(ctx, fileMetadata, filingOriginalTitle);

		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		const voidOrErr = await this.context.storage.write(nodeOrErr.value.uuid, file, {
			title: nodeOrErr.value.title,
			parent: nodeOrErr.value.parent,
			mimetype: nodeOrErr.value.mimetype,
		});
		if (voidOrErr.isLeft()) {
			await this.context.repository.delete(nodeOrErr.value.uuid);
			return left(voidOrErr.value);
		}

		if (this.context.storage.provideCDN()) {
			const cdnUrl = this.context.storage.getCDNUrl(nodeOrErr.value.uuid);
			if (cdnUrl) {
				nodeOrErr.value.update({ cdnUrl });
				await this.context.repository.update(nodeOrErr.value);
				await this.#saveSearchContent(nodeOrErr.value, "");
			}
		}

		// Publish NodeCreatedEvent
		const evt = new NodeCreatedEvent(
			ctx.principal.email,
			ctx.tenant,
			nodeOrErr.value.metadata,
			actorGroupsOf(ctx),
		);
		this.context.bus.publish(evt);

		return right(nodeOrErr.value.metadata);
	}

	async delete(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, void>> {
		const nodeOrErr = await this.nodeLookup.getStored(uuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		// Collect the complete subtree once, validate workflow/permission/lock on every node
		// before deleting anything, then check referential integrity over the whole subtree.
		const subtree = await this.#collectDeleteSubtree(nodeOrErr.value);
		const preCheckOrErr = await this.#validateDeleteSubtree(ctx, subtree);
		if (preCheckOrErr.isLeft()) {
			return left(preCheckOrErr.value);
		}

		const folderReadCache = new Map<string, Promise<boolean>>();
		const canReadNode = (node: NodeLike): Promise<boolean> => {
			if (!folderReadCache.has(node.parent)) {
				folderReadCache.set(
					node.parent,
					this.nodeLookup.getFolder(node.parent).then((folderOrErr) =>
						folderOrErr.isRight() &&
						this.authorizationService.isPrincipalAllowedTo(ctx, folderOrErr.value, "Read")
							.isRight()
					),
				);
			}
			return folderReadCache.get(node.parent)!;
		};

		const unsetPlanOrErr: Either<AntboxError, NodeUnsetPlan[]> = await prepareDeleteReferences(
			subtree.allNodes,
			this.context.configRepo,
			this.context.repository,
			canReadNode,
		);
		if (unsetPlanOrErr.isLeft()) {
			return left(unsetPlanOrErr.value);
		}

		const deletedNodes: NodeLike[] = [];
		const deleteOrErr = await this.#deleteSubtree(ctx, subtree.root, deletedNodes);
		if (deleteOrErr.isLeft()) {
			if (deletedNodes.length > 0 && unsetPlanOrErr.value.length > 0) {
				const partialPlans = filterUnsetPlansForDeletedNodes(
					unsetPlanOrErr.value,
					deletedNodes,
				);
				if (partialPlans.length > 0) {
					Logger.error(
						`Subtree delete failed mid-way after deleting ${deletedNodes.length} node(s): ${deleteOrErr.value.message}; applying ${partialPlans.length} unset cleanup plan(s)`,
					);
					await applyUnsetReferences(
						partialPlans,
						this.context.repository,
						this.context.bus,
						ctx.tenant,
					);
				}
			}
			return left(deleteOrErr.value);
		}

		if (unsetPlanOrErr.value.length > 0) {
			await applyUnsetReferences(
				unsetPlanOrErr.value,
				this.context.repository,
				this.context.bus,
				ctx.tenant,
			);
		}

		return right(undefined);
	}

	async #collectDeleteSubtree(
		rootNode: NodeLike,
	): Promise<{ root: DeleteSubtreeNode; allNodes: NodeLike[] }> {
		const allNodes: NodeLike[] = [];
		const build = async (node: NodeLike): Promise<DeleteSubtreeNode> => {
			allNodes.push(node);
			if (!Nodes.isFolder(node)) {
				return { node, children: [] };
			}
			const rawChildren = await this.nodeLookup.listChildren(node.uuid);
			const children: DeleteSubtreeNode[] = [];
			for (const child of rawChildren) {
				children.push(await build(child));
			}
			return { node, children };
		};
		const root = await build(rootNode);
		return { root, allNodes };
	}

	async #validateDeleteSubtree(
		ctx: AuthenticationContext,
		subtree: { root: DeleteSubtreeNode; allNodes: NodeLike[] },
	): Promise<Either<AntboxError, void>> {
		const foldersByUuid = new Map<string, FolderNode>();
		for (const node of subtree.allNodes) {
			if (Nodes.isFolder(node)) {
				foldersByUuid.set(node.uuid, node);
			}
		}

		for (const node of subtree.allNodes) {
			if (node.metadata.workflowInstanceUuid) {
				return left(
					new BadRequestError(
						"Cannot delete node involved in a workflow instance. Cancel or complete the workflow first.",
					),
				);
			}

			const parentFolder = foldersByUuid.get(node.parent);
			const parentOrErr: Either<NodeNotFoundError, FolderNode> = parentFolder
				? right(parentFolder)
				: await this.nodeLookup.getFolder(node.parent);
			if (parentOrErr.isLeft()) {
				return left(
					new UnknownError(`Parent folder not found for node uuid='${node.uuid}'`),
				);
			}

			const allowedOrErr = this.authorizationService.isPrincipalAllowedTo(
				ctx,
				parentOrErr.value,
				"Write",
			);
			if (allowedOrErr.isLeft()) {
				return left(allowedOrErr.value);
			}

			const lockCheckOrErr = this.nodeLocking.checkModification(ctx, node);
			if (lockCheckOrErr.isLeft()) {
				return left(lockCheckOrErr.value);
			}
		}

		return right(undefined);
	}

	async #deleteSubtree(
		ctx: AuthenticationContext,
		entry: DeleteSubtreeNode,
		deletedNodes: NodeLike[],
	): Promise<Either<AntboxError, void>> {
		const { node, children } = entry;
		const uuid = node.uuid;

		if (Nodes.isFileLike(node)) {
			const voidOrErr = await this.context.storage.delete(uuid);
			if (voidOrErr.isLeft() && !this.#isStorageNotFound(voidOrErr.value)) {
				return left(voidOrErr.value);
			}
		}

		if (!Nodes.isFolder(node)) {
			const v = await this.context.repository.delete(uuid);
			if (v.isRight()) {
				deletedNodes.push(node);
				this.context.bus.publish(
					new NodeDeletedEvent(ctx.principal.email, ctx.tenant, node.metadata),
				);
			}
			return v;
		}

		for (const child of children) {
			try {
				const childDeleteOrErr = await this.#deleteSubtree(ctx, child, deletedNodes);
				if (childDeleteOrErr.isLeft()) {
					return left(childDeleteOrErr.value);
				}
			} catch (error) {
				return left(
					new UnknownError(
						`Error deleting child ${child.node.uuid}: ${(error as Error).message}`,
					),
				);
			}
		}

		const storageDeleteOrErr = await this.context.storage.rmdir(uuid);
		if (storageDeleteOrErr.isLeft() && !this.#isStorageNotFound(storageDeleteOrErr.value)) {
			return left(storageDeleteOrErr.value);
		}

		const v = await this.context.repository.delete(uuid);
		if (v.isRight()) {
			deletedNodes.push(node);
			this.context.bus.publish(
				new NodeDeletedEvent(ctx.principal.email, ctx.tenant, node.metadata),
			);
		}

		return v;
	}

	#isStorageNotFound(error: unknown): boolean {
		return error instanceof NodeNotFoundError || error instanceof NodeFileNotFoundError;
	}

	async duplicate(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, NodeMetadata>> {
		return this.#copyNode(ctx, uuid);
	}

	async #copyNode(
		ctx: AuthenticationContext,
		uuid: string,
		parent?: string,
		title?: string,
	): Promise<Either<AntboxError, NodeMetadata>> {
		const nodeOrErr = await this.get(ctx, uuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		const node = nodeOrErr.value;
		if (Nodes.isFolder(node)) {
			return left(new BadRequestError("Cannot copy folder"));
		}

		const metadata = {
			...node,
			uuid: UuidGenerator.generate(),
			title: title ?? `${node.title} 2`,
			parent: parent ?? node.parent,
		};
		delete (metadata as Partial<NodeMetadata>).fid;

		if (!Nodes.isFileLike(node)) {
			return this.#create(ctx, metadata, node.title);
		}

		const fileOrErr = await this.export(ctx, node.uuid);
		if (fileOrErr.isLeft()) {
			return left(fileOrErr.value);
		}

		return this.#withStorageLimitLock(() =>
			this.#createFile(ctx, fileOrErr.value, metadata, node.title)
		);
	}

	async export(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<NodeNotFoundError, File>> {
		const nodeOrErr = await this.nodeLookup.getStored(uuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		const parentOrErr = await this.nodeLookup.getFolder(
			nodeOrErr.value.parent,
		);
		if (parentOrErr.isLeft()) {
			return left(
				new UnknownError(`Parent folder not found for node uuid='${uuid}'`),
			);
		}

		const allowedOrErr = this.authorizationService.isPrincipalAllowedTo(
			ctx,
			parentOrErr.value,
			"Export",
		);
		if (allowedOrErr.isLeft()) {
			return left(allowedOrErr.value);
		}

		const fileOrErr = await this.context.storage.read(nodeOrErr.value.uuid);
		if (fileOrErr.isLeft()) {
			return left(fileOrErr.value);
		}

		const type = this.#mapAntboxMimetypes(nodeOrErr.value.mimetype);
		return right(
			new File([fileOrErr.value], nodeOrErr.value.title, { type }),
		);
	}

	/** Exports up to 100 readable/exportable files as a ZIP, without persisting the archive. */
	exportAll(
		ctx: AuthenticationContext,
		uuids: string[],
	): Promise<Either<AntboxError, File>> {
		return exportAllFiles(uuids, {
			prepareFile: (uuid) => this.#prepareFileExport(ctx, uuid),
			readFile: async (uuid) => {
				// Recheck Read, type, and Export when reading, in case metadata changed after preflight.
				const node = await this.#prepareFileExport(ctx, uuid);
				if (node.isLeft()) return left(node.value);
				return this.export(ctx, node.value.uuid);
			},
		});
	}

	async #prepareFileExport(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, NodeMetadata>> {
		const node = await this.get(ctx, uuid);
		if (node.isLeft()) return left(node.value);
		if (!Nodes.isFile(node.value)) {
			return left(new BadRequestError(`Node '${uuid}' is not a file`));
		}
		const allowed = await this.#ensureCanExport(ctx, node.value);
		return allowed.isLeft() ? left(allowed.value) : right(node.value);
	}

	async #ensureCanExport(
		ctx: AuthenticationContext,
		node: NodeMetadata,
	): Promise<Either<AntboxError, unknown>> {
		const parent = await this.nodeLookup.getFolder(node.parent);
		if (parent.isLeft()) {
			return left(new UnknownError(`Parent folder not found for node uuid='${node.uuid}'`));
		}
		return this.authorizationService.isPrincipalAllowedTo(ctx, parent.value, "Export");
	}

	/**
	 * Returns the markdown stored for a file, without its frontmatter.
	 *
	 * The text is extracted from the file, so this follows the export rules: Read, file type,
	 * and Export on the parent. Permissions are checked first, so a principal without Export
	 * cannot learn whether content exists. Only metadata is read, never the file in storage.
	 */
	async getContentMd(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, string>> {
		const node = await this.get(ctx, uuid);
		if (node.isLeft()) return left(node.value);

		const noContent = new NotFoundError(`Node '${uuid}' has no markdown content`);
		if (!Nodes.isFile(node.value)) return left(noContent);

		const allowed = await this.#ensureCanExport(ctx, node.value);
		if (allowed.isLeft()) return left(allowed.value);

		const contents = await this.context.repository.getContents([node.value.uuid]);
		if (contents.isLeft()) return left(contents.value);

		const body = embeddingMarkdownBody(contents.value[node.value.uuid] ?? "");
		return body ? right(body) : left(noContent);
	}

	async evaluate(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, NodeMetadata[]>> {
		const nodeOrErr = await this.nodeLookup.get(uuid);
		if (nodeOrErr.isLeft()) {
			return left(new SmartFolderNodeNotFoundError(uuid));
		}

		if (!Nodes.isSmartFolder(nodeOrErr.value)) {
			return left(new SmartFolderNodeNotFoundError(uuid));
		}

		const node: SmartFolderNode = nodeOrErr.value;
		const evaluationOrErr = await this.findService.find(
			ctx,
			node.filters,
			Number.MAX_SAFE_INTEGER,
			1,
			{ lenient: true },
		);
		if (evaluationOrErr.isLeft()) {
			if (evaluationOrErr.value instanceof BadRequestError) {
				return left(evaluationOrErr.value);
			}
			return left(
				new UnknownError(
					`Error evaluating smart folder uuid='${uuid}:: ${evaluationOrErr.value}`,
				),
			);
		}

		return right(evaluationOrErr.value.nodes.map((n) => n.metadata));
	}

	/**
	 * Finds nodes based on filters, with support for semantic search and permission checks.
	 * This method delegates to the FindService for all finding logic.
	 *
	 * @param ctx - Authentication context for permission checks
	 * @param filters - NodeFilters (structured) or string (for parsing/content search)
	 * @param pageSize - Number of results per page (default: 20)
	 * @param pageToken - Page number for pagination (default: 1)
	 * @returns Either an error or the filtered node results with pagination info.
	 *          When semantic search is used (filters starting with "?"), the result
	 *          includes a `scores` map of UUID to relevance score (0-1).
	 */
	async find(
		ctx: AuthenticationContext,
		filters: NodeFilters | string,
		pageSize = 20,
		pageToken = 1,
	): Promise<
		Either<
			AntboxError,
			NodeFilterResult & { scores?: Record<string, number> }
		>
	> {
		return this.findService.find(ctx, filters, pageSize, pageToken);
	}

	/** Counts nodes matching `filters` that `ctx` can read, without loading them. */
	async count(
		ctx: AuthenticationContext,
		filters: NodeFilters,
		hierarchy?: AspectHierarchySnapshot,
	): Promise<Either<AntboxError, number>> {
		return this.findService.count(ctx, filters, hierarchy);
	}

	/** True when the tenant can embed queries and store vectors. */
	supportsSemanticSearch(): boolean {
		return this.findService.supportsSemanticSearch();
	}

	/** Readable documents closest in meaning to the text, with their indexed content. */
	semanticDocuments(
		ctx: AuthenticationContext,
		text: string,
		topK: number,
	): Promise<Either<AntboxError, RagDocument[]>> {
		return this.findService.semanticDocuments(ctx, text, topK);
	}

	/**
	 * Readable nodes matching filters and/or a query, with their stored text, in one call.
	 * See FindService.findDocuments.
	 */
	findDocuments(
		ctx: AuthenticationContext,
		options: FindDocumentsOptions,
	): Promise<Either<AntboxError, FindDocumentsResult>> {
		return this.findService.findDocuments(ctx, options);
	}

	/**
	 * Stored markdown (full frontmatter plus the extracted text, if any) of the given nodes the
	 * principal can read. Every node has markdown once it is created or migrated.
	 */
	async getContents(
		ctx: AuthenticationContext,
		uuids: string[],
	): Promise<Either<AntboxError, Record<string, string>>> {
		const uniqueUuids = [...new Set(uuids)];
		const accessibleNodeResults = await Promise.all(
			uniqueUuids.map((uuid) => this.get(ctx, uuid)),
		);

		const permittedUuids = accessibleNodeResults
			.filter((nodeOrErr) => nodeOrErr.isRight())
			.map((nodeOrErr) => nodeOrErr.value.uuid);

		return this.context.repository.getContents(permittedUuids);
	}

	async get(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<NodeNotFoundError, NodeMetadata>> {
		const nodeOrErr = await this.nodeLookup.get(uuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		if (Nodes.isFolder(nodeOrErr.value)) {
			const allowedOrErr = this.authorizationService.isPrincipalAllowedTo(
				ctx,
				nodeOrErr.value,
				"Read",
			);
			if (allowedOrErr.isLeft()) {
				return left(allowedOrErr.value);
			}
		}

		const parentOrErr = await this.nodeLookup.getFolder(
			nodeOrErr.value.parent,
		);
		if (parentOrErr.isLeft()) {
			return left(
				new UnknownError(
					`Parent folder uuid='${nodeOrErr.value.parent}' not found for node uuid='${uuid}' `,
				),
			);
		}

		const allowedOrErr = this.authorizationService.isPrincipalAllowedTo(
			ctx,
			parentOrErr.value,
			"Read",
		);
		if (allowedOrErr.isLeft()) {
			return left(allowedOrErr.value);
		}

		return right(nodeOrErr.value.metadata);
	}

	async list(
		ctx: AuthenticationContext,
		parent = Nodes.ROOT_FOLDER_UUID,
	): Promise<Either<AntboxError, NodeMetadata[]>> {
		const [parentOrErr, nodeOrErr] = await Promise.all([
			this.nodeLookup.getFolder(parent),
			this.nodeLookup.getStored(parent),
		]);

		if (
			parentOrErr.isLeft() && nodeOrErr.isRight() &&
			Nodes.isSmartFolder(nodeOrErr.value)
		) {
			return this.evaluate(ctx, parent);
		}

		if (parentOrErr.isLeft()) {
			return left(parentOrErr.value);
		}

		const allowedOrErr = this.authorizationService.isPrincipalAllowedTo(
			ctx,
			parentOrErr.value,
			"Read",
		);
		if (allowedOrErr.isLeft()) {
			return left(allowedOrErr.value);
		}

		const nodesOrErr = await this.find(
			ctx,
			[["parent", "==", parentOrErr.value.uuid]],
			Number.MAX_SAFE_INTEGER,
			1,
		);

		if (nodesOrErr.isLeft()) {
			return left(nodesOrErr.value);
		}

		const nodes = nodesOrErr.value.nodes;

		nodes.sort((a, b) => {
			if (Nodes.isFolderLike(a) && Nodes.isFolderLike(b)) {
				return a.title.localeCompare(b.title);
			}

			if (Nodes.isFolderLike(a)) {
				return -1;
			}

			if (Nodes.isFolderLike(b)) {
				return 1;
			}

			return a.title.localeCompare(b.title);
		});

		return right(nodes.map((n) => n.metadata));
	}

	async breadcrumbs(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, Array<{ uuid: string; title: string }>>> {
		const nodeOrErr = await this.get(ctx, uuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		const breadcrumbs: Array<{ uuid: string; title: string }> = [{
			uuid: nodeOrErr.value.uuid,
			title: nodeOrErr.value.title,
		}];

		let currentUuid = nodeOrErr.value.parent;

		// Traverse up the folder hierarchy
		while (currentUuid && currentUuid !== Nodes.ROOT_FOLDER_UUID) {
			const currentNodeOrErr = await this.get(ctx, currentUuid);

			if (currentNodeOrErr.isLeft()) {
				return left(currentNodeOrErr.value);
			}

			const currentNode = currentNodeOrErr.value;
			breadcrumbs.unshift({
				uuid: currentNode.uuid,
				title: currentNode.title,
			});

			currentUuid = currentNode.parent;
		}

		if (breadcrumbs[0].uuid !== Nodes.ROOT_FOLDER_UUID) {
			breadcrumbs.unshift({
				uuid: Nodes.ROOT_FOLDER_UUID,
				title: "Root",
			});
		}

		return right(breadcrumbs);
	}

	async update(
		ctx: AuthenticationContext,
		uuid: string,
		metadata: Partial<NodeMetadata>,
		options: NodeUpdateOptions = {},
	): Promise<Either<NodeNotFoundError, void>> {
		metadata = { ...metadata };
		delete metadata.size;
		return this.#updateNode(ctx, uuid, metadata, options);
	}

	async #updateNode(
		ctx: AuthenticationContext,
		uuid: string,
		metadata: Partial<NodeMetadata>,
		options: NodeUpdateOptions = {},
		file?: File,
	): Promise<Either<NodeNotFoundError, void>> {
		const validationError = this.#validateMetadata(metadata);
		if (validationError) return left(validationError);
		let nodeOrErr = await this.nodeLookup.get(uuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		const currentNode = nodeOrErr.value;
		const currentMetadata = currentNode.metadata;

		// Get current parent for permission check
		const currentParentOrErr = await this.nodeLookup.getFolder(
			nodeOrErr.value.parent,
		);

		if (currentParentOrErr.isLeft()) {
			return left(
				new UnknownError(`Parent folder not found for node uuid='${uuid}'`),
			);
		}

		if (Nodes.isFolder(nodeOrErr.value) && metadata.permissions != null) {
			const aclAllowedOrErr = this.authorizationService.isPrincipalAllowedTo(
				ctx,
				nodeOrErr.value,
				"Write",
			);
			if (aclAllowedOrErr.isLeft()) {
				return left(aclAllowedOrErr.value);
			}
		}
		const modifiableOrErr = this.#checkModifiable(ctx, nodeOrErr.value, currentParentOrErr.value);
		if (modifiableOrErr.isLeft()) {
			return left(modifiableOrErr.value);
		}

		if (
			Nodes.isFolder(nodeOrErr.value) && metadata.group !== undefined &&
			metadata.group !== currentMetadata.group
		) {
			if (
				ctx.principal.email !== Users.ROOT_USER_EMAIL &&
				!ctx.principal.groups.includes(Groups.ADMINS_GROUP_UUID)
			) {
				return left(new ForbiddenError("Only root or admins can change a folder group"));
			}

			const groupOrErr = z.string().min(1).safeParse(metadata.group);
			if (!groupOrErr.success) {
				return left(new BadRequestError("group must be a non-empty string"));
			}
			const group = await new GroupsService(this.context.configRepo).getGroup(
				ctx,
				groupOrErr.data,
			);
			if (group.isLeft()) {
				return left(group.value);
			}
		}

		// Validate a detached candidate so a rejected change cannot mutate a live repository object.
		const candidate = NodeFactory.from<NodeLike>(nodeOrErr.value.metadata);
		if (candidate.isLeft()) {
			return left(candidate.value);
		}
		nodeOrErr = candidate;

		let safeMetadata: Partial<NodeMetadata> = withoutFulltext(metadata);
		delete safeMetadata.locked;
		delete safeMetadata.lockedBy;
		delete safeMetadata.unlockAuthorizedGroups;
		if (!options.allowSystemPropertiesExtraction) {
			delete safeMetadata.propertiesExtraction;
		}
		if (safeMetadata.parent != null && safeMetadata.parent !== currentMetadata.parent) {
			const parent = await this.nodeLookup.getFolder(safeMetadata.parent);
			if (parent.isLeft()) {
				return left(new BadRequestError(`Parent folder not found: ${safeMetadata.parent}`));
			}
			safeMetadata.parent = parent.value.uuid;
		}

		// Merge properties to avoid accidentally dropping unspecified properties
		if (safeMetadata.properties && Nodes.hasAspects(nodeOrErr.value)) {
			const currentProperties = (nodeOrErr.value as AspectableNode).properties || {};
			safeMetadata = {
				...safeMetadata,
				properties: { ...currentProperties, ...safeMetadata.properties },
			};
		}

		safeMetadata = await this.nodeAspectRules.filterReadonly(nodeOrErr.value, safeMetadata);

		if (ctx.principal.email !== Users.WORKFLOW_INSTANCE_USER_EMAIL) {
			delete safeMetadata.workflowInstanceUuid;
			delete safeMetadata.workflowState;
		}

		const voidOrErr = nodeOrErr.value.update(safeMetadata);
		if (voidOrErr.isLeft()) {
			return left(voidOrErr.value);
		}

		const hierarchyOrErr = await this.aspectHierarchy.get();
		if (hierarchyOrErr.isLeft()) {
			return left(hierarchyOrErr.value);
		}
		const hierarchy = hierarchyOrErr.value;

		const nextAspectsPre = Nodes.hasAspects(nodeOrErr.value)
			? (nodeOrErr.value.aspects ?? [])
			: [];
		const preLocationsOrErr = nextAspectsPre.length > 0
			? hierarchy.effectiveLocationsForAspects(nextAspectsPre)
			: right(undefined);
		if (preLocationsOrErr.isRight() && preLocationsOrErr.value) {
			const precheckOrErr = await precheckDynamicAnchorReadability(
				nodeOrErr.value,
				preLocationsOrErr.value,
				hierarchy,
				{
					...this.#filingDeps(ctx, false, options.anchorAuthCtx),
					previousNode: currentNode,
				},
			);
			if (precheckOrErr.isLeft()) {
				return left(precheckOrErr.value);
			}
		}

		const aspectValidation = await this.nodeAspectRules.validateAndUpdate(nodeOrErr.value);
		if (aspectValidation.isLeft()) {
			return left(aspectValidation.value);
		}

		if (
			Nodes.isFolder(nodeOrErr.value) &&
			metadata.extractProperties !== undefined &&
			metadata.extractProperties !== null
		) {
			const normalizedOrErr = normalizeFolderExtractProperties(
				metadata.extractProperties,
				hierarchy,
				currentMetadata.extractProperties,
			);
			if (normalizedOrErr.isLeft()) {
				return left(normalizedOrErr.value);
			}
			const upd = nodeOrErr.value.update({ extractProperties: normalizedOrErr.value });
			if (upd.isLeft()) return left(upd.value);
			safeMetadata = { ...safeMetadata, extractProperties: normalizedOrErr.value };
		}

		if (Nodes.isSmartFolder(nodeOrErr.value) && metadata.filters !== undefined) {
			const sfFilters = nodeOrErr.value.filters;
			const checked = rewriteSearchFilters(
				isNodeFilters2D(sfFilters) ? sfFilters : [sfFilters],
				hierarchy,
			);
			if (checked.isLeft()) {
				return left(new BadRequestError(checked.value));
			}
		}

		const nextAspects = Nodes.hasAspects(nodeOrErr.value) ? (nodeOrErr.value.aspects ?? []) : [];
		const effectiveLocationsOrErr = nextAspects.length > 0
			? hierarchy.effectiveLocationsForAspects(nextAspects)
			: right(undefined);
		const effectiveLocations = effectiveLocationsOrErr.isRight()
			? effectiveLocationsOrErr.value
			: undefined;

		let filedByAspect = false;
		let filedDestFolder: FolderNode | undefined;
		let filedDesiredTitle: string | undefined;
		let filedTitleExtension = "";

		if (effectiveLocations) {
			if (safeMetadata.parent != null && safeMetadata.parent !== currentMetadata.parent) {
				return left(
					new BadRequestError(
						`Location of '${currentMetadata.title}' is set by aspect '${effectiveLocations.aspectUuid}'`,
					),
				);
			}

			const resolvedOrErr = await resolveFilingTarget(
				nodeOrErr.value,
				nodeOrErr.value.title,
				effectiveLocations,
				hierarchy,
				false,
				{
					...this.#filingDeps(ctx, false, options.anchorAuthCtx),
					previousNode: currentNode,
				},
			);
			if (resolvedOrErr.isLeft()) {
				return left(resolvedOrErr.value);
			}

			filedByAspect = true;
			filedDestFolder = resolvedOrErr.value.folder!;
			if (Nodes.isFolder(nodeOrErr.value)) {
				const cycleOrErr = await wouldCreateFolderCycle(
					nodeOrErr.value.uuid,
					filedDestFolder.uuid,
					(id) => this.nodeLookup.get(id),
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
			if (resolvedOrErr.value.hasComputedTitle) {
				filedDesiredTitle = resolvedOrErr.value.desiredTitle!;
				filedTitleExtension = resolvedOrErr.value.titleExtension;
			} else {
				const upd = nodeOrErr.value.update({ parent: filedDestFolder.uuid });
				if (upd.isLeft()) return left(upd.value);
				safeMetadata = { ...safeMetadata, parent: filedDestFolder.uuid };
			}
		}

		const finishUpdate = async (): Promise<Either<NodeNotFoundError, void>> => {
			if (filedByAspect && filedDestFolder && filedDesiredTitle !== undefined) {
				const finalTitle = await resolveUniqueTitleInFolder(
					this.context.repository,
					filedDestFolder.uuid,
					filedDesiredTitle,
					filedTitleExtension,
					nodeOrErr.value.uuid,
				);
				const nextFid = FidGenerator.generate(finalTitle);
				const upd = nodeOrErr.value.update({
					parent: filedDestFolder.uuid,
					title: finalTitle,
					fid: nextFid,
				});
				if (upd.isLeft()) return left(upd.value);
				safeMetadata = {
					...safeMetadata,
					parent: filedDestFolder.uuid,
					title: finalTitle,
					fid: nextFid,
				};
			}

			// Compare persisted values after aspect normalization, not transient null tombstones.
			const changesOrErr = calculateNodeUpdateChanges(
				currentMetadata,
				safeMetadata,
				nodeOrErr.value.metadata,
			);
			if (changesOrErr.isLeft()) {
				return left(changesOrErr.value);
			}
			const updateChanges = changesOrErr.value;
			const hasChangedValues = Object.keys(updateChanges.changed.newValues).length > 0;
			if (!hasChangedValues && !options.forceEvent) {
				return right(undefined);
			}
			const eventValues = hasChangedValues ? updateChanges.changed : updateChanges.requested;

			// Get the actual parent (which might be different if parent was updated)
			const actualParentOrErr = await this.nodeLookup.getFolder(
				nodeOrErr.value.parent,
			);
			if (actualParentOrErr.isLeft()) {
				return left(
					new BadRequestError(`Parent folder not found: ${nodeOrErr.value.parent}`),
				);
			}

			if (actualParentOrErr.value.uuid !== currentParentOrErr.value.uuid) {
				if (!filedByAspect) {
					const moveAllowed = this.authorizationService.isPrincipalAllowedTo(
						ctx,
						actualParentOrErr.value,
						"Write",
					);
					if (moveAllowed.isLeft()) return left(moveAllowed.value);
					if (actualParentOrErr.value.locked) {
						return left(
							new BadRequestError(
								"Cannot move nodes into a locked folder. Unlock the folder first.",
							),
						);
					}
				}

				if (Nodes.isFolder(nodeOrErr.value)) {
					const cycleOrErr = await wouldCreateFolderCycle(
						nodeOrErr.value.uuid,
						actualParentOrErr.value.uuid,
						(u) => this.nodeLookup.get(u),
					);
					if (cycleOrErr.isLeft()) return left(cycleOrErr.value);
					if (cycleOrErr.value) {
						return left(
							new BadRequestError("Cannot move a folder into itself or its descendants"),
						);
					}
				}
			}

			if (!filedByAspect) {
				const filtersSatisfied = (await this.#childFiltersSatisfiedBy(
					actualParentOrErr.value,
					nodeOrErr.value,
				)).isRight();
				if (!filtersSatisfied) {
					return left(new BadRequestError("Node does not satisfy parent filters"));
				}
			}

			// If updating a folder's filters, validate all existing children against new filters
			if (Nodes.isFolder(nodeOrErr.value) && metadata.filters !== undefined) {
				// Folder filters are checked against each child in memory, where fulltext is unavailable.
				if (hasFulltextFilter(nodeOrErr.value.filters)) {
					return left(new BadRequestError(FULLTEXT_FILTER_ERROR));
				}
				const folder = nodeOrErr.value;
				const children = await this.nodeLookup.listChildren(folder.uuid);

				for (const child of children) {
					const childFiltersSatisfied = (await this.#childFiltersSatisfiedBy(folder, child))
						.isRight();
					if (!childFiltersSatisfied) {
						return left(
							new BadRequestError(
								"Updated filters would make existing child node invalid",
							),
						);
					}
				}
			}

			if (file) {
				const writeOrErr = await this.context.storage.write(nodeOrErr.value.uuid, file, {
					title: nodeOrErr.value.title,
					parent: nodeOrErr.value.parent,
					mimetype: nodeOrErr.value.mimetype,
				});
				if (writeOrErr.isLeft()) return left(writeOrErr.value);
			}

			const updateResult = await this.context.repository.update(nodeOrErr.value);

			if (updateResult.isRight()) {
				// The stored body belongs to the old file; text extraction stores the new one.
				await this.#saveSearchContent(nodeOrErr.value, file ? "" : undefined);

				// Create NodeUpdateChanges with old and new values
				const changes: NodeUpdateChanges = {
					uuid: nodeOrErr.value.uuid,
					mimetype: nodeOrErr.value.mimetype,
					oldValues: eventValues.oldValues,
					newValues: eventValues.newValues,
				};

				// Publish NodeUpdatedEvent
				const evt = new NodeUpdatedEvent(
					ctx.principal.email,
					ctx.tenant,
					changes,
					actorGroupsOf(ctx),
				);
				this.context.bus.publish(evt);
			}

			return updateResult;
		};

		return filedByAspect && filedDestFolder && filedDesiredTitle !== undefined
			? this.#filingMutex.run(`${ctx.tenant}:title:${filedDestFolder.uuid}`, finishUpdate)
			: finishUpdate();
	}

	async updateFile(
		ctx: AuthenticationContext,
		uuid: string,
		file: File,
	): Promise<Either<NodeNotFoundError, void>> {
		return this.#withStorageLimitLock(() => this.#updateFile(ctx, uuid, file));
	}

	async #updateFile(
		ctx: AuthenticationContext,
		uuid: string,
		file: File,
	): Promise<Either<NodeNotFoundError, void>> {
		const nodeOrErr = await this.nodeLookup.get(uuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}

		if (!Nodes.isFileLike(nodeOrErr.value)) {
			return left(new NodeNotFoundError(uuid));
		}

		const mappedMimetype = this.#mapAntboxMimetypes(nodeOrErr.value.mimetype);
		const uploadedType = fileMimetype(file);
		const fileType = uploadedType === "text/javascript" ? "application/javascript" : uploadedType;
		if (mappedMimetype !== fileType) {
			return left(
				new BadRequestError(
					`Mimetype mismatch ${mappedMimetype} vs ${uploadedType}`,
				),
			);
		}

		const limitsOrErr = await this.context.tenantLimitsGuard?.ensureCanUpdateFile(
			nodeOrErr.value.size ?? 0,
			file.size,
		) ?? right(undefined);
		if (limitsOrErr.isLeft()) {
			return left(limitsOrErr.value);
		}

		const updateMetadata: Partial<NodeMetadata> = { size: file.size };

		if (this.context.storage.provideCDN()) {
			const cdnUrl = this.context.storage.getCDNUrl(nodeOrErr.value.uuid);
			if (cdnUrl) {
				updateMetadata.cdnUrl = cdnUrl;
			}
		}

		return this.#updateNode(
			ctx,
			nodeOrErr.value.uuid,
			updateMetadata,
			{ forceEvent: true },
			file,
		);
	}

	#validateMetadata(metadata: Partial<NodeMetadata>): ValidationError | undefined {
		const result = NodeMetadataInputSchema.safeParse(metadata);
		return result.success
			? undefined
			: ValidationError.from(...result.error.issues.map(toPropertyError("NodeMetadata")));
	}

	#withStorageLimitLock<T>(operation: () => Promise<T>): Promise<T> {
		const guard = this.context.tenantLimitsGuard;
		if (!guard || guard.storageLimitEnabled === false) return operation();
		// Keep the quota read, current file-size read, and persistence in one tenant-local turn.
		const result = this.#storageWrites.then(operation);
		this.#storageWrites = result.then(() => undefined, () => undefined);
		return result;
	}

	async lock(
		ctx: AuthenticationContext,
		uuid: string,
		unlockAuthorizedGroups: string[] = [],
	): Promise<Either<AntboxError, void>> {
		return this.nodeLocking.lock(ctx, uuid, unlockAuthorizedGroups);
	}

	async unlock(
		ctx: AuthenticationContext,
		uuid: string,
	): Promise<Either<AntboxError, void>> {
		return this.nodeLocking.unlock(ctx, uuid);
	}

	/**
	 * Stores searches for nodes created before full-text search: the searchable metadata, and the
	 * markdown rebuilt from the current metadata and the body already stored, which also becomes
	 * the searchable body. Runs without AI. Running it again only handles nodes still missing.
	 * Returns the number of migrated nodes.
	 */
	async migrateSearchContent(
		batchSize = SEARCH_MIGRATION_BATCH,
	): Promise<Either<AntboxError, number>> {
		const failed = new Set<string>();
		let migrated = 0;

		for (;;) {
			const uuidsOrErr = await this.context.repository.listWithoutSearchContent(
				batchSize + failed.size,
			);
			if (uuidsOrErr.isLeft()) return left(uuidsOrErr.value);

			const pending = uuidsOrErr.value.filter((uuid) => !failed.has(uuid));
			if (pending.length === 0) return right(migrated);

			const contentsOrErr = await this.context.repository.getContents(pending);
			if (contentsOrErr.isLeft()) return left(contentsOrErr.value);

			for (const uuid of pending) {
				const nodeOrErr = await this.context.repository.getById(uuid);
				const body = embeddingMarkdownBody(contentsOrErr.value[uuid] ?? "");
				const savedOrErr = nodeOrErr.isRight()
					? await this.context.repository.saveContent(uuid, {
						markdown: toEmbeddingMarkdown(nodeOrErr.value.metadata, body),
						searchMeta: await this.#searchMetaOf(nodeOrErr.value),
						searchBody: body,
					})
					: nodeOrErr;

				if (savedOrErr.isLeft()) {
					Logger.warn(`Search migration skipped node ${uuid}: ${savedOrErr.value.message}`);
					failed.add(uuid);
					continue;
				}
				migrated++;
			}
		}
	}

	/**
	 * Stores the node's markdown, with the current frontmatter, and its searchable metadata.
	 * body undefined keeps the stored body; a string replaces it in the markdown and in the search
	 * index. A failure is logged: the node stays usable and the startup migration retries it.
	 */
	async #saveSearchContent(node: NodeLike, body: string | undefined): Promise<void> {
		let markdownBody = body;
		if (markdownBody === undefined) {
			const contentsOrErr = await this.context.repository.getContents([node.uuid]);
			markdownBody = contentsOrErr.isRight()
				? embeddingMarkdownBody(contentsOrErr.value[node.uuid] ?? "")
				: "";
		}

		const savedOrErr = await this.context.repository.saveContent(node.uuid, {
			markdown: toEmbeddingMarkdown(node.metadata, markdownBody),
			searchMeta: await this.#searchMetaOf(node),
			...(body === undefined ? {} : { searchBody: body }),
		});
		if (savedOrErr.isLeft()) {
			Logger.error(
				`Cannot store the search content of node ${node.uuid}: ${savedOrErr.value.message}`,
			);
		}
	}

	/**
	 * The text searched as metadata: title, description, tags and the values of searchable
	 * aspect properties, one per line. The repository's search engine normalizes it.
	 */
	async #searchMetaOf(node: NodeLike): Promise<string> {
		const texts = [node.title, node.description ?? ""];

		if (
			(Nodes.isFileLike(node) || Nodes.isFolder(node)) &&
			node.tags?.length
		) {
			texts.push(...node.tags);
		}

		texts.push(...await this.nodeAspectRules.searchableValues(node));

		return texts.filter((text) => text.trim().length > 0).join("\n");
	}

	#mapAntboxMimetypes(mimetype: string): string {
		return mimetype === Nodes.SMART_FOLDER_MIMETYPE ? "application/json" : mimetype;
	}
}
