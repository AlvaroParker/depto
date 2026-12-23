import Link from "next/link";
import type { Agreement } from "@/lib/db/settlements";
import { formatDateTime, formatMoney } from "@/lib/util/format";

/** Open, but the debts changed since it was proposed. Anyone in it can close it. */
export function isStale(a: Agreement) {
	return !a.appliedAt && !a.closedAt && !!a.blocker;
}

export function agreementStatus(a: Agreement) {
	if (a.reversedAt) return "Compensación deshecha";
	if (a.appliedAt) return a.kind === "offset" ? "Compensación aplicada" : "Reversa aplicada";
	if (a.closeReason === "declined") return "Propuesta rechazada";
	if (a.closeReason === "withdrawn") return "Propuesta retirada";
	if (a.blocker || a.closeReason === "outdated") return "Propuesta desactualizada";
	return a.agreedAt ? "Faltan respuestas" : "Falta tu respuesta";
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
								{a.kind === "reversal" ? "Solicitud de reversa" : "Propuesta de compensación"} ·{" "}
								{formatDateTime(a.proposedAt)}
								{isStale(a) ? " · Ya no se puede aceptar" : ""}
							</span>
						</Link>
					</li>
				))}
			</ul>
		</section>
	);
}
