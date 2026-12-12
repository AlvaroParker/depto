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
					command.data.action === "delete"
						? "La división cambió o ya se eliminó. Revisa la lista actualizada."
						: "Este intento no se guardó. Revisa los cambios en la casa y las divisiones guardadas.",
			},
			{ status: 409 },
		);
	return NextResponse.json(result.val);
}
