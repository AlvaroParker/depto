import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { rememberHousehold } from "@/lib/api/household-responses";
import { unavailablePageResponse } from "@/lib/auth/unavailable";
import { getBindings } from "@/lib/db/bindings";
import { findActiveMembership } from "@/lib/db/households";
import { normalizeApplicationOrigin } from "@/lib/oauth/validation";
import { safeLocalPath } from "@/lib/util/request";

/**
 * Opens a page in a specific household, for links sent outside the app (such as expense emails)
 * that must not depend on which household the browser last used.
 */
export async function GET(request: Request): Promise<Response> {
	const url = new URL(request.url);
	// OpenNext can normalize a loopback hostname to localhost. Stay on the configured
	// site when the browser used it, including for the session cookie after sign-in.
	const configured = normalizeApplicationOrigin(getBindings().APP_BASE_URL);
	const base =
		configured && new URL(configured).host === request.headers.get("host") ? configured : url;
	const next = safeLocalPath(url.searchParams.get("next"));
	const session = await auth();
	if (session?.storageUnavailable) return unavailablePageResponse();
	if (!session?.user) {
		const login = new URL("/login", base);
		login.searchParams.set("callbackUrl", `${url.pathname}${url.search}`);
		return NextResponse.redirect(login);
	}
	const householdId = url.searchParams.get("household") ?? "";
	const membership = await findActiveMembership(session.user.id, householdId);
	if (membership.err) return unavailablePageResponse();
	if (!membership.val) {
		const chooser = new URL("/households", base);
		chooser.searchParams.set("next", next);
		return NextResponse.redirect(chooser);
	}
	return rememberHousehold(NextResponse.redirect(new URL(next, base)), householdId);
}
