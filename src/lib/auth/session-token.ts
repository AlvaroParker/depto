import "server-only";

import type { User } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { resumeAccountSession } from "@/lib/db/account-sessions";

/** Auth.js supplies a user at sign-in and only the token on subsequent session reads. */
export async function accountSessionToken({
	token,
	user,
}: {
	token: JWT;
	user?: User;
}): Promise<JWT | null> {
	if (user) {
		// Earlier Workers require a numeric version (missing means zero). They cannot check
		// revocations, so a rollback must reject every device session issued by this version.
		return {
			...token,
			displayName: user.displayName,
			tokenExpiresAt: user.tokenExpiresAt,
			sessionId: user.sessionId,
			sessionVersion: "revocable",
			username: user.username,
		};
	}

	// Cookies issued before device sessions cannot be listed or revoked.
	if (!token.sub || typeof token.sessionId !== "string") return null;
	const current = await resumeAccountSession(token.sessionId, token.sub);
	if (current.err || !current.val) return null;
	return {
		...token,
		displayName: current.val.displayName,
		recoveryEmailVerified: current.val.emailVerified,
		remembered: current.val.remembered,
		sessionExpiresAt: current.val.expiresAt.getTime(),
		username: current.val.username,
	};
}
