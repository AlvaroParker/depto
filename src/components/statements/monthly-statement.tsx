import Link from "next/link";
import type { ReactNode } from "react";
import { formatExpenseDate as date, formatMoney as money } from "@/lib/util/format";
import {
	type ExpenseChange,
	type MonthlyStatement,
	type StatementPayment,
	santiagoDay,
} from "@/lib/util/monthly-statement";

type Props = { statement: MonthlyStatement };
type Balance = MonthlyStatement["owed"]["opening"];

const heading = "font-display text-2xl font-semibold leading-tight";
const hint = "text-ink-muted leading-5";
const disclosure =
	"text-accent-strong cursor-pointer py-3 font-semibold hover:underline focus-visible:outline-accent";

function person(statement: MonthlyStatement, id: string) {
	if (id === statement.participantId) return "Tú";
	const member = statement.people.find((p) => p.id === id);
	return member ? member.name + (member.active ? "" : " (exintegrante)") : "Exintegrante";
}

function ExpenseLink({ id, name }: { id: string; name: string }) {
	return (
		<Link
			className="decoration-line-strong hover:decoration-accent font-semibold underline underline-offset-4"
			href={"/expenses/" + encodeURIComponent(id)}
			prefetch={false}
		>
			{name}
		</Link>
	);
}

function BalanceValue({ value }: { value: Balance }) {
	if (value.amountMinor !== null) return money(value.amountMinor);
	return (
		<span className="text-pending-strong">
			Incierto
			<span className="block text-xs font-medium">
				{money(value.minimumMinor)} a {money(value.beforeUndatedMinor)}
			</span>
		</span>
	);
}

function BalanceTable({ statement }: Props) {
	const { owed, due } = statement;
	return (
		<table className="w-full table-fixed text-right tabular-nums [&_td]:py-2 [&_td]:pl-1 [&_th]:py-2">
			<caption className="sr-only">Saldos del mes en pesos chilenos</caption>
			<thead>
				<tr className="border-line border-b">
					<th scope="col" className="text-left">
						Saldos
					</th>
					<th scope="col" className="text-accent-strong">
						Debes
					</th>
					<th scope="col" className="text-positive-strong">
						Te deben
					</th>
				</tr>
			</thead>
			<tbody className="[&_th]:text-left [&_th]:font-normal">
				<tr>
					<th scope="row">Saldo inicial</th>
					<td>
						<BalanceValue value={owed.opening} />
					</td>
					<td>
						<BalanceValue value={due.opening} />
					</td>
				</tr>
				<tr>
					<th scope="row">Por gastos</th>
					<td>
						{owed.incurredMinor > 0 && "+"}
						{money(owed.incurredMinor)}
					</td>
					<td>
						{due.incurredMinor > 0 && "+"}
						{money(due.incurredMinor)}
					</td>
				</tr>
				<tr>
					<th scope="row">Abonos</th>
					<td>
						{owed.appliedMinor > 0 && "−"}
						{money(owed.appliedMinor)}
					</td>
					<td>
						{due.appliedMinor > 0 && "−"}
						{money(due.appliedMinor)}
					</td>
				</tr>
			</tbody>
			<tfoot>
				<tr className="border-line-strong border-t font-bold sm:text-lg">
					<th scope="row" className="text-left">
						Saldo final
					</th>
					<td>
						<BalanceValue value={owed.closing} />
					</td>
					<td>
						<BalanceValue value={due.closing} />
					</td>
				</tr>
			</tfoot>
		</table>
	);
}

export function StatementBalances({ statement }: Props) {
	const { owed, due, counterparties } = statement;
	const uncertain = owed.closing.undatedMinor || due.closing.undatedMinor;
	return (
		<section
			aria-label="Saldos del mes"
			className="border-line bg-paper mt-5 rounded-2xl border px-4 py-3 sm:px-6 sm:py-4"
		>
			<BalanceTable statement={statement} />
			{Boolean(uncertain) && (
				<p className="text-pending-strong bg-pending/10 my-2 rounded-lg p-3 leading-5">
					Faltan fechas de pago. El saldo depende de si esos abonos ocurrieron antes o después del
					corte.
				</p>
			)}
			{counterparties.length > 0 && (
				<details className="border-line mt-1 border-t">
					<summary className={disclosure}>Ver saldo por persona</summary>
					<p className="text-ink-muted mb-4 max-w-prose">
						En cada columna, los gastos suman deuda y los abonos aplicados la reducen. Lo que debes
						y lo que te deben se mantienen por separado.
					</p>
					{counterparties.map((other) => (
						<section key={other.participantId} className="border-line border-t py-4">
							<h2 className={heading}>{person(statement, other.participantId)}</h2>
							<p className="mt-1 flex flex-wrap gap-x-5 font-semibold">
								<span>
									Debes al cierre · <BalanceValue value={other.owed.closing} />
								</span>
								<span>
									Te debe al cierre · <BalanceValue value={other.due.closing} />
								</span>
							</p>
							<ul className="divide-line mt-1 divide-y">
								{other.lines.map(({ share, applications, closing, uncoveredMinor }) => (
									<li key={share.shareId} className="py-3">
										<ExpenseLink id={share.expenseId} name={share.name} /> ·{" "}
										{date(share.expenseDate)}
										<p>
											{share.payerId === statement.participantId ? "Adelantaste" : "Te adelantaron"}{" "}
											{money(share.shareMinor)} · Pendiente hoy {money(share.remainingMinor)}
										</p>
										{applications.map((a) => (
											<p className={hint} key={a.allocationId}>
												Abono de {money(a.amountMinor)} ·{" "}
												{a.paidOn ? date(a.paidOn) : "Sin fecha de pago"}
												{a.effectiveOn &&
													a.effectiveOn !== a.paidOn &&
													" · Aplicado el " + date(a.effectiveOn)}
											</p>
										))}
										{uncoveredMinor > 0 && (
											<p className="text-pending-strong">
												{money(uncoveredMinor)} pagados sin transferencia asociada.
											</p>
										)}
										{closing.undatedMinor > 0 && (
											<p className="text-pending-strong">
												Sin fecha para el cierre · {money(closing.undatedMinor)}
											</p>
										)}
									</li>
								))}
							</ul>
						</section>
					))}
				</details>
			)}
		</section>
	);
}

function Amount({
	children,
	value,
	incomplete,
}: {
	children: ReactNode;
	value: number;
	incomplete?: boolean;
}) {
	return (
		<div className="flex flex-wrap justify-between gap-x-3 py-1">
			<dt>{children}</dt>
			<dd className="ml-auto text-right font-semibold">
				{incomplete && "Al menos "}
				{money(value)}
			</dd>
		</div>
	);
}

const sources = {
	exact: "Monto exacto",
	bulk: "Pago de varios gastos",
	mark: "Marcado como pagado",
	initial: "Pagado al crear el gasto",
};
const reasons = {
	reopened: "parte reabierta",
	released: "pago liberado",
	expense_edited: "gasto corregido",
	voided: "pago anulado",
};

function Payments({ statement, payments }: Props & { payments: StatementPayment[] }) {
	return (
		<ul className="divide-line divide-y">
			{payments.map((payment) => {
				const sent = payment.debtorId === statement.participantId;
				const other = person(statement, sent ? payment.creditorId : payment.debtorId);
				return (
					<li key={payment.id} className="py-3">
						<div className="flex flex-wrap justify-between gap-x-3 font-semibold">
							<span>
								{sent ? "A " : "De "}
								{other}
							</span>
							<span className="ml-auto">
								{payment.evidence === "reconstructed_unverified" && "Al menos "}
								{money(payment.amountMinor)}
							</span>
						</div>
						<p>
							{payment.paidOn ? "Pago del " + date(payment.paidOn) : "Sin fecha de pago"} ·{" "}
							{sources[payment.source]}
						</p>
						<p className={hint}>Registro del {date(santiagoDay(payment.recordedAt))}</p>
						{payment.evidence !== "recorded" && (
							<p className="text-pending-strong">
								Reconstruido a partir de las partes pagadas.
								{payment.evidence === "reconstructed_unverified" &&
									" El monto original pudo ser mayor."}
							</p>
						)}
						{payment.voidedAt && (
							<p className="text-danger-strong">
								Anulado el {date(santiagoDay(payment.voidedAt))}. Se excluye de los pagos.
							</p>
						)}
						{payment.unappliedMinor > 0 && (
							<p className="text-pending-strong">Sin aplicar · {money(payment.unappliedMinor)}</p>
						)}
						{payment.allocations.map((a) => (
							<div key={a.id} className="mt-2">
								{a.deletedAt ? (
									a.expenseName + " (eliminado)"
								) : (
									<ExpenseLink id={a.expenseId} name={a.expenseName} />
								)}{" "}
								· {date(a.expenseDate)}
								<p className={hint}>
									{money(a.amountMinor)} ·{" "}
									{a.releasedAt
										? "Liberado el " +
											date(santiagoDay(a.releasedAt)) +
											(a.releaseReason ? " (" + reasons[a.releaseReason] + ")" : "")
										: a.deletedAt
											? "Retenido"
											: "Aplicado"}
									{a.appliedAt && " · Reasignado el " + date(santiagoDay(a.appliedAt))}
								</p>
							</div>
						))}
					</li>
				);
			})}
		</ul>
	);
}

const actions = {
	deleted: "Gasto eliminado",
	restored: "Gasto restaurado",
	expense_updated: "Gasto corregido",
	participant_added: "Parte agregada",
	participant_removed: "Parte retirada",
	share_updated: "Parte corregida",
};

function Change({ statement, change: c }: Props & { change: ExpenseChange }) {
	return (
		<li className="py-3">
			<strong>
				{actions[c.action]} · {c.name}
			</strong>{" "}
			· {date(santiagoDay(c.at))}
			<p>
				{c.participantId && person(statement, c.participantId) + " · "}
				{c.beforeMinor !== null && c.beforeMinor !== c.afterMinor && c.afterMinor !== null
					? money(c.beforeMinor) + " → "
					: ""}
				{money(c.afterMinor ?? c.beforeMinor!)}
				{c.beforeDate &&
					c.afterDate &&
					c.beforeDate !== c.afterDate &&
					" · " + date(c.beforeDate) + " → " + date(c.afterDate)}
				{c.oldPayer &&
					c.newPayer &&
					c.oldPayer !== c.newPayer &&
					" · Pagó " + person(statement, c.oldPayer) + " → " + person(statement, c.newPayer)}
			</p>
		</li>
	);
}

export function StatementMovements({ statement: s }: Props) {
	return (
		<>
			<div className="mt-8 grid gap-7 md:grid-cols-2 md:gap-10">
				<section className="min-w-0">
					<h2 className={heading}>Gastos del mes</h2>
					<p className={hint}>Según la fecha del gasto.</p>
					<dl className="mt-3">
						<Amount value={s.consumptionMinor}>Tu consumo</Amount>
						<Amount value={s.paidUpfrontMinor}>Pagaste en total</Amount>
						<Amount value={s.due.incurredMinor}>Adelantaste por otros</Amount>
					</dl>
					{!s.purchases.length ? (
						<p className="text-ink-muted mt-3">No participaste en gastos este mes.</p>
					) : (
						<details className="border-line mt-2 border-t">
							<summary className={disclosure}>Ver gastos ({s.purchases.length})</summary>
							<ul className="divide-line divide-y">
								{s.purchases.map((p) => (
									<li key={p.expenseId} className="py-3">
										<ExpenseLink id={p.expenseId} name={p.name} /> · {date(p.expenseDate)}
										<p>
											{p.payerId === s.participantId ? "Pagaste" : person(s, p.payerId) + " pagó"}{" "}
											{money(p.totalMinor)} · Tu parte {money(p.consumptionMinor)}
										</p>
									</li>
								))}
							</ul>
						</details>
					)}
				</section>
				<section className="min-w-0">
					<h2 className={heading}>Transferencias del mes</h2>
					<p className={hint}>Según la fecha de pago informada.</p>
					<dl className="mt-3">
						<Amount value={s.sent.datedMinor} incomplete={s.sent.datedAmountIncomplete}>
							Enviaste
						</Amount>
						<Amount value={s.received.datedMinor} incomplete={s.received.datedAmountIncomplete}>
							Recibiste
						</Amount>
					</dl>
					{s.undated.length > 0 && (
						<p className="text-pending-strong py-1">Se excluyen los pagos sin fecha.</p>
					)}
					{!s.cash.length ? (
						<p className="text-ink-muted mt-3">No hay transferencias con fecha de este mes.</p>
					) : (
						<details className="border-line mt-2 border-t">
							<summary className={disclosure}>Ver transferencias ({s.cash.length})</summary>
							<Payments statement={s} payments={s.cash} />
						</details>
					)}
				</section>
			</div>
			<section className="border-line mt-7 border-t pt-6">
				<h2 className={heading}>Ajustes y reversas</h2>
				<p className="text-ink-muted mt-1 max-w-prose">
					Los abonos pueden diferir de las transferencias del mes. Un pago puede cubrir un gasto
					anterior o aplicarse después. Liberarlo o reasignarlo cambia la deuda sin mover dinero
					otra vez.
				</p>
				{!s.adjustments.length && !s.changes.length ? (
					<p className="mt-2">Sin ajustes registrados este mes.</p>
				) : (
					<details>
						<summary className={disclosure}>Ver cambios registrados este mes</summary>
						<ul className="divide-line divide-y">
							{s.changes.map((c) => (
								<Change key={c.eventId} statement={s} change={c} />
							))}
						</ul>
						<Payments statement={s} payments={s.adjustments} />
					</details>
				)}
				{s.undated.length > 0 && (
					<details className="border-line mt-3 border-t">
						<summary className={disclosure}>
							Pagos sin fecha de todos los meses ({s.undated.length})
						</summary>
						<p className={hint}>
							La fecha de registro solo indica cuándo se anotó el pago. No sabemos en qué mes se
							movió el dinero.
						</p>
						<dl className="mt-3">
							<Amount value={s.sent.undatedMinor} incomplete={s.sent.undatedAmountIncomplete}>
								Enviados sin fecha
							</Amount>
							<Amount
								value={s.received.undatedMinor}
								incomplete={s.received.undatedAmountIncomplete}
							>
								Recibidos sin fecha
							</Amount>
						</dl>
						<Payments statement={s} payments={s.undated} />
					</details>
				)}
				{s.reserved.length > 0 && (
					<details className="border-line border-t">
						<summary className={disclosure}>
							Dinero sin aplicar o retenido hoy ({s.reserved.length})
						</summary>
						<p className={hint}>
							El dinero sin aplicar no descuenta deudas. Un gasto eliminado retiene sus abonos hasta
							que se restaure. Aquí se incluyen todos los meses.
						</p>
						<Payments statement={s} payments={s.reserved} />
					</details>
				)}
			</section>
		</>
	);
}
