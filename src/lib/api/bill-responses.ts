import { databaseErrorResponse } from "./server";

export function billResponse(outcome: "saved" | "invalid" | "failed" | "conflict") {
	if (outcome === "failed") return databaseErrorResponse();
	if (outcome === "invalid")
		return Response.json(
			{ message: "Revisa el archivo. Usa JPG, PNG, WebP o PDF de hasta 10 MB." },
			{ status: 400 },
		);
	if (outcome === "conflict")
		return Response.json(
			{
				message:
					"Los datos cambiaron o el gasto ya está vinculado. Actualiza la lista y revisa la cuenta antes de volver a intentar.",
			},
			{ status: 409 },
		);
	return new Response(null, { status: 204 });
}
