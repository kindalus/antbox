import { type Either, left, right } from "shared/either.ts";
import { FidGenerator } from "shared/fid_generator.ts";
import { ValidationError } from "shared/validation_error.ts";
import { type NodeMetadata, type PropertiesExtractionSummary } from "./node_metadata.ts";
import { UuidGenerator } from "shared/uuid_generator.ts";
import { z } from "zod";
import { toPropertyError, uuid } from "../validation_schemas.ts";
import { Nodes } from "./nodes.ts";

const NodeValidationSchema = z.object({
	uuid: uuid().min(1, "Node.uuid is required"),
	title: z.string().min(1, "Node.title is required")
		.min(3, "Node.title must be at least 3 characters"),
	mimetype: z.string()
		.regex(/^\w+\/[a-z0-9.+-]+(;\w+=.+)?$/, "Invalid Mimetype"),
	parent: z.string().min(1, "Node.parent is required"),
	owner: z.email().min(1, "Node.owner is required"),
});

export class Node {
	readonly uuid: string;
	protected readonly _mimetype: string;
	protected readonly _owner: string;
	protected readonly _createdTime: string;

	protected _fid: string;
	protected _title: string;
	protected _description?: string;
	protected _parent = Nodes.ROOT_FOLDER_UUID;
	protected _modifiedTime: string;
	protected _tags: string[];
	protected _locked: boolean;
	protected _lockedBy: string;
	protected _unlockAuthorizedGroups: string[];
	protected _workflowInstanceUuid?: string;
	protected _workflowState?: string;
	protected _propertiesExtraction?: PropertiesExtractionSummary;

	constructor(metadata: Partial<NodeMetadata> = {} as NodeMetadata) {
		this.uuid = metadata?.uuid ?? UuidGenerator.generate();
		this._mimetype = metadata?.mimetype ?? "";
		this._fid = metadata?.fid ?? "";
		this._title = metadata?.title ?? "";
		this._description = metadata?.description;
		this._parent = metadata?.parent ?? Nodes.ROOT_FOLDER_UUID;
		this._createdTime = metadata?.createdTime ?? new Date().toISOString();
		this._modifiedTime = metadata?.modifiedTime ?? new Date().toISOString();
		this._tags = metadata?.tags ?? [];
		this._locked = metadata?.locked ?? false;
		this._lockedBy = metadata?.lockedBy ?? "";
		this._unlockAuthorizedGroups = metadata?.unlockAuthorizedGroups ?? [];
		this._workflowInstanceUuid = metadata.workflowInstanceUuid ?? undefined;
		this._workflowState = metadata.workflowState ?? undefined;
		this._propertiesExtraction = metadata.propertiesExtraction;

		this._owner = metadata.owner!;

		this._validateNode();

		if (!this._fid?.length) {
			this._fid = FidGenerator.generate(this._title);
		}
	}

	isJson(): boolean {
		return this._mimetype === "application/json";
	}

	protected _safeValidateNode(): ValidationError | undefined {
		const result = NodeValidationSchema.safeParse(this.metadata);

		if (!result.success) {
			const errors = result.error.issues.map(toPropertyError("Node"));
			return ValidationError.from(...errors);
		}

		return undefined;
	}

	protected _validateNode() {
		const error = this._safeValidateNode();

		if (error) {
			throw error;
		}
	}

	update(metadata: Partial<NodeMetadata>): Either<ValidationError, void> {
		this._title = metadata.title ?? this._title;
		this._fid = metadata.fid ?? this._fid;
		this._description = metadata.description ?? this._description;
		this._parent = metadata.parent ?? this._parent;
		this._modifiedTime = new Date().toISOString();
		this._tags = metadata.tags ?? this._tags;

		if (metadata.locked !== undefined) {
			this._locked = metadata.locked;
		}
		if (metadata.lockedBy !== undefined) {
			this._lockedBy = metadata.lockedBy;
		}
		if (metadata.unlockAuthorizedGroups !== undefined) {
			this._unlockAuthorizedGroups = metadata.unlockAuthorizedGroups;
		}
		if (metadata.workflowInstanceUuid !== undefined) {
			this._workflowInstanceUuid = metadata.workflowInstanceUuid ?? undefined;
		}
		if (metadata.workflowState !== undefined) {
			this._workflowState = metadata.workflowState ?? undefined;
		}
		if (metadata.propertiesExtraction !== undefined) {
			this._propertiesExtraction = metadata.propertiesExtraction;
		}

		if (!this._fid?.length) {
			this._fid = FidGenerator.generate(this._title);
		}

		try {
			this._validateNode();
		} catch (err) {
			return left(err as ValidationError);
		}

		return right(undefined);
	}

	get fid(): string {
		return this._fid;
	}

	get title(): string {
		return this._title;
	}

	get description(): string | undefined {
		return this._description;
	}

	get mimetype(): string {
		return this._mimetype;
	}

	get parent(): string {
		return this._parent;
	}

	get createdTime(): string {
		return this._createdTime;
	}

	get modifiedTime(): string {
		return this._modifiedTime;
	}

	get owner(): string {
		return this._owner;
	}

	get tags(): string[] {
		return this._tags;
	}

	get locked(): boolean {
		return this._locked;
	}

	get lockedBy(): string {
		return this._lockedBy;
	}

	/**
	 * Records the latest property extraction summary without updating `modifiedTime`.
	 * Used by system persistence for non-`applied` extraction outcomes.
	 */
	setPropertiesExtractionSilent(summary: PropertiesExtractionSummary): void {
		this._propertiesExtraction = summary;
	}

	get propertiesExtraction(): PropertiesExtractionSummary | undefined {
		return this._propertiesExtraction;
	}

	get unlockAuthorizedGroups(): string[] {
		return this._unlockAuthorizedGroups;
	}

	get metadata(): NodeMetadata {
		return {
			uuid: this.uuid,
			fid: this.fid,
			title: this.title,
			description: this.description,
			mimetype: this.mimetype,
			parent: this.parent,
			owner: this.owner,
			createdTime: this.createdTime,
			modifiedTime: this.modifiedTime,
			tags: this.tags,
			locked: this.locked,
			lockedBy: this.lockedBy,
			unlockAuthorizedGroups: this.unlockAuthorizedGroups,
			workflowInstanceUuid: this._workflowInstanceUuid,
			workflowState: this._workflowState,
			...(this._propertiesExtraction !== undefined
				? { propertiesExtraction: this._propertiesExtraction }
				: {}),
		};
	}

	toJSON() {
		return this.metadata;
	}
}

export type Permission = "Read" | "Write" | "Export";

export type Permissions = {
	group: Permission[];
	authenticated: Permission[];
	anonymous: Permission[];
	advanced: Record<string, Permission[]>;
};
