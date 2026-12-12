import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { changeSplitPreset, PresetChangeSchema } from "@/lib/db/split-presets";

export async function POST(request: Request) {
	const auth = await authorizeHouseholdAdmin(request);
	if (!auth.allowed) return auth.response;
	const command = PresetChangeSchema.safeParse(await request.json().catch(() => null));
	if (!command.success) return validationErrorResponse(command.error);
	const result = await changeSplitPreset(auth.actor, command.data);
	if (result.err) return databaseErrorResponse();
	if (!result.val)
		return NextResponse.json(
			{
				message:
					"Revisa si el nombre o la sugerencia ya están en uso. Si cambió la casa o la división, recarga la página.",
			},
			{ status: 409 },
		);
	return NextResponse.json(result.val);
}
