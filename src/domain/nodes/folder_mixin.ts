import { Either } from "shared/either.ts";
import { ValidationError } from "shared/validation_error.ts";
import { Constructor } from "domain/nodes/mixins.ts";
import { Permissions } from "domain/nodes/node.ts";
import { NodeFilters, NodeFiltersSchema } from "domain/nodes/node_filter.ts";
import { NodeMetadata } from "domain/nodes/node_metadata.ts";
import { Nodes } from "domain/nodes/nodes.ts";
import { NodesFilters } from "../nodes_filters.ts";
import { z } from "zod";
import { toPropertyError } from "../validation_schemas.ts";

const PermissionSchema = z.array(z.enum(["Read", "Write", "Export"]));

const FolderValidationSchema = z.object({
	group: z.string().min(1, "group is required"),
	permissions: z.object({
		group: PermissionSchema,
		authenticated: PermissionSchema,
		anonymous: PermissionSchema,
		advanced: z.record(z.string(), PermissionSchema).optional(),
	}),
	filters: NodeFiltersSchema,
	onCreate: z.array(z.string()).optional(),
	onUpdate: z.array(z.string()).optional(),
	onDelete: z.array(z.string()).optional(),
	onEmbeddingsCreated: z.array(z.string()).optional(),
	onEmbeddingsUpdated: z.array(z.string()).optional(),
	extractProperties: z.array(z.string()).optional(),
});

export function FolderMixin<TBase extends Constructor>(Base: TBase) {
	return class extends Base {
		protected _onCreate: string[] = [];
		protected _onUpdate: string[] = [];
		protected _onDelete: string[] = [];
		protected _onEmbeddingsCreated: string[] = [];
		protected _onEmbeddingsUpdated: string[] = [];
		protected _extractProperties?: string[];
		protected _group = undefined as unknown as string;

		protected _permissions: Permissions = {
			group: ["Read", "Write", "Export"],
			authenticated: ["Read", "Export"],
			anonymous: [],
			advanced: {},
		};
		protected _filters: NodeFilters = [];

		constructor(...args: any[]) {
			super({ ...args[0], mimetype: Nodes.FOLDER_MIMETYPE });

			const metadata = args[0] as NodeMetadata;

			this._onCreate = metadata.onCreate ?? [];
			this._onUpdate = metadata.onUpdate ?? [];
			this._onDelete = metadata.onDelete ?? [];
			this._onEmbeddingsCreated = metadata.onEmbeddingsCreated ?? [];
			this._onEmbeddingsUpdated = metadata.onEmbeddingsUpdated ?? [];
			this._extractProperties = metadata.extractProperties ?? undefined;

			if (metadata.group) {
				this._group = metadata.group;
			}

			this._filters = resolveFilters(metadata.filters);

			const defaultPermissions: Permissions = {
				group: ["Read", "Write", "Export"],
				authenticated: ["Read", "Export"],
				anonymous: [],
				advanced: {},
			};
			this._permissions = metadata.permissions
				? { ...defaultPermissions, ...metadata.permissions }
				: defaultPermissions;
		}

		get group(): string {
			return this._group;
		}

		get permissions(): Permissions {
			return this._permissions;
		}

		get filters(): NodeFilters {
			return this._filters;
		}

		get onCreate(): string[] {
			return this._onCreate;
		}

		get onUpdate(): string[] {
			return this._onUpdate;
		}

		get onDelete(): string[] {
			return this._onDelete;
		}

		get onEmbeddingsCreated(): string[] {
			return this._onEmbeddingsCreated;
		}

		get onEmbeddingsUpdated(): string[] {
			return this._onEmbeddingsUpdated;
		}

		get extractProperties(): string[] | undefined {
			return this._extractProperties;
		}

		update(metadata: NodeMetadata): Either<ValidationError, void> {
			this._group = metadata.group ?? this._group;
			this._onCreate = metadata.onCreate ?? this._onCreate;
			this._onUpdate = metadata.onUpdate ?? this._onUpdate;
			this._onDelete = metadata.onDelete ?? this._onDelete;
			this._onEmbeddingsCreated = metadata.onEmbeddingsCreated ?? this._onEmbeddingsCreated;
			this._onEmbeddingsUpdated = metadata.onEmbeddingsUpdated ?? this._onEmbeddingsUpdated;
			if (metadata.extractProperties !== undefined && metadata.extractProperties !== null) {
				this._extractProperties = metadata.extractProperties;
			}
			this._filters = metadata.filters !== undefined
				? resolveFilters(metadata.filters)
				: this._filters;
			this._permissions = metadata.permissions ?? this._permissions;

			return super.update(metadata);
		}

		protected _safeValidateFolderMixin(): ValidationError | undefined {
			const result = FolderValidationSchema.safeParse(this.metadata);

			if (!result.success) {
				return ValidationError.from(
					...result.error.issues.map(toPropertyError("Node")),
				);
			}
		}

		get metadata(): NodeMetadata {
			return {
				...super.metadata,
				onCreate: this._onCreate,
				onUpdate: this._onUpdate,
				onDelete: this._onDelete,
				onEmbeddingsCreated: this._onEmbeddingsCreated,
				onEmbeddingsUpdated: this._onEmbeddingsUpdated,
				...(this._extractProperties !== undefined
					? { extractProperties: this._extractProperties }
					: {}),
				group: this._group,
				filters: this._filters,
				permissions: this._permissions,
			};
		}
	};
}

function resolveFilters(filters: NodeFilters | string | undefined): NodeFilters {
	if (typeof filters === "string") {
		const filtersOrErr = NodesFilters.parse(filters);
		if (filtersOrErr.isLeft()) throw ValidationError.from(filtersOrErr.value);
		return filtersOrErr.value;
	}

	return filters ?? [];
}
