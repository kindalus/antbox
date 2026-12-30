import { AntboxError } from "shared/antbox_error.ts";

export class PropertyFormatError extends AntboxError {
	static ERROR_CODE = "PropertyFormatError";

	constructor(property: string, requiredFormat: string, value: unknown) {
		super(
			PropertyFormatError.ERROR_CODE,
			`${property} is required to be in ${requiredFormat} format, but got ${value}`,
		);
	}
}

export class PropertyTypeError extends AntboxError {
	static ERROR_CODE = "PropertyTypeError";

	constructor(property: string, requiredType: string, value: unknown) {
		super(
			PropertyTypeError.ERROR_CODE,
			`${property} is required to be of type ${requiredType}, but got ${value}`,
		);
	}
}

export class PropertyRequiredError extends AntboxError {
	static ERROR_CODE = "PropertyRequiredError";

	constructor(property: string) {
		super(PropertyRequiredError.ERROR_CODE, `${property} is required`);
	}
}

export class UnknownPropertyError extends AntboxError {
	static ERROR_CODE = "UnknownPropertyError";

	constructor(property: string, message: string) {
		super(
			UnknownPropertyError.ERROR_CODE,
			`${property} is unknown property. ${message}`,
		);
	}
}

export class PropertyNotInListError extends AntboxError {
	static ERROR_CODE = "PropertyNotInListError";

	constructor(property: string, list: Array<string | number>, value: unknown) {
		super(
			PropertyNotInListError.ERROR_CODE,
			`Property ${property} has value '${value}' which is not in the allowed list: [${
				list.join(", ")
			}]`,
		);
	}
}

export class PropertyDoesNotMatchRegexError extends AntboxError {
	static ERROR_CODE = "PropertyDoesNotMatchRegexError";

	constructor(property: string, regex: string, value: string) {
		super(
			PropertyDoesNotMatchRegexError.ERROR_CODE,
			`Property ${property} has value '${value}' which does not match the required pattern: ${regex}`,
		);
	}
}

export class PropertyInvalidRegexError extends AntboxError {
	static ERROR_CODE = "PropertyInvalidRegexError";

	constructor(property: string, regex: string, reason: string) {
		super(
			PropertyInvalidRegexError.ERROR_CODE,
			`Property ${property} has an invalid validationRegex '${regex}': ${reason}`,
		);
	}
}

export class PropertyTargetError extends AntboxError {
	static ERROR_CODE = "PropertyTargetError";

	constructor(property: string, expectedAspects: readonly string[], targetUuid: string) {
		super(
			PropertyTargetError.ERROR_CODE,
			`Property '${property}' must reference a node with aspect ${
				expectedAspects.join(", ")
			}; '${targetUuid}' has none`,
		);
	}
}

export class PropertyMinItemsError extends AntboxError {
	static ERROR_CODE = "PropertyMinItemsError";

	constructor(property: string, minItems: number, actual: number) {
		super(
			PropertyMinItemsError.ERROR_CODE,
			`Property '${property}' must have at least ${minItems} items, but got ${actual}`,
		);
	}
}

export class PropertyMaxItemsError extends AntboxError {
	static ERROR_CODE = "PropertyMaxItemsError";

	constructor(property: string, maxItems: number, actual: number) {
		super(
			PropertyMaxItemsError.ERROR_CODE,
			`Property '${property}' must have at most ${maxItems} items, but got ${actual}`,
		);
	}
}
