import type { DefaultSession } from "next-auth";

// Sessions identify the account only. Household access is resolved from current memberships on
// every request, so removing a member takes effect without waiting for the session to expire.
declare module "next-auth" {
	interface User {
		displayName: string;
		tokenExpiresAt: number;
		sessionId: string;
		username: string;
	}

	interface Session {
		storageUnavailable?: boolean;
		recoveryEmailVerified: boolean;
		remembered: boolean;
		sessionId: string;
		user: {
			displayName: string;
			id: string;
			username: string;
		} & DefaultSession["user"];
	}
}

declare module "next-auth/jwt" {
	interface JWT {
		storageUnavailable?: boolean;
		displayName: string;
		recoveryEmailVerified?: boolean;
		remembered?: boolean;
		/** Current idle expiry reported to the client, in epoch milliseconds. */
		sessionExpiresAt?: number;
		/** Fixed deadline set at sign-in, in epoch milliseconds. */
		tokenExpiresAt?: number;
		sessionId?: string;
		sessionVersion?: "revocable";
		username: string;
	}
}
