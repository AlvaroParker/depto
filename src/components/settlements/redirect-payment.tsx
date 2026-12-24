"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import type { RedirectReview } from "@/lib/db/redirect-payment";
import { formatDateTime, formatExpenseDate, formatMoney } from "@/lib/util/format";
import { agreementUrl, ConfirmDialog, post, useAgreementRequest } from "./agreement-actions";
import { AgreementTerms, type Term } from "./agreement-terms";

type Answer =
	| { resolution: "not_sent" }
	| { resolution: "recorded"; transferId: string }
	| { resolution: "applied" | "unapplied"; paidOn: string };

/** Only the payer receives a review. Nothing here initiates a bank transfer. */
export function RedirectPayment({
	id,
	amountMinor,
	recipient,
	review,
	terms,
	today,
	formerParticipantId,
}: {
	id: string;
	amountMinor: number;
	recipient: string;
	review: RedirectReview;
	terms: Term[];
	today: string;
	formerParticipantId?: string;
}) {
	const [answer, setAnswer] = useState<(Answer & { token: string }) | null>(null);
	const { dismiss, failure, pending, reset, send } = useAgreementRequest();
	const money = formatMoney(amountMinor);
	const stale = !!review.blocker || !!formerParticipantId;
	const former = formerParticipantId && `/former/${encodeURIComponent(formerParticipantId)}`;
	const duplicate = review.matches.length > 0 || review.unappliedMinor > 0;
	const reviewAnswer = (choice: Answer) => {
		reset();
		setAnswer({ ...choice, token: review.token });
	};
	const close = () => dismiss(() => setAnswer(null));
	const confirm = () => {
		if (!answer) return;
		send(
			() =>
				post(
					`${former ? `/api${former}/agreements` : "/api/settlements"}/${encodeURIComponent(id)}/payment`,
					answer,
				),
			(saved) => ({ url: former || agreementUrl(saved), replace: true }),
			() => setAnswer(null),
		);
	};
	const chosen =
		answer?.resolution === "recorded"
			? review.matches.find((m) => m.id === answer.transferId)
			: null;
	const dateLabel = (m: RedirectReview["matches"][number]) =>
		m.paidOn
			? `del ${formatExpenseDate(m.paidOn)}`
			: `registrada el ${formatDateTime(m.recordedAt)}`;
	const isNew = answer && "paidOn" in answer;
	return (
		<section
			className="border-line bg-paper mt-5 grid max-w-xl gap-4 rounded-2xl border p-4 sm:p-6"
			aria-labelledby={`review-${id}`}
		>
			<h2 className="font-display text-2xl font-semibold" id={`review-${id}`}>
				¿Transferiste {money} a {recipient}?
			</h2>
			{stale ? (
				<p>
					El acuerdo ya no puede cambiar las deudas. Si pagaste, deja constancia del envío sin
					descontarlo.
				</p>
			) : (
				<p>
					Si todavía vas a pagar, hazlo en tu banco y vuelve aquí. Depto solo registra lo que ya
					hiciste.
				</p>
			)}
			{duplicate && (
				<div className="text-pending-strong border-pending/30 bg-pending/10 rounded-xl border px-4 py-3">
					<h3 className="font-semibold">Comprueba si el pago ya está registrado</h3>
					{review.unappliedMinor > 0 && (
						<p>
							Ya hay {formatMoney(review.unappliedMinor)} sin aplicar con {recipient}.
						</p>
					)}
					<ul className="divide-pending/25 divide-y">
						{review.matches.map((m) => (
							<li key={m.id} className="grid justify-items-start gap-1 py-2">
								{former ? (
									<span>
										Transferencia de {money} {dateLabel(m)}
									</span>
								) : (
									<Link
										className="text-accent-strong inline-flex min-h-11 items-center underline underline-offset-4"
										prefetch={false}
										href={`/transfers/${encodeURIComponent(m.id)}`}
									>
										Ver transferencia de {money} {dateLabel(m)}
									</Link>
								)}
								{m.canLink ? (
									<Button
										variant="secondary"
										onClick={() => reviewAnswer({ resolution: "recorded", transferId: m.id })}
									>
										Es este pago
									</Button>
								) : null}
							</li>
						))}
					</ul>
				</div>
			)}
			<form
				className="grid gap-3"
				onSubmit={(event) => {
					event.preventDefault();
					// The date may have been entered before hydration attached change listeners.
					const paidOn = new FormData(event.currentTarget).get("paidOn");
					if (typeof paidOn !== "string" || !paidOn) return;
					reviewAnswer({ resolution: stale ? "unapplied" : "applied", paidOn });
				}}
			>
				<Field
					label="Fecha de la transferencia"
					type="date"
					name="paidOn"
					id={`sent-${id}`}
					max={today}
					required
				/>
				<div className="flex flex-wrap gap-2">
					<Button type="submit">{duplicate ? "Revisar otro pago" : "Revisar pago"}</Button>
					<Button
						type="button"
						variant="secondary"
						onClick={() => reviewAnswer({ resolution: "not_sent" })}
					>
						No envié el dinero
					</Button>
				</div>
			</form>
			<ConfirmDialog
				open={!!answer}
				pending={pending}
				failure={failure}
				onClose={close}
				onConfirm={confirm}
				stale={!!answer && answer.token !== review.token}
				title={isNew ? "Confirmar transferencia" : "Cerrar el acuerdo"}
				confirmLabel={
					isNew
						? answer.resolution === "applied"
							? "Registrar y aplicar"
							: "Guardar sin aplicar"
						: "Cerrar sin registrar otro pago"
				}
				description={
					isNew
						? `Transferiste ${money} a ${recipient} el ${formatExpenseDate(answer.paidOn)}.`
						: chosen
							? `La transferencia ${dateLabel(chosen)} a ${recipient} ya está registrada.`
							: `No enviaste los ${money} a ${recipient}.`
				}
			>
				{isNew && duplicate && (
					<p className="text-pending-strong font-semibold">
						Confirma solo si fue una transferencia distinta de las que ya registraste.
					</p>
				)}
				{answer?.resolution === "applied" ? (
					<>
						<AgreementTerms label="Deudas que bajarán" terms={terms} />
						<p>
							El monto se descontará de cada deuda. Para deshacer el acuerdo, todos tendrán que
							volver a aceptar.
						</p>
					</>
				) : (
					<p>
						{isNew
							? "El pago quedará guardado sin aplicarse a estas deudas. Revísalo con quien lo recibió."
							: "Se cerrará la propuesta sin modificar las deudas ni los pagos registrados."}
					</p>
				)}
			</ConfirmDialog>
		</section>
	);
}
