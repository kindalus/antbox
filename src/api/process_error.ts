import { Logger } from "shared/logger.ts";
import { UserExistsError } from "domain/users_groups/user_exists_error.ts";
import { DuplicatedNodeError } from "domain/nodes/duplicated_node_error.ts";
import { FolderNotFoundError } from "domain/nodes/folder_not_found_error.ts";
import { NodeNotFoundError } from "domain/nodes/node_not_found_error.ts";
import {
	AntboxError,
	BadRequestError,
	ForbiddenError,
	NotFoundError,
	ServiceUnavailableError,
	UnauthorizedError,
} from "shared/antbox_error.ts";
import { ValidationError } from "shared/validation_error.ts";
import {
	sendBadRequest,
	sendConflict,
	sendForbidden,
	sendGatewayTimeout,
	sendInternalServerError,
	sendNotFound,
	sendServiceUnavailable,
	sendUnauthorized,
} from "./handler.ts";

export function processError({ errorCode, message }: AntboxError): Response {
	const body = { errorCode, message };

	switch (errorCode) {
		case NodeNotFoundError.ERROR_CODE:
		case FolderNotFoundError.ERROR_CODE:
		case NotFoundError.ERROR_CODE:
		case "InvalidSession":
		case "SessionExpired":
			return sendNotFound(body);

		case BadRequestError.ERROR_CODE:
		case ValidationError.ERROR_CODE:
		case "PersistentSessionUnsupported":
			return sendBadRequest(body);

		case UserExistsError.ERROR_CODE:
		case DuplicatedNodeError.ERROR_CODE:
		case "StaleSession":
		case "ReindexInProgress":
			return sendConflict(body);

		case ForbiddenError.ERROR_CODE:
			return sendForbidden(body);

		case UnauthorizedError.ERROR_CODE:
			return sendUnauthorized(body);

		case ServiceUnavailableError.ERROR_CODE: {
			const response = sendServiceUnavailable(body);
			response.headers.set("Retry-After", "5");
			return response;
		}

		case "SessionsUnavailable":
			return sendServiceUnavailable(body);

		case "AgentTimeout":
			return sendGatewayTimeout(body);

		default:
			Logger.error(errorCode, body);
			return sendInternalServerError(body);
	}
}
