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
	// The current catalog comes with every refusal. Reloading the page instead would lose the expense
	// being written.
	const refuse = (message: string) =>
		NextResponse.json({ message, catalog: result.val }, { status: 409 });
	const preset = result.val.presets.find((p) => p.id === id);
	if (!preset) return refuse("Esta división ya no existe.");
	if (preset.version !== version)
		return refuse("La división cambió. Revisa los montos actuales antes de aplicarla.");
	try {
		return NextResponse.json(allocateSplitPreset(preset, amountMinor, result.val.people));
	} catch (error) {
		return refuse(error instanceof Error ? error.message : "Revisa la división.");
	}
}
