import { getCsrfToken } from "next-auth/react";

/**
 * Auth.js's client signIn redirects to its error page when provider discovery fails, even
 * with redirect disabled. Keep the user on the form so an interrupted request can be retried
 * or a committed account change can be confirmed without submitting it again.
 */
export async function signInWithCredentials(
	username: string,
	password: string,
	remember = false,
): Promise<"signed_in" | "rejected" | "unavailable"> {
	try {
		const csrfToken = await getCsrfToken();
		if (!csrfToken) return "unavailable";
		const response = await fetch("/api/auth/callback/credentials", {
			body: new URLSearchParams({
				callbackUrl: "/",
				csrfToken,
				password,
				remember: String(remember),
				username,
			}),
			headers: { "X-Auth-Return-Redirect": "1" },
			method: "POST",
			redirect: "error",
		});
		if (!response.ok) return "unavailable";
		const result = await response.json();
		if (
			!result ||
			typeof result !== "object" ||
			!("url" in result) ||
			typeof result.url !== "string"
		) {
			return "unavailable";
		}
		const url = new URL(result.url);
		if (url.searchParams.get("error") === "CredentialsSignin") {
			return url.searchParams.get("code") === "unavailable" ? "unavailable" : "rejected";
		}
		return url.pathname === "/" && !url.searchParams.has("error") ? "signed_in" : "unavailable";
	} catch {
		return "unavailable";
	}
}
