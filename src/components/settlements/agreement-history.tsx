import Link from "next/link";
import type { Agreement } from "@/lib/db/settlements";
import { formatDateTime, formatMoney } from "@/lib/util/format";

/** Open, but the debts changed since it was proposed. Anyone in it can close it. */
export function isStale(a: Agreement) {
	return !a.appliedAt && !a.closedAt && !!a.blocker;
}

export function agreementStatus(a: Agreement) {
	if (a.payerId) {
		if (a.reversedAt) return "Acuerdo de pago deshecho";
		if (a.appliedAt && a.kind === "offset") return "Pago por acuerdo registrado";
		if (a.kind === "offset" && a.approvedAt && a.closedAt)
			return "Acuerdo cerrado sin ajustar deudas";
		if (a.kind === "offset" && a.approvedAt && !a.closedAt) return "Falta revisar el pago";
	}
	if (a.reversedAt) return "Compensación deshecha";
	if (a.appliedAt) return a.kind === "offset" ? "Compensación aplicada" : "Reversa aplicada";
	if (a.closeReason === "declined") return "Propuesta rechazada";
	if (a.closeReason === "withdrawn") return "Propuesta retirada";
	if (a.blocker || a.closeReason === "outdated") return "Propuesta desactualizada";
	return a.agreedAt ? "Faltan respuestas" : "Falta tu respuesta";
}

export function RedirectSummary({
	agreement: a,
	who,
	viewerId,
}: {
	agreement: Agreement;
	who: (id: string) => string;
	viewerId: string;
}) {
	if (!a.payerId || !a.recipientId) return null;
	const payer = who(a.payerId);
	const recipient = who(a.recipientId);
	const reversal = a.kind === "reversal";
	const open = !a.appliedAt && !a.closedAt;
	return (
		<div className="mt-4 grid max-w-prose gap-1">
			<p className="font-semibold tabular-nums">
				Una transferencia de {formatMoney(a.amountMinor)} de {payer} a {recipient}
			</p>
			{reversal ? (
				<p>
					{a.appliedAt
						? `Se conservó la transferencia y las deudas volvieron a aumentar el ${formatDateTime(a.appliedAt)}`
						: a.closedAt
							? "Se cerró esta solicitud sin modificar las deudas."
							: "La transferencia se conserva. Las deudas solo vuelven a aumentar si todos aceptan la reversa."}
				</p>
			) : a.appliedAt ? (
				<p>
					El pago redujo cada deuda en {formatMoney(a.amountMinor)} el {formatDateTime(a.appliedAt)}
				</p>
			) : a.closedAt ? (
				<p>
					Se cerró el {formatDateTime(a.closedAt)} sin reducir las deudas.{" "}
					{a.paymentDecision === "unapplied" &&
						"La transferencia se guardó sin aplicarla a los gastos."}
					{a.paymentDecision === "recorded" &&
						"El pago ya estaba registrado. Se conservó sin cambios."}
					{a.paymentDecision === "not_sent" &&
						"La persona que iba a pagar indicó que no envió el dinero."}
				</p>
			) : a.approvedAt ? (
				<p className="text-pending-strong">
					{a.blocker
						? "Las deudas cambiaron. No hagas la transferencia."
						: "Todos aceptaron. Aún no se descontó nada."}{" "}
					{a.payerId === viewerId
						? "Revisa si ya pagaste antes de transferir dinero."
						: `Falta que ${payer} confirme si pagó.`}
				</p>
			) : (
				<p>
					{a.blocker
						? "Esta propuesta ya no se puede aplicar."
						: "Esperen a que todos acepten antes de transferir dinero."}{" "}
					Ningún saldo cambió.
				</p>
			)}
			{open && (reversal || !a.approvedAt) && (
				<p className="text-ink-muted">
					La revisión del acuerdo no está disponible por el momento.{" "}
					{a.payerId === viewerId && !reversal ? "No repitas el pago." : ""}
				</p>
			)}
			{a.paymentId && (
				<Link
					className="text-accent-strong inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
					prefetch={false}
					href={`/transfers/${encodeURIComponent(a.paymentId)}`}
				>
					Ver transferencia
				</Link>
			)}
		</div>
	);
}

export function AgreementHistory({ agreements }: { agreements: Agreement[] }) {
	if (!agreements.length) return null;
	return (
		<section aria-labelledby="agreements" className="mt-7">
			<h2 className="font-display scroll-mt-6 text-2xl font-semibold" id="agreements" tabIndex={-1}>
				Tus acuerdos
			</h2>
			<ul className="divide-line mt-2 divide-y">
				{agreements.map((a) => (
					<li key={a.id}>
						<Link
							href={`/settlements/${encodeURIComponent(a.id)}`}
							prefetch={false}
							className="hover:bg-ink/5 focus-visible:outline-accent block py-3"
						>
							<span className="flex flex-wrap justify-between gap-x-3 font-semibold">
								<span className="text-accent-strong underline underline-offset-4">
									{agreementStatus(a)}
								</span>
								<span className="tabular-nums">{formatMoney(a.amountMinor)}</span>
							</span>
							<span className="text-ink-muted text-xs">
								{a.kind === "reversal"
									? "Solicitud de reversa"
									: a.payerId
										? "Pago por acuerdo"
										: "Propuesta de compensación"}{" "}
								· {formatDateTime(a.proposedAt)}
								{isStale(a) ? " · Ya no se puede aceptar" : ""}
							</span>
						</Link>
					</li>
				))}
			</ul>
		</section>
	);
}
