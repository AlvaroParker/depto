import "server-only";

import type { Session, User } from "next-auth";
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
	// Auth.js deletes the cookie on null or a thrown error. Preserve it for a retry on
	// temporary storage failure, but do not issue a user until the row is checked again.
	if (current.err) return { ...token, storageUnavailable: true };
	if (!current.val) return null;
	return {
		...token,
		storageUnavailable: undefined,
		displayName: current.val.displayName,
		recoveryEmailVerified: current.val.emailVerified,
		remembered: current.val.remembered,
		sessionExpiresAt: current.val.expiresAt.getTime(),
		username: current.val.username,
	};
}

export function accountSessionView({ session, token }: { session: Session; token: JWT }) {
	if (token.storageUnavailable) {
		// The server-side Auth.js wrapper supplies the token as "user" unless explicitly
		// overridden. Never expose a cached identity on an unverified session.
		return { expires: session.expires, storageUnavailable: true, user: undefined };
	}
	session.recoveryEmailVerified = token.recoveryEmailVerified === true;
	session.remembered = token.remembered === true;
	session.sessionId = token.sessionId ?? "";
	if (token.sessionExpiresAt) {
		Object.assign(session, { expires: new Date(token.sessionExpiresAt).toISOString() });
	}
	session.user.id = token.sub ?? "";
	session.user.displayName =
		typeof token.displayName === "string" ? token.displayName : (session.user.name ?? "");
	session.user.username = typeof token.username === "string" ? token.username : "";
	return session;
}
