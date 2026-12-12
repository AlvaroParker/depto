import type { DefaultSession } from "next-auth";

// Sessions identify the account only. Household access is resolved from current memberships on
// every request, so removing a member takes effect without waiting for the session to expire.
declare module "next-auth" {
	interface User {
		displayName: string;
		sessionExpiresAt: number;
		sessionId: string;
		sessionVersion: number;
		username: string;
	}

	interface Session {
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
		displayName: string;
		/** Epoch milliseconds. */
		sessionExpiresAt?: number;
		sessionId?: string;
		sessionVersion?: number;
		username: string;
	}
}
