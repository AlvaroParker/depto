import { NextResponse } from "next/server";
import type { AgreementResult } from "@/lib/db/settlement-actions";
import { forbiddenResponse } from "./server";

const headers = { "Cache-Control": "private, no-store" };

export function agreementResponse(result: AgreementResult) {
	if (result.err)
		return NextResponse.json(
			{
				message:
					"No pudimos confirmar el resultado. Revisa Tus acuerdos o reintenta la misma operación.",
			},
			{ headers, status: 503 },
		);
	switch (result.val.kind) {
		case "saved":
			return NextResponse.json({ id: result.val.id, replayed: result.val.replayed }, { headers });
		case "forbidden":
			return forbiddenResponse();
		case "not_found":
			return NextResponse.json(
				{ message: "No encontramos este acuerdo en tu casa." },
				{ headers, status: 404 },
			);
		case "changed":
			return NextResponse.json(
				{
					code: "SETTLEMENT_CHANGED",
					message:
						"La propuesta ya no está disponible. Revisa los saldos y acuerdos actuales antes de continuar.",
				},
				{ headers, status: 409 },
			);
	}
}
