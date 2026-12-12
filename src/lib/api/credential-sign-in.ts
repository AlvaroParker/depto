import { getCsrfToken } from "next-auth/react";

/**
 * After an account change the UI must be able to confirm the change even if sign-in fails.
 * Auth.js's client signIn redirects to its error page when provider discovery fails, even
 * with redirect disabled. Submit directly to our configured Auth.js credentials callback.
 */
export async function signInAfterAccountChange(
	username: string,
	password: string,
): Promise<boolean> {
	try {
		const csrfToken = await getCsrfToken();
		if (!csrfToken) return false;
		const response = await fetch("/api/auth/callback/credentials", {
			body: new URLSearchParams({ callbackUrl: "/", csrfToken, password, username }),
			headers: { "X-Auth-Return-Redirect": "1" },
			method: "POST",
			redirect: "error",
		});
		if (!response.ok) return false;
		const result = await response.json();
		if (!result || typeof result !== "object" || !("url" in result)) return false;
		return typeof result.url === "string" && new URL(result.url).pathname === "/";
	} catch {
		return false;
	}
}
