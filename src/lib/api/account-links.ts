import { NextResponse } from "next/server";

/** One answer for unknown, used, expired, and outdated links. */
export function invalidAccountLinkResponse() {
	return NextResponse.json(
		{ code: "LINK_INVALID", message: "Este enlace ya no es válido." },
		{ status: 410 },
	);
}
