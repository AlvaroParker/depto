import { Check } from "lucide-react";
import { IssueStatement } from "@/components/departures/issue-statement";
import { disclosure, heading, nameOf, type Names, panel } from "@/components/departures/parts";
import type { DepartureScope } from "@/lib/api/departures";
import type {
	DepartureAccounts,
	FinalStatement,
	FinalStatementSnapshot,
	StatementAgreement,
	StatementReview,
} from "@/lib/types/departure";
import { formatExpenseDate as date, formatMoney as money } from "@/lib/util/format";
import { santiagoDay } from "@/lib/util/monthly-statement";
import { joinNames } from "@/lib/util/departure";

interface FinalStatementsProps {
	accounts: DepartureAccounts;
	names: Names;
	review: StatementReview | null;
	scope: DepartureScope;
	statements: FinalStatement[];
}

/**
 * Numbered copies of what was open on a given day. They document the accounts but never move them,
 * so each line also shows what is left of it today.
 */
export function FinalStatements({
	accounts,
	names,
	review,
	scope,
	statements,
}: FinalStatementsProps) {
	const own = names.subjectId === names.viewerId;
	const current = review?.kind === "review" ? review : null;
	const kept = statements.find(({ reviewToken }) => reviewToken === current?.reviewToken);
	const totals = ({ dueMinor, owedMinor }: FinalStatementSnapshot) =>
		`${own ? "Debías" : "Debía"} ${money(owedMinor)} · ${own ? "Te debían" : "Le debían"} ${money(dueMinor)}`;
	return (
		<section aria-labelledby="statements-title" className="mt-10">
			<h2 className={heading} id="statements-title">
				Estado final
			</h2>
			<p className="text-ink-muted mt-1 max-w-prose">
				Guarda una copia con fecha de lo que ves en esta página, para compararla después. No paga ni
				cierra nada: los saldos siguen al día.
			</p>
			{review?.kind === "unsupported_currency" ? (
				<p className={`${panel} mt-4 max-w-prose py-4`}>
					No se puede guardar un estado final nuevo, porque hay gastos o transferencias en otra
					moneda y Depto solo suma pesos chilenos.
				</p>
			) : null}
			{current ? (
				<div className={`${panel} mt-4 py-4`}>
					<dl className="grid gap-x-8 gap-y-1 sm:max-w-md">
						<Total label={own ? "Debes" : "Debe"} value={current.snapshot.owedMinor} />
						<Total label={own ? "Te deben" : "Le deben"} value={current.snapshot.dueMinor} />
					</dl>
					<Month snapshot={current.snapshot} />
					{kept ? (
						<p className="text-positive-strong mt-3 flex min-h-11 items-center gap-2 font-semibold">
							<Check aria-hidden className="shrink-0" size={16} /> El estado final n.º {kept.number}{" "}
							ya guarda esto.
						</p>
					) : (
						<IssueStatement
							issued={statements.length > 0}
							reviewToken={current.reviewToken}
							scope={scope}
						/>
					)}
				</div>
			) : null}
			{statements.map(({ id, issuedAt, issuedByName, number, snapshot }) => (
				<details className="border-line border-b" key={id}>
					<summary className={disclosure}>
						Estado final n.º {number} · {date(santiagoDay(issuedAt))}
					</summary>
					<div className="pb-5">
						<p className="font-semibold">{totals(snapshot)}</p>
						<p className="text-ink-muted">
							Con salida el {date(snapshot.departureOn)}. Lo guardó {issuedByName}.
						</p>
						{snapshot.lines.length ? (
							<table className="mt-3 w-full table-fixed text-right [&_td]:py-2 [&_td]:pl-2 [&_th]:py-2">
								<caption className="sr-only">
									Pendiente al guardar el estado final y pendiente hoy
								</caption>
								<thead className="border-line border-b">
									<tr>
										<th className="w-1/2 text-left" scope="col">
											Gasto
										</th>
										<th scope="col">Ese día</th>
										<th scope="col">Hoy</th>
									</tr>
								</thead>
								<tbody className="divide-line divide-y align-top">
									{snapshot.lines.map((line) => {
										const today = accounts.lines.find(({ shareId }) => shareId === line.shareId);
										const owes = line.debtorId === names.subjectId;
										const other = owes ? line.creditorId : line.debtorId;
										const otherName =
											other === names.viewerId
												? "ti"
												: (snapshot.people.find(({ id: person }) => person === other)?.name ??
													nameOf(names, other));
										return (
											<tr key={line.shareId}>
												<th className="text-left font-normal" scope="row">
													<span className="font-semibold">{line.name}</span>
													<span className="text-ink-muted block">
														{owes ? (own ? "Debes a" : "Debe a") : own ? "Te debe" : "Le debe"}{" "}
														{otherName}
													</span>
												</th>
												<td>{money(line.remainingMinor)}</td>
												<td className="font-semibold">
													{!today ? (
														<span className="text-pending-strong">Ya no está</span>
													) : today.remainingMinor ? (
														money(today.remainingMinor)
													) : (
														<span className="text-positive-strong">
															{today.settledMinor ? "Saldado" : "Pagado"}
														</span>
													)}
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						) : (
							<p className="mt-3">No había nada pendiente.</p>
						)}
						<KeptAgreements agreements={snapshot.agreements} viewerId={names.viewerId} />
						<Month snapshot={snapshot} />
					</div>
				</details>
			))}
		</section>
	);
}

/** The agreements that were in force or open that day. Their amounts are already in the table. */
function KeptAgreements({
	agreements,
	viewerId,
}: {
	agreements: StatementAgreement[];
	viewerId: string;
}) {
	if (!agreements.length) return null;
	return (
		<div className="mt-3">
			<h3 className="font-semibold">Acuerdos entre varias personas ese día</h3>
			<ul className="text-ink-muted mt-1">
				{agreements.map(({ id, lines, payment, people, status, undoRequested }) => {
					const others = joinNames(
						people.filter((person) => person.id !== viewerId).map(({ name }) => name),
					);
					const settled = lines.reduce((sum, { amountMinor }) => sum + amountMinor, 0);
					return (
						<li key={id}>
							Con {others}:{" "}
							{status === "applied"
								? `había descontado ${money(settled)} de estas cuentas${payment ? `, con una transferencia de ${money(payment.amountMinor)}` : ", sin transferencias"}${undoRequested ? ". Alguien había pedido deshacerlo" : ""}.`
								: "no estaba aplicado, así que no cambió nada."}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function Total({ label, value }: { label: string; value: number }) {
	return (
		<div className="flex justify-between gap-4">
			<dt>{label}</dt>
			<dd className="shrink-0 font-semibold whitespace-nowrap">{money(value)}</dd>
		</div>
	);
}

type Balance = FinalStatementSnapshot["month"]["owed"]["closing"];

function balance({ amountMinor, beforeUndatedMinor, minimumMinor }: Balance) {
	return amountMinor === null
		? `${money(minimumMinor)} a ${money(beforeUndatedMinor)}`
		: money(amountMinor);
}

function Month({ snapshot }: { snapshot: FinalStatementSnapshot }) {
	const { due, month, owed } = snapshot.month;
	const label = new Date(`${month}-01T00:00:00Z`).toLocaleDateString("es-CL", {
		month: "long",
		timeZone: "UTC",
		year: "numeric",
	});
	const rows = [
		["Saldo inicial", balance(owed.opening), balance(due.opening)],
		["Por gastos", money(owed.incurredMinor), money(due.incurredMinor)],
		["Abonos", money(owed.appliedMinor), money(due.appliedMinor)],
		...(owed.offsetMinor || due.offsetMinor
			? [["Por compensaciones", money(owed.offsetMinor), money(due.offsetMinor)]]
			: []),
		...(owed.redirectedMinor || due.redirectedMinor
			? [["Por acuerdos de pago", money(owed.redirectedMinor), money(due.redirectedMinor)]]
			: []),
		["Saldo final", balance(owed.closing), balance(due.closing)],
	];
	return (
		<details className="mt-2">
			<summary className={disclosure}>Cómo fue {label}</summary>
			<table className="w-full max-w-md table-fixed text-right [&_td]:py-1.5 [&_td]:pl-2 [&_th]:py-1.5">
				<caption className="sr-only">Movimientos de {label}</caption>
				<thead>
					<tr className="border-line border-b">
						<th className="text-left" scope="col">
							{label}
						</th>
						<th scope="col">Por pagar</th>
						<th scope="col">Por recibir</th>
					</tr>
				</thead>
				<tbody>
					{rows.map(([title, mine, theirs]) => (
						<tr key={title}>
							<th className="text-left font-normal" scope="row">
								{title}
							</th>
							<td>{mine}</td>
							<td>{theirs}</td>
						</tr>
					))}
				</tbody>
			</table>
		</details>
	);
}
