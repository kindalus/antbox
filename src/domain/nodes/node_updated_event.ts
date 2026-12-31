import { type Event } from "shared/event.ts";
import type { NodeMetadata } from "./node_metadata.ts";

export interface NodeUpdateChanges {
	readonly uuid: string;
	/** The node's current mimetype. oldValues and newValues only carry changed fields. */
	readonly mimetype: string;
	readonly oldValues: Partial<NodeMetadata>;
	readonly newValues: Partial<NodeMetadata>;
}

export class NodeUpdatedEvent implements Event {
	static EVENT_ID = "NodeUpdatedEvent";

	readonly eventId: string;
	readonly occurredOn: Date;
	readonly payload: NodeUpdateChanges;
	readonly tenant: string;
	readonly actorGroups?: string[];

	constructor(
		readonly userEmail: string,
		tenant: string,
		changes: NodeUpdateChanges,
		actorGroups?: string[],
	) {
		this.eventId = NodeUpdatedEvent.EVENT_ID;
		this.occurredOn = new Date();
		this.tenant = tenant;
		this.payload = changes;
		this.actorGroups = actorGroups ? [...actorGroups] : undefined;
	}
}
