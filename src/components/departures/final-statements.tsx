import { Check } from "lucide-react";
import { IssueStatement } from "@/components/departures/issue-statement";
import {
	disclosure,
	heading,
	nameOf,
	type Names,
	panel,
	reconstructionNote,
} from "@/components/departures/parts";
import { Badge } from "@/components/ui/badge";
import type { DepartureScope } from "@/lib/api/departures";
import type {
	ChargeState,
	DepartureAccounts,
	DepartureCharge,
	FinalStatement,
	FinalStatementSnapshot,
	StatementAgreement,
	StatementReview,
} from "@/lib/types/departure";
import { formatExpenseDate as date, formatMoney as money } from "@/lib/util/format";
import { santiagoDay } from "@/lib/util/monthly-statement";
import { joinNames, reimbursement } from "@/lib/util/departure";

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
				Guarda los saldos, las cuentas y los acuerdos de la salida con sus transferencias
				relacionadas. La copia no incluye comprobantes ni pagos anulados. Guardarla no cambia los
				saldos.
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
						<h3 className="mt-4 font-semibold">Deudas ese día</h3>
						{snapshot.lines.length ? (
							<table className="mt-1 w-full table-fixed text-right [&_td]:py-2 [&_td]:pl-2 [&_th]:py-2">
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
										const otherName = savedName(
											snapshot,
											names,
											owes ? line.creditorId : line.debtorId,
										);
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
							<p className="text-ink-muted mt-1">Ninguna deuda pendiente.</p>
						)}
						<KeptAgreements agreements={snapshot.agreements} names={names} />
						<SavedTransfers names={names} snapshot={snapshot} />
						<SavedCharges names={names} snapshot={snapshot} />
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
	names: { viewerId, subjectId },
}: {
	agreements: StatementAgreement[];
	names: Names;
}) {
	if (!agreements.length) return null;
	return (
		<div className="mt-4">
			<h3 className="font-semibold">Acuerdos entre varias personas ese día</h3>
			<ul className="text-ink-muted mt-1">
				{agreements.map(({ id, lines, payment, people, status, undoRequested }) => {
					const others = joinNames(
						people.filter((person) => person.id !== subjectId).map(({ name }) => name),
					);
					const own = viewerId === subjectId;
					const reduced = (side: "debtorId" | "creditorId") =>
						lines.filter((l) => l[side] === subjectId).reduce((sum, l) => sum + l.amountMinor, 0);
					const owed = reduced("debtorId");
					const due = reduced("creditorId");
					return (
						<li key={id}>
							Acuerdo con {others}.
							{status === "applied" ? (
								<dl>
									{owed > 0 && (
										<Part
											label={own ? "Rebaja de lo que debías" : "Rebaja de lo que debía"}
											amount={money(owed)}
										/>
									)}
									{due > 0 && (
										<Part
											label={own ? "Rebaja de lo que te debían" : "Rebaja de lo que le debían"}
											amount={money(due)}
										/>
									)}
									{payment && (
										<Part
											label={
												payment.payerId === subjectId
													? "Transferencia enviada"
													: "Transferencia recibida"
											}
											amount={money(payment.amountMinor)}
										/>
									)}
								</dl>
							) : (
								" No estaba aplicado, así que no cambió nada."
							)}
							{undoRequested && " Se había pedido deshacerlo."}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

/** Who someone was in the saved copy, falling back to what the reader may already see. */
function savedName(snapshot: FinalStatementSnapshot, names: Names, id: string): string {
	if (id === names.viewerId) return "ti";
	return snapshot.people.find((person) => person.id === id)?.name ?? nameOf(names, id);
}

/**
 * The money that had moved by then and where each peso was. It already lowered the debts above, so
 * none of it is added to or taken from them.
 */
function SavedTransfers({ names, snapshot }: { names: Names; snapshot: FinalStatementSnapshot }) {
	const { transfers } = snapshot;
	if (!transfers.length) return null;
	const unused = transfers.reduce((sum, { unappliedMinor }) => sum + unappliedMinor, 0);
	return (
		<details className="mt-2">
			<summary className={disclosure}>
				Transferencias relacionadas ({transfers.length})
				{unused ? <span className="font-normal"> · {money(unused)} sin usar</span> : null}
			</summary>
			<p className="text-ink-muted max-w-prose">
				Los saldos ya descuentan lo aplicado de cada transferencia.
			</p>
			<ul className="divide-line max-w-md divide-y">
				{transfers.map((transfer) => {
					const { currency } = transfer;
					const sent = transfer.debtorId === snapshot.participantId;
					const other = savedName(snapshot, names, sent ? transfer.creditorId : transfer.debtorId);
					const unknownOriginal =
						transfer.evidence === "reconstructed_unverified" &&
						transfer.originalAmountMinor === null;
					const note = reconstructionNote(transfer);
					const beneficiary =
						transfer.debtorId === names.viewerId
							? "a tu favor"
							: `a favor de ${savedName(snapshot, names, transfer.debtorId)}`;
					return (
						<li className="py-3" key={transfer.id}>
							<div className="flex items-baseline justify-between gap-4 font-semibold">
								<span className="min-w-0 [overflow-wrap:anywhere]">
									{sent ? "A " : "De "}
									{other}
								</span>
								<span className="shrink-0 whitespace-nowrap">
									{unknownOriginal ? <span className="font-normal">Al menos </span> : null}
									{money(transfer.originalAmountMinor ?? transfer.amountMinor, currency)}
								</span>
							</div>
							<p className="text-ink-muted">
								{transfer.paidOn ? date(transfer.paidOn) : "Sin fecha de pago"} · Registrada el{" "}
								{date(santiagoDay(transfer.recordedAt))}
							</p>
							{note ? (
								<p
									className={
										transfer.evidence === "reconstructed" ? "text-ink-muted" : "text-pending-strong"
									}
								>
									{note}
								</p>
							) : null}
							<dl className="mt-1">
								{transfer.uses.map((use) => (
									<Part
										amount={money(use.amountMinor, currency)}
										key={use.allocationId}
										label={
											use.held
												? `Reservado para ${use.expenseName}, gasto eliminado`
												: `Pagaba ${use.expenseName}`
										}
									/>
								))}
								{transfer.settledMinor ? (
									<Part
										amount={money(transfer.settledMinor, currency)}
										label="Pagaba un acuerdo entre varias personas"
									/>
								) : null}
								{transfer.retiredMinor ? (
									<Part
										amount={money(transfer.retiredMinor, currency)}
										label="Se anuló o archivó"
									/>
								) : null}
								{transfer.unappliedMinor ? (
									<Part
										amount={money(transfer.unappliedMinor, currency)}
										className="text-pending-strong font-semibold"
										label="Sin usar"
									/>
								) : null}
								{transfer.creditMinor ? (
									<Part
										amount={money(transfer.creditMinor, currency)}
										className="text-ink-muted pl-4"
										label={`De eso, ${beneficiary}`}
									/>
								) : null}
							</dl>
						</li>
					);
				})}
			</ul>
		</details>
	);
}

const chargeStates: Record<
	ChargeState,
	{ label: string; tone: "neutral" | "paid" | "pending" | "settled" }
> = {
	applied: { label: "Acordada", tone: "paid" },
	declined: { label: "Rechazada", tone: "neutral" },
	expected: { label: "Por llegar", tone: "pending" },
	outdated: { label: "Había que rehacerla", tone: "pending" },
	proposed: { label: "Por acordar", tone: "pending" },
	replaced: { label: "Reemplazada", tone: "neutral" },
	withdrawn: { label: "Retirada", tone: "neutral" },
};

function chargeDay(charge: DepartureCharge): string {
	if (charge.periodStart && charge.periodEnd)
		return `Del ${date(charge.periodStart)} al ${date(charge.periodEnd)}${charge.expenseOn ? `. Fecha del gasto: ${date(charge.expenseOn)}` : ""}`;
	if (charge.expenseOn) return `Con fecha ${date(charge.expenseOn)}`;
	return `Propuesta el ${date(santiagoDay(charge.proposedAt))}`;
}

/** The signed amounts explain the original split. Only debt lines say what was still unpaid. */
function SavedReimbursement({
	charge,
	snapshot,
	names,
}: {
	charge: DepartureCharge;
	snapshot: FinalStatementSnapshot;
	names: Names;
}) {
	const { creditorId, parts, state } = charge;
	if (!creditorId || state === "outdated" || !parts.length) return null;
	const subject = snapshot.participantId;
	const receives = creditorId === subject;
	const { debts, totalMinor } = reimbursement(
		receives ? parts : parts.filter((p) => p.participantId === subject),
		creditorId,
	);
	if (!debts.length) return null;
	const label = (id: string) =>
		charge.counterparties?.find((p) => p.id === id)?.name ?? savedName(snapshot, names, id);
	const applied = state === "applied";
	const pending = snapshot.lines
		.filter((l) => l.chargeId === charge.id)
		.reduce((sum, l) => sum + l.remainingMinor, 0);
	return (
		<>
			<Part
				label={applied ? "Reembolso acordado" : "Reembolso propuesto"}
				amount={money(totalMinor)}
				className="font-semibold"
			/>
			{debts.map(({ participantId, amountMinor }) => (
				<Part
					key={participantId}
					label={receives ? `De ${label(participantId)}` : `A ${label(creditorId)}`}
					amount={money(amountMinor)}
					className="text-ink-muted pl-3"
				/>
			))}
			{applied && <Part label="Pendiente al guardar" amount={money(pending)} />}
		</>
	);
}

/** Bills and adjustments of the departure as they stood. Only agreed ones had become expenses. */
function SavedCharges({ names, snapshot }: { names: Names; snapshot: FinalStatementSnapshot }) {
	const { charges } = snapshot;
	if (!charges.length) return null;
	const own = snapshot.participantId === names.viewerId;
	return (
		<details className="mt-2">
			<summary className={disclosure}>Cuentas y ajustes de la salida ({charges.length})</summary>
			<p className="text-ink-muted max-w-prose">
				Solo las acordadas se volvieron gastos. Las demás no eran deuda.
			</p>
			<ul className="divide-line max-w-md divide-y">
				{charges.map((charge) => {
					const state = chargeStates[charge.state];
					const share = charge.parts.find((p) => p.participantId === snapshot.participantId);
					return (
						<li className="py-3" key={charge.id}>
							<div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
								<span className="min-w-0 flex-1 basis-40 font-semibold [overflow-wrap:anywhere]">
									{charge.label}
								</span>
								<Badge tone={state.tone}>{state.label}</Badge>
							</div>
							<p className="text-ink-muted">{chargeDay(charge)}</p>
							<dl className="mt-1">
								<Part
									amount={charge.totalMinor === null ? "Sin monto" : money(charge.totalMinor)}
									label="Total"
								/>
								{charge.kind === "bill" && (
									<Part
										label={own ? "Tu parte" : "Su parte"}
										amount={share ? money(share.amountMinor) : "Sin definir"}
									/>
								)}
								<SavedReimbursement charge={charge} names={names} snapshot={snapshot} />
							</dl>
						</li>
					);
				})}
			</ul>
		</details>
	);
}

function Part({
	amount,
	className = "",
	label,
}: {
	amount: string;
	className?: string;
	label: string;
}) {
	return (
		<div className={`flex items-baseline justify-between gap-4 py-0.5 ${className}`}>
			<dt className="min-w-0 [overflow-wrap:anywhere]">{label}</dt>
			<dd className="shrink-0 whitespace-nowrap">{amount}</dd>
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
