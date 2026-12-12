import { NextResponse } from "next/server";
import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { databaseErrorResponse } from "@/lib/api/server";
import { readPresetCatalog } from "@/lib/db/split-presets";

export async function GET(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const result = await readPresetCatalog(auth.actor);
	if (result.err) return databaseErrorResponse();
	return NextResponse.json(result.val, { headers: { "Cache-Control": "private, no-store" } });
}
