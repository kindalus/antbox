import type { AntboxError } from "shared/antbox_error.ts";
import {
	BadRequestError,
	ForbiddenError,
	NotFoundError,
	UnknownError,
} from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import type { AuthenticationContext } from "../security/authentication_context.ts";
import type { ConfigurationRepository } from "domain/configuration/configuration_repository.ts";
import type {
	WorkflowDefinitionSnapshot,
	WorkflowInstanceData,
	WorkflowTransitionHistory,
} from "domain/configuration/workflow_instance_data.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";
import { UuidGenerator } from "shared/uuid_generator.ts";
import type { NodeService } from "../nodes/node_service.ts";
import type { FeaturesEngine } from "../features/features_engine.ts";
import type { WorkflowsService } from "./workflows_service.ts";
import type { WorkflowInstancesService } from "./workflow_instances_service.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { Users } from "domain/users_groups/users.ts";
import { Groups } from "domain/users_groups/groups.ts";
import type { NodeMetadata } from "domain/nodes/node_metadata.ts";
import { z } from "zod";

const WorkflowNodeUpdateSchema = z.record(z.string(), z.unknown());
const WORKFLOW_CONTENT_FIELDS = [
	"title",
	"fid",
	"description",
	"tags",
	"aspects",
	"properties",
	"related",
	"articleProperties",
	"articleAuthor",
	"articleBodyContentType",
] as const satisfies readonly (keyof NodeMetadata)[];

export interface WorkflowInstancesEngineContext {
	configRepo: ConfigurationRepository;
	nodeService: NodeService;
	workflowsService: WorkflowsService;
	workflowInstancesService: WorkflowInstancesService;
	featuresEngine: FeaturesEngine;
}

/**
 * WorkflowInstancesEngine - Handles workflow execution logic
 *
 * This engine is responsible for:
 * - Starting workflow instances
 * - Executing transitions between states
 * - Cancelling workflow instances
 * - Updating nodes within workflow context
 * - Executing workflow actions (onEnter, onExit, transition actions)
 */
export class WorkflowInstancesEngine {
	readonly #configRepo: ConfigurationRepository;
	readonly #nodeService: NodeService;
	readonly #workflowsService: WorkflowsService;
	readonly #workflowInstancesService: WorkflowInstancesService;
	readonly #featuresEngine: FeaturesEngine;
	readonly #nodeLocks = new Map<string, Promise<void>>();

	constructor(ctx: WorkflowInstancesEngineContext) {
		this.#configRepo = ctx.configRepo;
		this.#nodeService = ctx.nodeService;
		this.#workflowsService = ctx.workflowsService;
		this.#workflowInstancesService = ctx.workflowInstancesService;
		this.#featuresEngine = ctx.featuresEngine;
	}

	async startWorkflow(
		authCtx: AuthenticationContext,
		nodeUuid: string,
		workflowDefinitionUuid: string,
		participantsOverride?: string[],
	): Promise<Either<AntboxError, WorkflowInstanceData>> {
		const node = await this.#nodeService.get(authCtx, nodeUuid);
		if (node.isLeft()) return left(node.value);
		return this.#withNodeLock(
			node.value.uuid,
			() =>
				this.#startWorkflow(
					authCtx,
					node.value.uuid,
					workflowDefinitionUuid,
					participantsOverride,
				),
		);
	}

	async #startWorkflow(
		authCtx: AuthenticationContext,
		nodeUuid: string,
		workflowDefinitionUuid: string,
		participantsOverride?: string[],
	): Promise<Either<AntboxError, WorkflowInstanceData>> {
		// Check if node already has a workflow instance
		const existingInstanceOrErr = await this.#workflowInstancesService
			.getWorkflowInstanceByNodeUuid(authCtx, nodeUuid);
		if (existingInstanceOrErr.isRight()) {
			return left(
				new BadRequestError(
					`Node ${nodeUuid} already has a workflow instance`,
				),
			);
		}
		if (!(existingInstanceOrErr.value instanceof NotFoundError)) {
			return left(existingInstanceOrErr.value);
		}

		// Get the node that will be attached to the workflow
		const nodeOrErr = await this.#nodeService.get(authCtx, nodeUuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}
		const node = nodeOrErr.value;

		// Get workflow definition
		const workflowDefOrErr = await this.#workflowsService.getWorkflow(
			authCtx,
			workflowDefinitionUuid,
		);
		if (workflowDefOrErr.isLeft()) {
			return left(workflowDefOrErr.value);
		}
		const workflowDef = workflowDefOrErr.value;

		if (!this.#hasPermission(authCtx, workflowDef.participants)) {
			return left(new ForbiddenError("Not authorized to start this workflow"));
		}

		const effectiveParticipantsOrErr = this.#resolveParticipants(
			workflowDef.participants,
			participantsOverride,
		);
		if (effectiveParticipantsOrErr.isLeft()) {
			return left(effectiveParticipantsOrErr.value);
		}

		// Check if node is locked
		if (node.workflowInstanceUuid) {
			return left(new BadRequestError(`Node ${node.uuid} already has a workflow instance`));
		}
		if (node.locked) {
			return left(new BadRequestError(`The node ${node.uuid} is locked`));
		}

		// Check if node matches workflow filters
		const result = await this.#nodeService.filtersSatisfiedBy(workflowDef.filters, node);
		if (result.isLeft()) {
			return left(new BadRequestError(result.value.message));
		}

		// Find initial state
		const initialState = workflowDef.states.find((s) => s.isInitial);
		if (!initialState) {
			return left(
				new BadRequestError(
					`Workflow ${workflowDefinitionUuid} has no initial state`,
				),
			);
		}

		// Create workflow instance (store a snapshot so later workflow definition edits don't affect it)
		const workflowDefinitionSnapshot: WorkflowDefinitionSnapshot = {
			uuid: workflowDef.uuid,
			title: workflowDef.title,
			description: workflowDef.description || "",
			createdTime: workflowDef.createdTime,
			modifiedTime: workflowDef.modifiedTime,
			states: workflowDef.states,
			availableStateNames: workflowDef.availableStateNames,
			participants: workflowDef.participants,
		};

		const now = new Date().toISOString();
		const workflowInstance: WorkflowInstanceData = {
			uuid: UuidGenerator.generate(),
			nodeUuid,
			workflowDefinitionUuid,
			workflowDefinition: workflowDefinitionSnapshot,
			currentStateName: initialState.name,
			running: true,
			cancelled: false,
			history: [],
			participants: effectiveParticipantsOrErr.value,
			owner: authCtx.principal.email,
			startedTime: now,
			modifiedTime: now,
		};

		// Lock the node
		const lockOrErr = await this.#nodeService.lock(
			authCtx,
			nodeUuid,
			[Groups.ADMINS_GROUP_UUID],
		);

		if (lockOrErr.isLeft()) {
			return left(lockOrErr.value);
		}

		// Save instance
		const saveOrErr = await this.#configRepo.save("workflowInstances", workflowInstance);
		if (saveOrErr.isLeft()) {
			// Rollback lock
			await this.#nodeService.unlock(authCtx, nodeUuid);
			return left(saveOrErr.value);
		}

		const nodeUpdateOrErr = await this.#nodeService.update(
			this.#workflowInstanceCtx(authCtx),
			nodeUuid,
			{
				workflowInstanceUuid: workflowInstance.uuid,
				workflowState: workflowInstance.currentStateName,
			},
		);
		if (nodeUpdateOrErr.isLeft()) {
			await this.#configRepo.delete("workflowInstances", workflowInstance.uuid);
			await this.#nodeService.unlock(authCtx, nodeUuid);
			return left(nodeUpdateOrErr.value);
		}

		return right(workflowInstance);
	}

	async transition(
		authCtx: AuthenticationContext,
		instanceUuid: string,
		signal: string,
		message?: string,
	): Promise<Either<AntboxError, WorkflowInstanceData>> {
		return this.#withInstanceLock(
			authCtx,
			instanceUuid,
			() => this.#transition(authCtx, instanceUuid, signal, message),
		);
	}

	async #transition(
		authCtx: AuthenticationContext,
		instanceUuid: string,
		signal: string,
		message?: string,
	): Promise<Either<AntboxError, WorkflowInstanceData>> {
		// Get workflow instance
		const instanceOrErr = await this.#workflowInstancesService.getWorkflowInstance(
			authCtx,
			instanceUuid,
		);
		if (instanceOrErr.isLeft()) {
			return left(instanceOrErr.value);
		}
		let instance = instanceOrErr.value;

		// Check if user is allowed to access this instance
		if (!this.#hasPermission(authCtx, instance.participants)) {
			return left(new ForbiddenError());
		}

		// Check if instance is cancelled
		if (instance.cancelled) {
			return left(new BadRequestError("Cannot transition a cancelled workflow instance"));
		}
		if (!instance.running) {
			return left(new BadRequestError("Cannot transition a completed workflow instance"));
		}

		// Resolve workflow definition snapshot
		let workflowDef = instance.workflowDefinition;

		if (!workflowDef) {
			const workflowDefOrErr = await this.#workflowsService.getWorkflow(
				authCtx,
				instance.workflowDefinitionUuid,
			);
			if (workflowDefOrErr.isLeft()) {
				return left(workflowDefOrErr.value);
			}

			workflowDef = {
				uuid: workflowDefOrErr.value.uuid,
				title: workflowDefOrErr.value.title,
				description: workflowDefOrErr.value.description || "",
				createdTime: workflowDefOrErr.value.createdTime,
				modifiedTime: workflowDefOrErr.value.modifiedTime,
				states: workflowDefOrErr.value.states,
				availableStateNames: workflowDefOrErr.value.availableStateNames,
				participants: workflowDefOrErr.value.participants,
			};

			// Create updated instance with backfilled data
			instance = {
				...instance,
				workflowDefinition: workflowDef,
				participants: instance.participants.length > 0
					? instance.participants
					: workflowDefOrErr.value.participants,
			};
		}

		let nodeUuid = instance.nodeUuid;

		// Get the node
		const nodeOrErr = await this.#nodeService.get(authCtx, nodeUuid);
		if (nodeOrErr.isLeft()) {
			return left(nodeOrErr.value);
		}
		const node = nodeOrErr.value;

		// Find current state
		const currentState = workflowDef.states.find((s) => s.name === instance.currentStateName);
		if (!currentState) {
			return left(
				new BadRequestError(
					`Current state ${instance.currentStateName} not found in workflow definition`,
				),
			);
		}

		// Find transition
		const transition = currentState.transitions?.find((t) => t.signal === signal);
		if (!transition) {
			return left(
				new BadRequestError(
					`Invalid signal ${signal} for state ${instance.currentStateName}`,
				),
			);
		}

		// Check if nodes can transition to new state
		const nodeSatisfies = await this.#nodeService.filtersSatisfiedBy(
			transition.filters ?? [],
			node,
		);
		if (nodeSatisfies.isLeft()) {
			return left(new BadRequestError(nodeSatisfies.value.message));
		}

		// Check if the user can transition
		if (transition.groupsAllowed && transition.groupsAllowed.length > 0) {
			const isInAllowedGroup = transition.groupsAllowed.some((g) =>
				authCtx.principal.groups.includes(g)
			);
			if (!isInAllowedGroup) {
				return left(new ForbiddenError());
			}
		}

		// Find target state
		const targetState = workflowDef.states.find((s) => s.name === transition.targetState);
		if (!targetState) {
			return left(
				new BadRequestError(
					`Target state ${transition.targetState} not found in workflow definition`,
				),
			);
		}

		const canonical = await this.#canonicalizeInstanceNode(authCtx, instance);
		if (canonical.isLeft()) return left(canonical.value);
		instance = canonical.value;
		nodeUuid = instance.nodeUuid;

		// Execute actions in order: onExit → transition actions → onEnter
		const onExitActions = currentState.onExit ?? [];
		const transitionActions = transition.actions ?? [];
		const onEnterActions = targetState.onEnter ?? [];

		const allActions = [...onExitActions, ...transitionActions, ...onEnterActions];

		if (allActions.length > 0) {
			const executeResult = await this.#executeActions(allActions, authCtx, nodeUuid);
			if (executeResult.isLeft()) {
				return left(executeResult.value);
			}
		}

		// Create history entry
		const historyEntry: WorkflowTransitionHistory = {
			from: instance.currentStateName,
			to: transition.targetState,
			signal,
			timestamp: new Date().toISOString(),
			user: authCtx.principal.email,
			message,
		};

		// Create updated instance (immutable update)
		const updatedInstance: WorkflowInstanceData = {
			...instance,
			currentStateName: transition.targetState,
			history: [...(instance.history || []), historyEntry],
			running: !targetState.isFinal,
			modifiedTime: new Date().toISOString(),
		};

		return this.#persistInstanceChange(authCtx, instance, updatedInstance);
	}

	async cancelWorkflow(
		authCtx: AuthenticationContext,
		instanceUuid: string,
	): Promise<Either<AntboxError, WorkflowInstanceData>> {
		return this.#withInstanceLock(
			authCtx,
			instanceUuid,
			() => this.#cancelWorkflow(authCtx, instanceUuid),
		);
	}

	async #cancelWorkflow(
		authCtx: AuthenticationContext,
		instanceUuid: string,
	): Promise<Either<AntboxError, WorkflowInstanceData>> {
		// Get workflow instance
		const instanceOrErr = await this.#workflowInstancesService.getWorkflowInstance(
			authCtx,
			instanceUuid,
		);
		if (instanceOrErr.isLeft()) {
			return left(instanceOrErr.value);
		}
		let instance = instanceOrErr.value;

		// Check if user is allowed to cancel this instance
		// Only the owner or admins can cancel
		const isAdmin = authCtx.principal.groups.includes(ADMINS_GROUP_UUID);
		const isOwner = instance.owner === authCtx.principal.email;

		if (!isAdmin && !isOwner) {
			return left(new ForbiddenError());
		}

		// Check if instance is already cancelled or finished
		if (instance.cancelled) {
			return left(new BadRequestError("Workflow instance is already cancelled"));
		}

		if (!instance.running) {
			return left(new BadRequestError("Workflow instance is not running"));
		}

		const canonical = await this.#canonicalizeInstanceNode(authCtx, instance);
		if (canonical.isLeft()) return left(canonical.value);
		instance = canonical.value;

		// Create updated instance with cancelled status (immutable update)
		const updatedInstance: WorkflowInstanceData = {
			...instance,
			cancelled: true,
			running: false,
			modifiedTime: new Date().toISOString(),
		};

		return this.#persistInstanceChange(authCtx, instance, updatedInstance);
	}

	async findActiveInstances(
		authCtx: AuthenticationContext,
		workflowDefinitionUuid?: string,
	): Promise<Either<AntboxError, WorkflowInstanceData[]>> {
		const instancesOrErr = await this.#workflowInstancesService.listWorkflowInstances(authCtx);

		if (instancesOrErr.isLeft()) {
			return left(instancesOrErr.value);
		}

		let instances = instancesOrErr.value;

		if (workflowDefinitionUuid) {
			instances = instances.filter((i) => i.workflowDefinitionUuid === workflowDefinitionUuid);
		}

		// Filter to only running instances
		instances = instances.filter((i) => i.running);

		return right(instances);
	}

	async updateNode(
		authCtx: AuthenticationContext,
		instanceUuid: string,
		metadata: Partial<NodeMetadata>,
	): Promise<Either<AntboxError, void>> {
		return this.#withInstanceLock(
			authCtx,
			instanceUuid,
			() => this.#updateNode(authCtx, instanceUuid, metadata),
		);
	}

	async #updateNode(
		authCtx: AuthenticationContext,
		instanceUuid: string,
		metadata: Partial<NodeMetadata>,
	): Promise<Either<AntboxError, void>> {
		// Get workflow instance
		const instanceOrErr = await this.#workflowInstancesService.getWorkflowInstance(
			authCtx,
			instanceUuid,
		);
		if (instanceOrErr.isLeft()) {
			return left(instanceOrErr.value);
		}
		const instance = instanceOrErr.value;

		// Check if user is allowed to access this instance
		if (!this.#hasPermission(authCtx, instance.participants)) {
			return left(new ForbiddenError());
		}

		// Check if instance is cancelled or not running
		if (instance.cancelled || !instance.running) {
			return left(
				new BadRequestError("Cannot update node in a cancelled or completed workflow"),
			);
		}

		// Get workflow definition to check current state permissions
		let workflowDef = instance.workflowDefinition;
		if (!workflowDef) {
			const workflowDefOrErr = await this.#workflowsService.getWorkflow(
				authCtx,
				instance.workflowDefinitionUuid,
			);
			if (workflowDefOrErr.isLeft()) {
				return left(workflowDefOrErr.value);
			}
			workflowDef = {
				uuid: workflowDefOrErr.value.uuid,
				title: workflowDefOrErr.value.title,
				description: workflowDefOrErr.value.description || "",
				createdTime: workflowDefOrErr.value.createdTime,
				modifiedTime: workflowDefOrErr.value.modifiedTime,
				states: workflowDefOrErr.value.states,
				availableStateNames: workflowDefOrErr.value.availableStateNames,
				participants: workflowDefOrErr.value.participants,
			};
		}

		// Find current state
		const currentState = workflowDef.states.find((s) => s.name === instance.currentStateName);
		if (!currentState) {
			return left(
				new BadRequestError(
					`Current state ${instance.currentStateName} not found in workflow definition`,
				),
			);
		}

		// Check if user is in allowed groups for modification
		if (!this.#canUserModifyInState(authCtx, currentState, instance.participants)) {
			return left(new ForbiddenError());
		}

		// Create workflow-instance context
		const workflowInstanceCtx = this.#workflowInstanceCtx(authCtx);
		const parsed = WorkflowNodeUpdateSchema.safeParse(metadata);
		if (!parsed.success) return left(new BadRequestError("Node metadata must be an object"));
		const contentMetadata = Object.fromEntries(
			WORKFLOW_CONTENT_FIELDS.filter((field) => Object.hasOwn(parsed.data, field))
				.map((field) => [field, parsed.data[field]]),
		) as Partial<NodeMetadata>;

		const canonical = await this.#canonicalizeInstanceNode(authCtx, instance);
		if (canonical.isLeft()) return left(canonical.value);

		// Call node service with workflow-instance credentials, keeping the real participant context
		// for dynamic `$uuid={aspect:prop}` anchor and referenced-node permission checks.
		return await this.#nodeService.update(
			workflowInstanceCtx,
			canonical.value.nodeUuid,
			contentMetadata,
			{ anchorAuthCtx: authCtx },
		);
	}

	async updateNodeFile(
		authCtx: AuthenticationContext,
		instanceUuid: string,
		file: File,
	): Promise<Either<AntboxError, void>> {
		return this.#withInstanceLock(
			authCtx,
			instanceUuid,
			() => this.#updateNodeFile(authCtx, instanceUuid, file),
		);
	}

	async #updateNodeFile(
		authCtx: AuthenticationContext,
		instanceUuid: string,
		file: File,
	): Promise<Either<AntboxError, void>> {
		// Get workflow instance
		const instanceOrErr = await this.#workflowInstancesService.getWorkflowInstance(
			authCtx,
			instanceUuid,
		);
		if (instanceOrErr.isLeft()) {
			return left(instanceOrErr.value);
		}
		const instance = instanceOrErr.value;
		const nodeUuid = instance.nodeUuid;

		// Check if user is allowed to access this instance
		if (!this.#hasPermission(authCtx, instance.participants)) {
			return left(new ForbiddenError());
		}

		// Check if instance is cancelled or not running
		if (instance.cancelled || !instance.running) {
			return left(
				new BadRequestError("Cannot update node file in a cancelled or completed workflow"),
			);
		}

		// Get workflow definition to check current state permissions
		let workflowDef = instance.workflowDefinition;
		if (!workflowDef) {
			const workflowDefOrErr = await this.#workflowsService.getWorkflow(
				authCtx,
				instance.workflowDefinitionUuid,
			);
			if (workflowDefOrErr.isLeft()) {
				return left(workflowDefOrErr.value);
			}
			workflowDef = {
				uuid: workflowDefOrErr.value.uuid,
				title: workflowDefOrErr.value.title,
				description: workflowDefOrErr.value.description || "",
				createdTime: workflowDefOrErr.value.createdTime,
				modifiedTime: workflowDefOrErr.value.modifiedTime,
				states: workflowDefOrErr.value.states,
				availableStateNames: workflowDefOrErr.value.availableStateNames,
				participants: workflowDefOrErr.value.participants,
			};
		}

		// Find current state
		const currentState = workflowDef.states.find((s) => s.name === instance.currentStateName);
		if (!currentState) {
			return left(
				new BadRequestError(
					`Current state ${instance.currentStateName} not found in workflow definition`,
				),
			);
		}

		// Check if user is in allowed groups for modification
		if (!this.#canUserModifyInState(authCtx, currentState, instance.participants)) {
			return left(new ForbiddenError());
		}

		// Create workflow-instance context
		const workflowInstanceCtx = this.#workflowInstanceCtx(authCtx);

		// Call node service with workflow-instance credentials
		return await this.#nodeService.updateFile(
			workflowInstanceCtx,
			nodeUuid,
			file,
		);
	}

	// ============================================================================
	// PRIVATE HELPER METHODS
	// ============================================================================

	async #canonicalizeInstanceNode(
		ctx: AuthenticationContext,
		instance: WorkflowInstanceData,
	): Promise<Either<AntboxError, WorkflowInstanceData>> {
		if (!Nodes.isFid(instance.nodeUuid)) return right(instance);
		const node = await this.#nodeService.get(this.#workflowInstanceCtx(ctx), instance.nodeUuid);
		if (node.isLeft()) return left(node.value);
		// Preserve the reference before an authorized node edit or action can change its FID.
		return this.#configRepo.save("workflowInstances", { ...instance, nodeUuid: node.value.uuid });
	}

	async #persistInstanceChange(
		ctx: AuthenticationContext,
		previous: WorkflowInstanceData,
		updated: WorkflowInstanceData,
	): Promise<Either<AntboxError, WorkflowInstanceData>> {
		const saved = await this.#configRepo.save("workflowInstances", updated);
		if (saved.isLeft()) return left(saved.value);

		const nodeUpdate = updated.running
			? await this.#nodeService.update(this.#workflowInstanceCtx(ctx), updated.nodeUuid, {
				workflowState: updated.currentStateName,
			})
			: await this.#releaseNode(ctx, updated);
		if (nodeUpdate.isRight()) return right(updated);

		// Keep the instance runnable so a transient node write failure can be retried or cancelled.
		const restored = await this.#configRepo.save("workflowInstances", previous);
		if (restored.isLeft()) {
			return left(
				new UnknownError(
					`Workflow ${updated.uuid} could not update its node or restore its previous state: ${restored.value.message}`,
				),
			);
		}
		return left(nodeUpdate.value);
	}

	async #releaseNode(
		ctx: AuthenticationContext,
		instance: WorkflowInstanceData,
	): Promise<Either<AntboxError, void>> {
		const workflowCtx = this.#workflowInstanceCtx(ctx);
		const node = await this.#nodeService.get(workflowCtx, instance.nodeUuid);
		if (node.isLeft()) return left(node.value);
		if (
			node.value.workflowInstanceUuid && node.value.workflowInstanceUuid !== instance.uuid
		) {
			return left(new BadRequestError("Node belongs to another workflow instance"));
		}
		if (node.value.locked) {
			const unlocked = await this.#nodeService.unlock(workflowCtx, instance.nodeUuid);
			if (unlocked.isLeft()) return unlocked;
		}
		return this.#nodeService.update(workflowCtx, instance.nodeUuid, {
			workflowState: null as unknown as string,
			workflowInstanceUuid: null as unknown as string,
		});
	}

	async #withInstanceLock<T>(
		ctx: AuthenticationContext,
		uuid: string,
		operation: () => Promise<Either<AntboxError, T>>,
	): Promise<Either<AntboxError, T>> {
		const instance = await this.#configRepo.get("workflowInstances", uuid);
		if (instance.isLeft()) return left(instance.value);
		let nodeUuid = instance.value.nodeUuid;
		if (Nodes.isFid(nodeUuid)) {
			const node = await this.#nodeService.get(ctx, nodeUuid);
			if (node.isLeft()) return left(node.value);
			nodeUuid = node.value.uuid;
		}
		return this.#withNodeLock(nodeUuid, operation);
	}

	async #withNodeLock<T>(nodeUuid: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.#nodeLocks.get(nodeUuid) ?? Promise.resolve();
		let release = () => {};
		const turn = new Promise<void>((resolve) => {
			release = resolve;
		});
		const queued = previous.then(() => turn);
		this.#nodeLocks.set(nodeUuid, queued);
		await previous;
		try {
			return await operation();
		} finally {
			release();
			if (this.#nodeLocks.get(nodeUuid) === queued) this.#nodeLocks.delete(nodeUuid);
		}
	}

	#isAdmin(ctx: AuthenticationContext): boolean {
		return ctx.principal.groups.includes(ADMINS_GROUP_UUID);
	}

	#hasPermission(ctx: AuthenticationContext, participants: string[]): boolean {
		// Admins have access to everything
		if (this.#isAdmin(ctx)) {
			return true;
		}

		// If participants is empty, everyone has access
		if (!participants || participants.length === 0) {
			return true;
		}

		// Check if user is in any of the participant groups
		return ctx.principal.groups.some((g) => participants.includes(g));
	}

	#canUserModifyInState(
		authCtx: AuthenticationContext,
		state: { groupsAllowedToModify?: string[] },
		participants?: string[],
	): boolean {
		// Admins can always modify
		if (this.#isAdmin(authCtx)) {
			return true;
		}

		// Use state's groupsAllowedToModify if specified, otherwise fall back to instance participants
		const allowedGroups = state.groupsAllowedToModify || participants || [];

		// If no groups specified, all users can modify
		if (allowedGroups.length === 0) {
			return true;
		}

		// Check if user belongs to any of the allowed groups
		return allowedGroups.some((allowedGroup) => authCtx.principal.groups.includes(allowedGroup));
	}

	#resolveParticipants(
		workflowParticipants: string[],
		participantsOverride?: string[],
	): Either<AntboxError, string[]> {
		if (!participantsOverride) {
			return right(workflowParticipants);
		}

		if (workflowParticipants.length === 0) {
			if (participantsOverride.length === 0) {
				return right(participantsOverride);
			}

			return left(
				new BadRequestError(
					"Cannot override participants for a public workflow definition",
				),
			);
		}

		if (participantsOverride.length === 0) {
			return left(new BadRequestError("Cannot make a restricted workflow public"));
		}

		const invalidParticipants = participantsOverride.filter((participant) =>
			!workflowParticipants.includes(participant)
		);
		if (invalidParticipants.length > 0) {
			return left(
				new BadRequestError(
					`participants override must be a subset of workflow participants: ${
						invalidParticipants.join(", ")
					}`,
				),
			);
		}

		return right(participantsOverride);
	}

	#workflowInstanceCtx(authCtx: AuthenticationContext): AuthenticationContext {
		return {
			tenant: authCtx.tenant,
			principal: {
				email: Users.WORKFLOW_INSTANCE_USER_EMAIL,
				groups: [Groups.ADMINS_GROUP_UUID],
			},
			mode: authCtx.mode,
		};
	}

	/**
	 * Parse action string in the format: "[action_uuid] [param]=[value]"
	 * Example: "rename new_name='New Name'"
	 */
	#parseAction(actionString: string): {
		actionUuid: string;
		params: Record<string, unknown>;
	} {
		const trimmed = actionString.trim();

		// Split by first space to separate action UUID from parameters
		const firstSpaceIndex = trimmed.indexOf(" ");

		if (firstSpaceIndex === -1) {
			// No parameters, just action UUID
			return {
				actionUuid: trimmed,
				params: {},
			};
		}

		const actionUuid = trimmed.substring(0, firstSpaceIndex);
		const paramsString = trimmed.substring(firstSpaceIndex + 1).trim();

		// Parse parameters: key=value key2='value with spaces'
		const params: Record<string, unknown> = {};

		// Match pattern: word=value or word='value' or word="value"
		const paramRegex = /(\w+)=(?:'([^']*)'|"([^"]*)"|([^\s]+))/g;
		let match;

		while ((match = paramRegex.exec(paramsString)) !== null) {
			const key = match[1];
			// Use the first non-undefined capture group (quoted or unquoted value)
			const value = match[2] ?? match[3] ?? match[4];
			params[key] = value;
		}

		return { actionUuid, params };
	}

	/**
	 * Execute a list of actions on a node
	 */
	async #executeActions(
		actions: string[],
		authCtx: AuthenticationContext,
		nodeUuid: string,
	): Promise<Either<AntboxError, void>> {
		for (const actionString of actions) {
			const { actionUuid, params } = this.#parseAction(actionString);

			// Execute the action using FeaturesEngine
			const result = await this.#featuresEngine.runAction(
				authCtx,
				actionUuid,
				[nodeUuid],
				params,
			);

			if (result.isLeft()) {
				return left(
					new BadRequestError(
						`Failed to execute action "${actionString}": ${result.value.message}`,
					),
				);
			}
		}

		return right(undefined);
	}
}
