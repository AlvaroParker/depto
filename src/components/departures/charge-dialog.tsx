"use client";

import { useState } from "react";
import { Err } from "ts-results";
import {
	AdjustmentForm,
	BillForm,
	type ChargeFormProps,
} from "@/components/departures/charge-form";
import { useDialogGuard } from "@/components/departures/use-dialog-guard";
import { useRequest } from "@/components/departures/use-request";
import { Dialog } from "@/components/ui/dialog";
import { type DepartureScope, proposeBillCharge, proposeCharge } from "@/lib/api/departures";
import { ChargeInputSchema, type DepartureCharge } from "@/lib/types/departure";
import type { DepartureBill } from "@/lib/types/household-bills";

/** What is being written: a new proposal, or one that corrects another. */
export interface ChargeDraft {
	bill?: DepartureBill;
	correcting?: DepartureCharge;
	kind: DepartureCharge["kind"];
}

type ChargeDialogProps = Pick<
	ChargeFormProps,
	"defaultOthers" | "departureOn" | "kinds" | "names" | "people"
> & {
	bill?: DepartureBill;
	charges: DepartureCharge[];
	draft: ChargeDraft | null;
	onClose: () => void;
	scope: DepartureScope;
};

/**
 * What sending a correction does to the proposal it started from. Someone can answer that proposal
 * while it is being corrected, and once it is an expense another one would charge it twice.
 */
function describeOriginal(charge: DepartureCharge): ChargeFormProps["original"] {
	switch (charge.state) {
		case "expected":
			return null;
		case "applied":
			return {
				blocked: true,
				message:
					"Mientras corregías, todas las personas aceptaron esta propuesta y ya es un gasto. Enviarla de nuevo lo cobraría dos veces. Para corregirlo, propón un ajuste.",
			};
		case "replaced":
			return {
				blocked: true,
				message:
					"Mientras corregías, alguien envió otra corrección. Cierra y revísala antes de proponer la tuya.",
			};
		case "declined":
		case "withdrawn":
			return {
				blocked: false,
				message:
					"Mientras corregías, esta propuesta se cerró sin efecto. Lo que escribiste sigue aquí y se enviará como una propuesta nueva.",
			};
		default:
			return {
				blocked: false,
				message:
					"Al enviarla, la propuesta anterior deja de valer y todas las personas tienen que responder de nuevo.",
			};
	}
}

export function ChargeDialog({
	bill,
	charges,
	draft,
	onClose,
	scope,
	...context
}: ChargeDialogProps) {
	const { clear, error, pending, run } = useRequest();
	const guard = useDialogGuard({
		onClose: () => {
			clear();
			onClose();
		},
		open: draft !== null,
		pending,
	});
	// Repeating a request that got no answer must not propose the same thing twice.
	const [request, setRequest] = useState({ body: "", key: "" });
	const correcting = draft?.correcting;
	const latest = correcting && (charges.find(({ id }) => id === correcting.id) ?? correcting);
	// Refreshing the page must never retarget an open draft or turn it into a standalone charge.
	const linked = draft?.bill;
	const stale =
		linked &&
		(scope.kind !== "member" ||
			!bill ||
			linked.target.ruleId !== bill.target.ruleId ||
			linked.target.month !== bill.target.month ||
			linked.target.revision !== bill.target.revision ||
			linked.chargeId !== bill.chargeId);
	const original = stale
		? {
				blocked: true,
				message:
					"La cuenta cambió o ya no está disponible. Lo que escribiste sigue aquí. Cierra y revisa la cuenta antes de volver a proponer el reparto.",
			}
		: latest
			? describeOriginal(latest)
			: null;

	function send(terms: object) {
		if (original?.blocked) return;
		const closed = latest?.state === "declined" || latest?.state === "withdrawn";
		const proposal = { ...terms, ...(latest && !closed ? { replacesId: latest.id } : {}) };
		const body = JSON.stringify({ scope, target: linked?.target, proposal });
		const key = request.body === body ? request.key : crypto.randomUUID();
		setRequest({ body, key });
		const input = ChargeInputSchema.safeParse({ ...proposal, requestKey: key });
		run(
			async () => {
				if (!input.success) return Err({ message: input.error.issues[0].message });
				if (!linked) return proposeCharge(scope, input.data);
				if (scope.kind !== "member") return Err({ message: "Revisa la cuenta antes de enviar." });
				return proposeBillCharge({
					...linked.target,
					charge: input.data,
					departureId: scope.departureId,
				});
			},
			() => {
				setRequest({ body: "", key: "" });
				guard.discard();
			},
			input.success,
		);
	}

	const form = {
		...context,
		bill: linked,
		correcting,
		error: error?.message ?? null,
		guard,
		onSend: send,
		original,
		pending,
	};
	return (
		<Dialog
			onClose={guard.dismiss}
			open={draft !== null}
			title={
				draft?.kind !== "adjustment"
					? "Cuenta del último periodo"
					: correcting
						? "Corregir el ajuste"
						: "Proponer un ajuste"
			}
		>
			{/* Any change answers the last error, which no longer describes what is written. */}
			<div {...guard.contentProps} onInput={error ? clear : undefined}>
				{draft?.kind === "bill" ? <BillForm {...form} /> : null}
				{draft?.kind === "adjustment" ? <AdjustmentForm {...form} /> : null}
			</div>
		</Dialog>
	);
}
