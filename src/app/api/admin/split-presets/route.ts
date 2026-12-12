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
						? "No se eliminó. Otra persona cambió la división. Revísala e inténtalo de nuevo."
						: "No se guardó. Cambió algo en la casa o en las divisiones. Revisa los avisos e inténtalo de nuevo.",
			},
			{ status: 409 },
		);
	return NextResponse.json(result.val);
}
