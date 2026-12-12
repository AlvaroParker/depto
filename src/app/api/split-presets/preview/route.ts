import { NextResponse } from "next/server";
import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { PreviewSchema, readPresetCatalog } from "@/lib/db/split-presets";
import { allocateSplitPreset } from "@/lib/split-presets";

export async function POST(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const parsed = PreviewSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await readPresetCatalog(auth.actor);
	if (result.err) return databaseErrorResponse();
	const { id, version, amountMinor } = parsed.data;
	const preset = result.val.presets.find((p) => p.id === id && p.version === version);
	if (!preset)
		return NextResponse.json(
			{ message: "La división cambió o ya no existe. Recarga la página." },
			{ status: 409 },
		);
	try {
		return NextResponse.json(allocateSplitPreset(preset, amountMinor, result.val.people));
	} catch (error) {
		return NextResponse.json(
			{ message: error instanceof Error ? error.message : "Revisa la división." },
			{ status: 409 },
		);
	}
}
