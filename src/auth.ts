import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { z } from "zod";
import { SESSION_MAX_AGE_SECONDS } from "@/lib/const/auth";
import { authenticateCredentials } from "@/lib/auth/authenticate";
import { getSecureCookieOverride } from "@/lib/auth/cookies";
import { findAppUserById } from "@/lib/db/users";
import { getClientAddress } from "@/lib/util/request";

const signInSchema = z.object({
	password: z.string().min(8).max(128),
	username: z.string().trim().min(3).max(32),
});

export const { auth, handlers, signIn, signOut } = NextAuth({
	callbacks: {
		async jwt({ token, user }) {
			if (user) {
				token.displayName = user.displayName;
				token.sessionVersion = user.sessionVersion;
				token.username = user.username;
				return token;
			}

			if (!token.sub) return null;
			const currentUser = await findAppUserById(token.sub);
			if (currentUser.err || !currentUser.val || currentUser.val.disabledAt) return null;
			// A password change bumps the version and ends every session issued before it.
			if (currentUser.val.sessionVersion !== (token.sessionVersion ?? 0)) return null;
			token.displayName = currentUser.val.displayName;
			token.username = currentUser.val.username;
			return token;
		},
		session({ session, token }) {
			session.user.id = token.sub ?? "";
			session.user.displayName =
				typeof token.displayName === "string" ? token.displayName : (session.user.name ?? "");
			session.user.username = typeof token.username === "string" ? token.username : "";
			return session;
		},
	},
	pages: { signIn: "/login" },
	providers: [
		Credentials({
			credentials: {
				password: { label: "Contraseña", type: "password" },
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
				return {
					displayName: result.val.displayName,
					id: result.val.id,
					name: result.val.displayName,
					sessionVersion: result.val.sessionVersion,
					username: result.val.username,
				};
			},
		}),
	],
	secret: process.env.AUTH_SECRET,
	session: { maxAge: SESSION_MAX_AGE_SECONDS, strategy: "jwt" },
	trustHost: true,
	useSecureCookies: getSecureCookieOverride({
		nextjsEnv: process.env.NEXTJS_ENV,
		nodeEnv: process.env.NODE_ENV,
	}),
});
