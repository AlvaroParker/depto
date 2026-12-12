import NextAuth from "next-auth";
import { encode } from "next-auth/jwt";
import Credentials from "next-auth/providers/credentials";
import { z } from "zod";
import { SESSION_REMEMBERED_DAYS } from "@/lib/const/auth";
import { authenticateCredentials } from "@/lib/auth/authenticate";
import { getSecureCookieOverride } from "@/lib/auth/cookies";
import {
	endAccountSession,
	resumeAccountSession,
	startAccountSession,
} from "@/lib/db/account-sessions";
import { describeDevice } from "@/lib/util/device-label";
import { getClientAddress } from "@/lib/util/request";

const signInSchema = z.object({
	password: z.string().min(8).max(128),
	remember: z.string().optional(),
	username: z.string().trim().min(3).max(32),
});

export const { auth, handlers, signIn, signOut } = NextAuth({
	callbacks: {
		async jwt({ token, user }) {
			if (user) {
				token.displayName = user.displayName;
				token.tokenExpiresAt = user.tokenExpiresAt;
				token.sessionId = user.sessionId;
				// Older Workers accept only the account's numeric version (missing means zero).
				// They must reject these sessions because they cannot check device revocations.
				token.sessionVersion = "revocable";
				token.username = user.username;
				return token;
			}

			// Cookies from releases without session records cannot be listed or ended, so they expire.
			if (!token.sub || typeof token.sessionId !== "string") return null;
			// A session ends with its record, a password change, or its account being disabled.
			const current = await resumeAccountSession(token.sessionId, token.sub);
			if (current.err || !current.val) return null;
			token.displayName = current.val.displayName;
			token.recoveryEmailVerified = current.val.emailVerified;
			token.sessionExpiresAt = current.val.expiresAt.getTime();
			token.username = current.val.username;
			return token;
		},
		session({ session, token }) {
			session.recoveryEmailVerified = token.recoveryEmailVerified === true;
			session.sessionId = token.sessionId ?? "";
			if (token.sessionExpiresAt) {
				Object.assign(session, { expires: new Date(token.sessionExpiresAt).toISOString() });
			}
			session.user.id = token.sub ?? "";
			session.user.displayName =
				typeof token.displayName === "string" ? token.displayName : (session.user.name ?? "");
			session.user.username = typeof token.username === "string" ? token.username : "";
			return session;
		},
	},
	events: {
		async signOut(message) {
			if (!("token" in message) || !message.token?.sub || !message.token.sessionId) return;
			const ended = await endAccountSession(message.token.sub, message.token.sessionId);
			if (ended.err) console.error(JSON.stringify({ event: "session_end_failed" }));
		},
	},
	jwt: {
		// Server component reads update activity in D1 without issuing another browser cookie.
		// Keep the token usable until the fixed deadline. D1 enforces idle expiry on every read.
		encode: (params) =>
			encode({
				...params,
				maxAge: Math.max(1, Math.floor(((params.token?.tokenExpiresAt ?? 0) - Date.now()) / 1000)),
			}),
	},
	pages: { signIn: "/login" },
	providers: [
		Credentials({
			credentials: {
				password: { label: "Contraseña", type: "password" },
				remember: { label: "Recordar este dispositivo", type: "checkbox" },
				username: { label: "Usuario", type: "text" },
			},
			async authorize(credentials, request) {
				const parsed = signInSchema.safeParse(credentials);
				if (!parsed.success) return null;
				const result = await authenticateCredentials({
					clientAddress: getClientAddress(request),
					password: parsed.data.password,
					username: parsed.data.username,
				});
				if (result.err) {
					console.error("Credentials authentication failed because storage is unavailable.");
					return null;
				}
				if (!result.val) return null;
				const session = await startAccountSession({
					deviceLabel: describeDevice(request.headers.get("user-agent")),
					remembered: parsed.data.remember === "true",
					sessionVersion: result.val.sessionVersion,
					userId: result.val.id,
				});
				if (session.err) {
					console.error("Credentials authentication failed because storage is unavailable.");
					return null;
				}
				if (!session.val) return null;
				return {
					displayName: result.val.displayName,
					id: result.val.id,
					name: result.val.displayName,
					tokenExpiresAt: session.val.tokenExpiresAt.getTime(),
					sessionId: session.val.id,
					username: result.val.username,
				};
			},
		}),
	],
	secret: process.env.AUTH_SECRET,
	// Only bounds how long browsers keep the cookie. Each session's record decides when it ends.
	session: { maxAge: SESSION_REMEMBERED_DAYS.max * 24 * 60 * 60, strategy: "jwt" },
	trustHost: true,
	useSecureCookies: getSecureCookieOverride({
		nextjsEnv: process.env.NEXTJS_ENV,
		nodeEnv: process.env.NODE_ENV,
	}),
});
