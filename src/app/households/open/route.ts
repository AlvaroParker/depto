import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { rememberHousehold } from "@/lib/api/household-responses";
import { unavailablePageResponse } from "@/lib/auth/unavailable";
import { findActiveMembership } from "@/lib/db/households";
import { safeLocalPath } from "@/lib/util/request";

/**
 * Opens a page in a specific household, for links sent outside the app (such as expense emails)
 * that must not depend on which household the browser last used.
 */
export async function GET(request: Request): Promise<Response> {
	const url = new URL(request.url);
	const next = safeLocalPath(url.searchParams.get("next"));
	const session = await auth();
	if (session?.storageUnavailable) return unavailablePageResponse();
	if (!session?.user) {
		const login = new URL("/login", url);
		login.searchParams.set("callbackUrl", `${url.pathname}${url.search}`);
		return NextResponse.redirect(login);
	}
	const householdId = url.searchParams.get("household") ?? "";
	const membership = await findActiveMembership(session.user.id, householdId);
	if (membership.err) return unavailablePageResponse();
	if (!membership.val) {
		const chooser = new URL("/households", url);
		chooser.searchParams.set("next", next);
		return NextResponse.redirect(chooser);
	}
	return rememberHousehold(NextResponse.redirect(new URL(next, url)), householdId);
}
