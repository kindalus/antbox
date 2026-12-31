import type { AntboxError } from "shared/antbox_error.ts";
import {
	BadRequestError,
	ForbiddenError,
	NotFoundError,
	UnauthorizedError,
} from "shared/antbox_error.ts";
import { type Either, left, right } from "shared/either.ts";
import { ValidationError } from "shared/validation_error.ts";
import type { AuthenticationContext } from "./authentication_context.ts";
import type { ConfigurationRepository } from "domain/configuration/configuration_repository.ts";
import type { UserData } from "domain/configuration/user_data.ts";
import { UserDataSchema } from "domain/configuration/user_schema.ts";
import { ADMINS_GROUP_UUID } from "domain/configuration/builtin_groups.ts";
import { BUILTIN_USERS, ROOT_USER_EMAIL } from "domain/configuration/builtin_users.ts";

export interface UserAuthenticationLookup {
	readonly email?: string;
	readonly phone?: string;
}

/**
 * UsersService - Manages users in the configuration repository
 * Separated from content management (NodeService)
 *
 * Note: Users are identified by email (email serves as UUID)
 */
export class UsersService {
	constructor(private readonly configRepo: ConfigurationRepository) {}

	async createUser(
		ctx: AuthenticationContext,
		metadata: Partial<UserData>,
	): Promise<Either<AntboxError, UserData>> {
		// Check admin permission
		if (!this.#isAdmin(ctx)) {
			return left(new ForbiddenError("Only admins can create users"));
		}

		if (!metadata.email) {
			return left(new BadRequestError("Email is required"));
		}
		if (BUILTIN_USERS.some((user) => user.email === metadata.email)) {
			return left(new BadRequestError("Cannot create builtin users"));
		}

		// Check if user already exists
		const existingOrErr = await this.configRepo.get("users", metadata.email);
		if (existingOrErr.isRight()) {
			return left(new BadRequestError(`User with email '${metadata.email}' already exists`));
		}

		const now = new Date().toISOString();
		const userData: UserData = {
			email: metadata.email,
			title: metadata.title || metadata.email,
			group: metadata.group || "",
			groups: metadata.groups || [],
			hasWhatsapp: metadata.hasWhatsapp ?? false,
			active: metadata.active ?? true,
			phone: metadata.phone,
			createdTime: now,
			modifiedTime: now,
		};

		// Validate with Zod schema
		const validation = UserDataSchema.safeParse(userData);
		if (!validation.success) {
			const errors = validation.error.issues.map((e) =>
				new BadRequestError(`${e.path.join(".")}: ${e.message}`)
			);
			return left(ValidationError.from(...errors));
		}

		return this.configRepo.save("users", userData);
	}

	async getUser(
		ctx: AuthenticationContext,
		email: string,
	): Promise<Either<AntboxError, UserData>> {
		// Check builtin users first
		const builtinUser = BUILTIN_USERS.find((u) => u.email === email);
		if (builtinUser) {
			// Root user can only be accessed by admins
			if (email === ROOT_USER_EMAIL && !this.#isAdmin(ctx)) {
				return left(new ForbiddenError("Only admins can access root user"));
			}
			return right(structuredClone(builtinUser));
		}

		const userOrErr = await this.configRepo.get("users", email);
		if (userOrErr.isLeft()) {
			return userOrErr;
		}

		// Users can access their own data, admins can access any user
		if (ctx.principal.email === email || this.#isAdmin(ctx)) {
			return userOrErr;
		}

		return left(new ForbiddenError("You can only access your own user data"));
	}

	async listUsers(
		ctx: AuthenticationContext,
	): Promise<Either<AntboxError, UserData[]>> {
		// Only admins can list all users
		if (!this.#isAdmin(ctx)) {
			return left(new ForbiddenError("Only admins can list users"));
		}

		const customUsersOrErr = await this.configRepo.list("users");

		if (customUsersOrErr.isLeft()) {
			return customUsersOrErr;
		}

		// Combine builtin users with custom users, sorted by title
		const allUsers = [...structuredClone(BUILTIN_USERS), ...customUsersOrErr.value];
		allUsers.sort((a, b) => a.title.localeCompare(b.title));

		return right(allUsers);
	}

	async updateUser(
		ctx: AuthenticationContext,
		email: string,
		metadata: Partial<UserData>,
	): Promise<Either<AntboxError, void>> {
		// Cannot update builtin users
		if (BUILTIN_USERS.some((u) => u.email === email)) {
			return left(new BadRequestError("Cannot update builtin users"));
		}

		const existingOrErr = await this.configRepo.get("users", email);
		if (existingOrErr.isLeft()) {
			return left(existingOrErr.value);
		}

		// Users can update their own data, admins can update any user
		if (ctx.principal.email !== email && !this.#isAdmin(ctx)) {
			return left(new ForbiddenError("You can only update your own user data"));
		}
		if (
			!this.#isAdmin(ctx) &&
			(metadata?.group !== undefined || metadata?.groups !== undefined ||
				metadata?.active !== undefined)
		) {
			return left(new ForbiddenError("Only admins can change user groups or account status"));
		}

		const updatedData: UserData = {
			...existingOrErr.value,
			...metadata,
			email, // Ensure email doesn't change
			createdTime: existingOrErr.value.createdTime, // Preserve creation time
			modifiedTime: new Date().toISOString(),
		};

		// Validate with Zod schema
		const validation = UserDataSchema.safeParse(updatedData);
		if (!validation.success) {
			const errors = validation.error.issues.map((e) =>
				new BadRequestError(`${e.path.join(".")}: ${e.message}`)
			);
			return left(ValidationError.from(...errors));
		}

		const result = await this.configRepo.save("users", updatedData);
		return result.isRight() ? right(undefined) : left(result.value);
	}

	async deleteUser(
		ctx: AuthenticationContext,
		email: string,
	): Promise<Either<AntboxError, void>> {
		// Check admin permission
		if (!this.#isAdmin(ctx)) {
			return left(new ForbiddenError("Only admins can delete users"));
		}

		// Cannot delete builtin users
		if (BUILTIN_USERS.some((u) => u.email === email)) {
			return left(new BadRequestError("Cannot delete builtin users"));
		}

		return this.configRepo.delete("users", email);
	}

	async findUserForAuthentication(
		lookup: UserAuthenticationLookup,
	): Promise<Either<AntboxError, UserData>> {
		if (lookup.email) {
			const lowerEmail = lookup.email.toLowerCase();
			const builtinUser = BUILTIN_USERS.find((user) => user.email.toLowerCase() === lowerEmail);
			if (builtinUser) {
				return left(new ForbiddenError("Builtin users cannot authenticate via external login"));
			}

			const userOrErr = await this.configRepo.get("users", lookup.email);
			if (userOrErr.isRight()) {
				return userOrErr.value.active
					? userOrErr
					: left(new ForbiddenError("User account is inactive"));
			}
		}

		if (!lookup.email && lookup.phone) {
			const customUsersOrErr = await this.configRepo.list("users");
			if (customUsersOrErr.isLeft()) {
				return left(customUsersOrErr.value);
			}

			const users = customUsersOrErr.value.filter((candidate) =>
				candidate.phone === lookup.phone
			);
			if (users.length > 0) {
				if (users.length !== 1) {
					return left(new UnauthorizedError());
				}
				const user = users[0];
				if (
					BUILTIN_USERS.some((builtin) =>
						builtin.email.toLowerCase() === user.email.toLowerCase()
					)
				) {
					return left(
						new ForbiddenError("Builtin users cannot authenticate via external login"),
					);
				}
				if (!user.active) {
					return left(new ForbiddenError("User account is inactive"));
				}
				return right(user);
			}
		}

		return left(
			new NotFoundError(
				`User not found for ${
					lookup.email ? `email '${lookup.email}'` : `phone '${lookup.phone}'`
				}`,
			),
		);
	}

	#isAdmin(ctx: AuthenticationContext): boolean {
		return ctx.principal.groups.includes(ADMINS_GROUP_UUID);
	}
}
