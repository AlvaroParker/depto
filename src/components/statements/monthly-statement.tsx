import Link from "next/link";
import type { ReactNode } from "react";
import { priorReleaseWarning } from "@/components/transfers/notice";
import { cn } from "@/lib/util/cn";
import { formatExpenseDate as date, formatMoney as money } from "@/lib/util/format";
import {
	type ExpenseChange,
	type MonthlyStatement,
	type PaymentEvent,
	paymentEvents,
	type StatementPayment,
	santiagoDay,
} from "@/lib/util/monthly-statement";

type Props = { statement: MonthlyStatement };
type Balance = MonthlyStatement["owed"]["opening"];
type Line = MonthlyStatement["counterparties"][number]["lines"][number];
type Application = Line["applications"][number];
type Offset = MonthlyStatement["offsetChanges"][number];

const heading = "font-display text-2xl font-semibold leading-tight";
const personHeading = "pt-3 font-semibold leading-5";
const hint = "text-ink-muted leading-5";
const disclosure =
	"text-accent-strong scroll-mt-6 cursor-pointer py-3 font-semibold hover:underline focus-visible:outline-accent";
const link =
	"decoration-line-strong hover:decoration-accent scroll-mt-24 underline underline-offset-4";

function person(statement: MonthlyStatement, id: string) {
	if (id === statement.participantId) return "Tú";
	const member = statement.people.find((p) => p.id === id);
	return member?.name ?? "Exintegrante";
}

function ExpenseLink({ id, name, line }: { id: string; name: string; line?: string }) {
	return (
		<Link
			className={cn(link, "font-semibold")}
			data-statement-line={line}
			href={"/expenses/" + encodeURIComponent(id)}
			prefetch={false}
		>
			{name}
		</Link>
	);
}

function paymentDescription({ amountMinor, originalAmountMinor }: StatementPayment) {
	if (originalAmountMinor === undefined) return ` por ${money(amountMinor)}`;
	const documented = `${money(amountMinor)} documentados`;
	return originalAmountMinor === null
		? ` · ${documented}, monto original en pesos desconocido`
		: ` · ${money(originalAmountMinor)} confirmados, ${documented}`;
}

/** Everyone who reads a payment here sent or received it, so they can also open its transfer. */
function PaymentLink({
	allocationId,
	description,
	id,
	paidOn,
}: {
	allocationId?: number;
	description: string;
	id: string;
	paidOn: string | null;
}) {
	return (
		<Link
			className={link}
			data-statement-line={allocationId}
			href={"/transfers/" + encodeURIComponent(id)}
			prefetch={false}
		>
			{paidOn ? (
				<>
					Pago del <span className="whitespace-nowrap">{date(paidOn)}</span>
				</>
			) : (
				"Pago sin fecha"
			)}
			<span className="sr-only">{description}</span>
		</Link>
	);
}

function AppliedPayment({
	application: a,
	expense,
}: {
	application: Application;
	expense: string;
}) {
	return (
		<>
			<PaymentLink
				allocationId={a.allocationId}
				description={` · ${money(a.amountMinor)} aplicados a ${expense}`}
				id={a.transferId}
				paidOn={a.paidOn}
			/>
			{a.effectiveOn &&
				a.effectiveOn !== a.paidOn &&
				" · Rebaja la deuda desde el " + date(a.effectiveOn)}
		</>
	);
}

function OffsetLink({ offset }: { offset: Offset }) {
	const day = santiagoDay(offset.appliedAt);
	const label = !offset.redirectRole
		? "Compensación del"
		: offset.redirectRole === "intermediary"
			? "Pago entre otras personas aplicado el"
			: "Pago directo aplicado el";
	return (
		<>
			<Link
				className={link}
				data-statement-line={offset.shareId}
				href={"/settlements/" + encodeURIComponent(offset.settlementId)}
				prefetch={false}
			>
				{label} <span className="whitespace-nowrap">{date(day)}</span>
				<span className="sr-only">
					{" "}
					por {money(offset.amountMinor)} para {offset.expenseName}
				</span>
			</Link>
			{!offset.reversedAt &&
				day !== offset.effectiveOn &&
				" · Rebaja la deuda desde el " + date(offset.effectiveOn)}
		</>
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

/** A label and its amount, always on the same line. */
function Amount({
	children,
	className,
	value,
}: {
	children: ReactNode;
	className?: string;
	value: ReactNode;
}) {
	return (
		<div className={cn("grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 py-1", className)}>
			<dt>{children}</dt>
			<dd className="text-right font-semibold">{value}</dd>
		</div>
	);
}

/** A short label and amount inside a sentence, which wrap together. */
function Labeled({ children, value }: { children: ReactNode; value: number }) {
	return (
		<span className="whitespace-nowrap">
			{children} {money(value)}
		</span>
	);
}

function BalanceTable({ statement }: Props) {
	const { owed, due } = statement;
	return (
		<table className="w-full table-fixed text-right tabular-nums [&_td]:py-1.5 [&_td]:pl-1 sm:[&_td]:py-2 [&_th]:py-1.5 sm:[&_th]:py-2">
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
				{(owed.offsetMinor > 0 || due.offsetMinor > 0) && (
					<tr>
						<th scope="row">Compensado</th>
						<td>
							{owed.offsetMinor > 0 && "−"}
							{money(owed.offsetMinor)}
						</td>
						<td>
							{due.offsetMinor > 0 && "−"}
							{money(due.offsetMinor)}
						</td>
					</tr>
				)}
				{(owed.redirectedMinor > 0 || due.redirectedMinor > 0) && (
					<tr>
						<th scope="row">Por acuerdo de pago</th>
						<td>
							{owed.redirectedMinor > 0 && "−"}
							{money(owed.redirectedMinor)}
						</td>
						<td>
							{due.redirectedMinor > 0 && "−"}
							{money(due.redirectedMinor)}
						</td>
					</tr>
				)}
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

/** Payments without any date, and amounts marked as paid that no transfer backs. */
function UndatedSources({ line }: { line: Line }) {
	return (
		<>
			{line.uncertain.map((a) => (
				<span className="block" key={a.allocationId}>
					<AppliedPayment application={a} expense={line.share.name} />
					{line.uncertain.length > 1 && " · " + money(a.amountMinor)}
				</span>
			))}
			{line.uncoveredMinor > 0 && (
				<span className="block">
					{money(line.uncoveredMinor)} pagados sin una transferencia registrada
				</span>
			)}
		</>
	);
}

/** Why the payments of the month differ from its transfers, and what makes a closing uncertain. */
function Explanation({ direction, statement }: Props & { direction: "owed" | "due" }) {
	const { applied, cashElsewhere, offsets, paid, redirectCashMinor, redirects, undated } =
		statement.explanation[direction];
	const { appliedMinor, closing, offsetMinor, redirectedMinor } = statement[direction];
	const agreements = [...offsets, ...redirects];
	const count = applied.length + agreements.length + undated.length;
	const owed = direction === "owed";
	const moved = owed ? "Enviado" : "Recibido";
	const sources = [
		{ label: moved + " y aplicado este mes", value: paid.thisMonthMinor },
		{ label: "Pagado antes, aplicado este mes", value: paid.earlierMinor },
		{ label: "Con fecha de pago posterior al mes", value: paid.laterMinor },
		{ label: "Sin fecha de pago, ya consta al cierre", value: paid.undatedMinor },
	].filter(({ value }) => value);
	const elsewhere = [
		{ label: "Aplicado en otro mes", value: cashElsewhere.otherMonthsMinor },
		{
			label: "Pagos sin gasto vigente",
			value: cashElsewhere.unappliedMinor + cashElsewhere.heldMinor + cashElsewhere.retiredMinor,
		},
	].filter(({ value }) => value);
	return (
		<section className="min-w-0">
			<h2 className="scroll-mt-24 font-semibold" data-statement-heading={direction} tabIndex={-1}>
				{owed ? "Lo que debes" : "Lo que te deben"}
			</h2>
			{statement[direction].opening.undatedMinor > 0 && paid.undatedMinor > 0 && (
				<p className={hint}>
					Partimos del saldo inicial más alto. Descontamos los abonos que ya constan al cierre,
					aunque podrían haberse pagado antes de este mes.
				</p>
			)}
			<dl>
				{appliedMinor > 0 && (
					<>
						<Amount value={"−" + money(appliedMinor)}>Abonos del mes</Amount>
						{sources.map(({ label, value }) => (
							<Amount className="text-ink-muted py-0.5 pl-3" key={label} value={money(value)}>
								{label}
							</Amount>
						))}
					</>
				)}
				{offsetMinor > 0 && (
					<Amount value={"−" + money(offsetMinor)}>Compensado sin transferir dinero</Amount>
				)}
				{redirectedMinor > 0 && (
					<Amount value={"−" + money(redirectedMinor)}>Rebaja por acuerdo de pago</Amount>
				)}
				{redirectCashMinor > 0 && (
					<Amount className="text-ink-muted" value={money(redirectCashMinor)}>
						{moved} en pagos directos este mes
					</Amount>
				)}
				{elsewhere.length > 0 && (
					<>
						<Amount value={money(elsewhere.reduce((sum, { value }) => sum + value, 0))}>
							{moved} que no rebajó deuda este mes
						</Amount>
						{elsewhere.map(({ label, value }) => (
							<Amount className="text-ink-muted py-0.5 pl-3" key={label} value={money(value)}>
								{label}
							</Amount>
						))}
					</>
				)}
			</dl>
			{undated.length > 0 && (
				<div className="text-pending-strong bg-pending/10 mt-1 rounded-lg px-3 py-2">
					<dl>
						<Amount value={money(closing.undatedMinor)}>Pagado sin fecha conocida</Amount>
					</dl>
					<p className="leading-5">
						Si todo se pagó antes del cierre, {owed ? "debes" : "te deben"}{" "}
						{money(closing.minimumMinor)}. Si nada, {money(closing.beforeUndatedMinor)}.
					</p>
				</div>
			)}
			{count > 0 && (
				<details data-statement={direction}>
					<summary className={disclosure}>
						Ver detalle por gasto
						<span className="sr-only"> de {owed ? "lo que debes" : "lo que te deben"}</span> (
						{count})
					</summary>
					{undated.length > 0 && (
						<>
							<h3 className="text-pending-strong font-semibold">Sin fecha conocida</h3>
							<dl className="divide-line mb-3 divide-y">
								{undated.map((line) => (
									<Amount
										className="py-2"
										key={line.share.shareId}
										value={money(line.closing.undatedMinor)}
									>
										<ExpenseLink
											id={line.share.expenseId}
											name={line.share.name}
											line={line.share.shareId}
										/>
										<span className="text-ink-muted block">
											<UndatedSources line={line} />
										</span>
									</Amount>
								))}
							</dl>
						</>
					)}
					{applied.length > 0 && (
						<>
							<h3 className="font-semibold">Abonos del mes</h3>
							<dl className="divide-line mb-3 divide-y">
								{applied.map((a) => (
									<Amount
										className="py-2"
										key={a.allocationId + ":" + a.effectiveOn}
										value={"−" + money(a.amountMinor)}
									>
										<ExpenseLink
											id={a.share.expenseId}
											name={a.share.name}
											line={String(a.allocationId)}
										/>
										<span className="text-ink-muted block">
											<AppliedPayment application={a} expense={a.share.name} />
										</span>
									</Amount>
								))}
							</dl>
						</>
					)}
					{agreements.length > 0 && (
						<>
							<h3 className="font-semibold">{redirects.length ? "Acuerdos" : "Compensaciones"}</h3>
							<dl className="divide-line mb-3 divide-y">
								{agreements.map((offset) => (
									<Amount
										className="py-2"
										key={offset.settlementId}
										value={"−" + money(offset.amountMinor)}
									>
										<ExpenseLink
											id={offset.expenseId}
											name={offset.expenseName}
											line={offset.settlementId}
										/>
										<span className="text-ink-muted block">
											<OffsetLink offset={offset} />
										</span>
									</Amount>
								))}
							</dl>
						</>
					)}
				</details>
			)}
		</section>
	);
}

/** One expense between two people: what the month closed with, and then what changed until today. */
function ExpenseBalance({ line, statement }: Props & { line: Line }) {
	const { applications, closing, later, laterOffsets, offsets, share } = line;
	const settled =
		closing.amountMinor === share.remainingMinor && !later.length && !laterOffsets.length;
	return (
		<li className="py-3">
			<ExpenseLink id={share.expenseId} name={share.name} line={share.shareId} /> ·{" "}
			{date(share.expenseDate)}
			<dl>
				<Amount value={<BalanceValue value={closing} />}>
					{settled ? "Al cierre y hoy" : "Al cierre"}
				</Amount>
				<div className="text-ink-muted">
					<dt className="sr-only">Cómo se llegó al cierre</dt>
					<dd className="flex flex-wrap gap-x-4">
						<Labeled value={share.shareMinor}>
							{share.payerId === statement.participantId ? "Adelantaste" : "Te adelantaron"}
						</Labeled>
						{applications
							.filter((a) => !line.uncertain.includes(a) && !later.includes(a))
							.map((a) => (
								<span key={a.allocationId + ":" + a.effectiveOn}>
									<AppliedPayment application={a} expense={share.name} />{" "}
									<span className="whitespace-nowrap">−{money(a.amountMinor)}</span>
								</span>
							))}
						{offsets.map((offset) => (
							<span key={offset.settlementId}>
								<OffsetLink offset={offset} />{" "}
								<span className="whitespace-nowrap">−{money(offset.amountMinor)}</span>
							</span>
						))}
						{closing.undatedMinor > 0 && (
							<span className="text-pending-strong basis-full">
								<UndatedSources line={line} />
							</span>
						)}
					</dd>
				</div>
				{later.map((a) => (
					<Amount key={a.allocationId + ":" + a.effectiveOn} value={"−" + money(a.amountMinor)}>
						Después del cierre · <AppliedPayment application={a} expense={share.name} />
					</Amount>
				))}
				{laterOffsets.map((offset) => (
					<Amount key={offset.settlementId} value={"−" + money(offset.amountMinor)}>
						Después del cierre · <OffsetLink offset={offset} />
					</Amount>
				))}
				{!settled && <Amount value={money(share.remainingMinor)}>Pendiente hoy</Amount>}
			</dl>
		</li>
	);
}

export function StatementBalances({ statement }: Props) {
	const { counterparties, explanation } = statement;
	// When every transfer of the month paid a debt of the same size that month, the table says it all.
	const explained = (["owed", "due"] as const).filter((direction) => {
		const { cashElsewhere, offsets, paid, redirectCashMinor, redirects, undated } =
			explanation[direction];
		return (
			offsets.length > 0 ||
			redirects.length > 0 ||
			redirectCashMinor > 0 ||
			undated.length > 0 ||
			statement[direction].appliedMinor !== paid.thisMonthMinor ||
			Object.values(cashElsewhere).some(Boolean)
		);
	});
	return (
		<section
			aria-label="Saldos del mes"
			className="border-line bg-paper mt-5 rounded-2xl border px-4 py-3 sm:px-6 sm:py-4"
		>
			<BalanceTable statement={statement} />
			{explained.length > 0 && (
				<div
					className={cn(
						"border-line mt-2 grid gap-x-10 gap-y-3 border-t pt-3",
						explained.length > 1 && "md:grid-cols-2",
					)}
				>
					{explained.map((direction) => (
						<Explanation direction={direction} key={direction} statement={statement} />
					))}
				</div>
			)}
			{counterparties.length > 0 && (
				<details className="border-line mt-1 border-t" data-statement="people">
					<summary className={disclosure}>Ver saldo por persona</summary>
					<p className={cn(hint, "mb-3 max-w-prose")}>
						Lo que debes y lo que te deben se mantienen por separado.
					</p>
					{counterparties.map((other) => (
						<section key={other.participantId} className="border-line border-t py-4">
							<h2 className="font-display text-xl leading-tight font-semibold">
								{person(statement, other.participantId)}
							</h2>
							<dl className="mt-1 font-semibold">
								<Amount value={<BalanceValue value={other.owed.closing} />}>Debes al cierre</Amount>
								<Amount value={<BalanceValue value={other.due.closing} />}>
									Te debe al cierre
								</Amount>
							</dl>
							<ul className="divide-line mt-1 divide-y">
								{other.lines.map((line) => (
									<ExpenseBalance key={line.share.shareId} line={line} statement={statement} />
								))}
							</ul>
						</section>
					))}
				</details>
			)}
		</section>
	);
}

const sources = {
	exact: "Monto exacto",
	bulk: "Pago total de lo que se debía",
	mark: "Marcado como pagado",
	initial: "Pagado al crear el gasto",
};

/** Keeps a person's name once, above their payments in one direction. */
function PaymentsByPerson({
	children,
	payments,
	statement,
}: Props & { children: (payment: StatementPayment) => ReactNode; payments: StatementPayment[] }) {
	const groups = Map.groupBy(payments, ({ creditorId, debtorId }) => debtorId + " " + creditorId);
	return [...groups].map(([people, group]) => (
		<div key={people}>
			<h3 className={personHeading}>
				{group[0].debtorId === statement.participantId
					? "A " + person(statement, group[0].creditorId)
					: "De " + person(statement, group[0].debtorId)}
			</h3>
			<ul className="divide-line divide-y">
				{group.map((payment) => (
					<li key={payment.id} className="py-3">
						{children(payment)}
					</li>
				))}
			</ul>
		</div>
	));
}

function describeEvent(event: PaymentEvent) {
	if (event.kind === "voided") return "Se anuló el pago";
	const { expenseName, releaseReason } = event.allocation;
	if (event.kind === "applied") return "Se registró para " + expenseName;
	if (event.kind === "reapplied") return "Se descontó de " + expenseName;
	if (event.allocation.decision === "archive") return "Se archivó el pago de " + expenseName;
	if (event.allocation.decision === "cancel") return "Se anuló el monto de " + expenseName;
	if (event.allocation.decision === "credit")
		return "Quedó saldo a favor al eliminar " + expenseName;
	if (releaseReason === "reopened") return expenseName + " volvió a quedar pendiente";
	if (releaseReason === "voided") return "Se anuló el pago de " + expenseName;
	if (releaseReason === "expense_edited") return "Se corrigió " + expenseName;
	return "Cambió el pago de " + expenseName;
}

function History({ events, payment }: { events: PaymentEvent[]; payment: StatementPayment }) {
	return (
		<ol className={cn(hint, "mt-1 grid gap-1")}>
			{events.map((event, index) => (
				<li key={index}>
					{date(santiagoDay(event.at))} · {describeEvent(event)}
					{event.kind !== "voided" && event.allocation.amountMinor !== payment.amountMinor && (
						<> · {money(event.allocation.amountMinor)}</>
					)}
				</li>
			))}
		</ol>
	);
}

function PaymentEvidence({ payment }: { payment: StatementPayment }) {
	if (payment.evidence === "recorded") return null;
	return (
		<p className="text-pending-strong leading-5">
			Reconstruido a partir de las partes pagadas.
			{payment.originalAmountMinor === null
				? " No se conoce el monto original en pesos."
				: payment.originalAmountMinor !== undefined &&
					` Se confirmaron ${money(payment.originalAmountMinor)}. Solo se conservan antecedentes por ${money(payment.amountMinor)}.`}
		</p>
	);
}

/** Show changes recorded in the selected period separately from the payment's lifetime. */
function Payment({
	adjustment = false,
	payment,
	statement,
}: Props & { adjustment?: boolean; payment: StatementPayment }) {
	const events = paymentEvents(payment);
	const changed = events.some(({ kind }) => kind !== "applied");
	const thisMonth = adjustment
		? events.filter(
				({ at, kind }) => kind !== "applied" && santiagoDay(at).startsWith(statement.month),
			)
		: [];
	const priorRelease = priorReleaseWarning(payment.allocations);
	return (
		<>
			<div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 font-semibold">
				<PaymentLink
					description={paymentDescription(payment)}
					id={payment.id}
					paidOn={payment.paidOn}
				/>
				<span className={cn("text-right", payment.voidedAt && "line-through")}>
					{money(payment.amountMinor)}
				</span>
			</div>
			{payment.voidedAt && (
				<p className="text-danger-strong">
					Anulado el {date(santiagoDay(payment.voidedAt))}. No cuenta como pago.
				</p>
			)}
			{payment.redirectId && (
				<Link
					className={link}
					href={"/settlements/" + encodeURIComponent(payment.redirectId)}
					prefetch={false}
				>
					Ver acuerdo de pago directo
				</Link>
			)}
			{payment.allocations
				.filter(({ releasedAt }) => !releasedAt)
				.map((a) => (
					<p key={a.id}>
						{a.deletedAt ? (
							a.expenseName + " (gasto eliminado)"
						) : (
							<>
								Aplicado a <ExpenseLink id={a.expenseId} name={a.expenseName} line={String(a.id)} />
							</>
						)}
						{a.amountMinor !== payment.amountMinor && <> · {money(a.amountMinor)}</>}
						{a.appliedAt && " · Descontado el " + date(santiagoDay(a.appliedAt))}
					</p>
				))}
			{payment.creditMinor ? <p>Saldo a favor · {money(payment.creditMinor)}</p> : null}
			<p className={hint}>
				{sources[payment.source]} · Registrado el {date(santiagoDay(payment.recordedAt))}
			</p>
			<PaymentEvidence payment={payment} />
			{priorRelease && <p className="text-pending-strong">{priorRelease}</p>}
			{changed &&
				(adjustment ? (
					<div className="mt-2">
						<p className="font-semibold">Cambios registrados este mes</p>
						<History events={thisMonth} payment={payment} />
						{events.length > thisMonth.length && (
							<details>
								<summary className={disclosure}>Ver historial completo del pago</summary>
								<History events={events} payment={payment} />
							</details>
						)}
					</div>
				) : statement.adjustments.includes(payment) ? (
					<p className={hint}>Cambió este mes. El detalle está en Ajustes y reversas.</p>
				) : (
					<details>
						<summary className={disclosure}>Ver qué pasó con este pago</summary>
						<History events={events} payment={payment} />
					</details>
				))}
		</>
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
	const reversal =
		c.action === "share_updated" && c.revertedMinor > 0 && c.beforeMinor === c.afterMinor;
	const changed = (before: string, after: string) => (
		<>
			Antes {before} · Después {after}
		</>
	);
	return (
		<li className="py-3">
			<strong>
				{reversal ? "Pago revertido" : actions[c.action]} ·{" "}
				<Link
					className={link}
					data-statement-line={c.eventId}
					href={"/expenses/" + encodeURIComponent(c.expenseId) + "/history"}
					prefetch={false}
				>
					<span className="sr-only">Historial de </span>
					{c.name}
				</Link>
			</strong>{" "}
			· {date(santiagoDay(c.at))}
			<p>
				{c.participantId && person(statement, c.participantId) + " · "}
				{reversal
					? money(c.revertedMinor)
					: c.beforeMinor !== null && c.beforeMinor !== c.afterMinor && c.afterMinor !== null
						? changed(money(c.beforeMinor), money(c.afterMinor))
						: money(c.afterMinor ?? c.beforeMinor!)}
				{c.beforeDate && c.afterDate && c.beforeDate !== c.afterDate && (
					<span className="block">Fecha · {changed(date(c.beforeDate), date(c.afterDate))}</span>
				)}
				{c.oldPayer && c.newPayer && c.oldPayer !== c.newPayer && (
					<span className="block">
						Quién pagó · {changed(person(statement, c.oldPayer), person(statement, c.newPayer))}
					</span>
				)}
			</p>
			{c.revertedMinor > 0 && (
				<p className={hint}>
					{!reversal && "Pago revertido por " + money(c.revertedMinor) + ". "}
					El historial muestra que se deshizo la marca de pago. No consta una devolución de dinero.
				</p>
			)}
		</li>
	);
}

function OffsetChange({ lines, statement }: Props & { lines: Offset[] }) {
	const [offset] = lines;
	const transferred = offset.redirectRole === "payer" || offset.redirectRole === "recipient";
	let note = "No hubo transferencia de dinero.";
	if (offset.reversedAt) {
		const effect = transferred
			? "La transferencia quedó registrada sin aplicar."
			: "Ya no se descuenta del saldo.";
		note = `Se deshizo el ${date(santiagoDay(offset.reversedAt))}. ${effect}`;
	} else if (transferred) {
		note = "La transferencia cuenta una sola vez, en el mes del pago.";
	} else if (offset.redirectRole === "intermediary") {
		note = "Este acuerdo rebaja ambas deudas. Tú no enviaste ni recibiste dinero.";
	}
	return (
		<li className="py-3">
			<strong>
				<OffsetLink offset={offset} />
			</strong>
			<dl>
				{lines.map((line) => (
					<Amount key={line.shareId} value={money(line.amountMinor)}>
						{line.debtorId === statement.participantId
							? "Tu deuda con " + person(statement, line.creditorId)
							: "Lo que te debía " + person(statement, line.debtorId)}{" "}
						· {line.expenseName}
					</Amount>
				))}
			</dl>
			<p className={hint}>{note}</p>
		</li>
	);
}

function atLeast(value: number, incomplete: boolean) {
	return (incomplete ? "Al menos " : "") + money(value);
}

export function StatementMovements({ statement: s }: Props) {
	const purchases = Map.groupBy(s.purchases, ({ payerId }) => payerId);
	const offsets = Map.groupBy(s.offsetChanges, ({ settlementId }) => settlementId);
	return (
		<>
			<div className="mt-8 grid gap-7 md:grid-cols-2 md:gap-10">
				<section className="min-w-0">
					<h2 className={heading}>Gastos del mes</h2>
					<p className={hint}>Según la fecha del gasto.</p>
					<dl className="mt-3">
						<Amount value={money(s.consumptionMinor)}>Tu consumo</Amount>
						<Amount value={money(s.paidUpfrontMinor)}>Pagaste en total</Amount>
						<Amount value={money(s.due.incurredMinor)}>Adelantaste por otros</Amount>
					</dl>
					{!s.purchases.length ? (
						<p className="text-ink-muted mt-3">No participaste en gastos este mes.</p>
					) : (
						<details className="border-line mt-2 border-t" data-statement="expenses">
							<summary className={disclosure}>Ver gastos ({s.purchases.length})</summary>
							{[...purchases].map(([payerId, paid]) => (
								<div key={payerId}>
									<h3 className={personHeading}>
										{payerId === s.participantId ? "Pagaste tú" : "Pagó " + person(s, payerId)}
									</h3>
									<ul className="divide-line divide-y">
										{paid.map((p) => (
											<li key={p.expenseId} className="py-3">
												<ExpenseLink id={p.expenseId} name={p.name} /> · {date(p.expenseDate)}
												<p className="flex flex-wrap gap-x-4">
													<Labeled value={p.totalMinor}>Total</Labeled>
													<Labeled value={p.consumptionMinor}>Tu parte</Labeled>
												</p>
											</li>
										))}
									</ul>
								</div>
							))}
						</details>
					)}
				</section>
				<section className="min-w-0">
					<h2 className={heading}>Pagos del mes</h2>
					<p className={hint}>Según la fecha de pago informada.</p>
					<dl className="mt-3">
						<Amount value={atLeast(s.sent.datedMinor, s.sent.datedAmountIncomplete)}>
							Enviaste
						</Amount>
						<Amount value={atLeast(s.received.datedMinor, s.received.datedAmountIncomplete)}>
							Recibiste
						</Amount>
					</dl>
					{(s.undated.length > 0 ||
						s.owed.closing.undatedMinor > 0 ||
						s.due.closing.undatedMinor > 0) && (
						<p className="text-pending-strong py-1">Se excluyen los pagos sin fecha.</p>
					)}
					{!s.cash.length ? (
						<p className="text-ink-muted mt-3">No hay pagos con fecha de este mes.</p>
					) : (
						<details className="border-line mt-2 border-t" data-statement="cash">
							<summary className={disclosure}>Ver pagos ({s.cash.length})</summary>
							<PaymentsByPerson payments={s.cash} statement={s}>
								{(payment) => <Payment payment={payment} statement={s} />}
							</PaymentsByPerson>
						</details>
					)}
				</section>
			</div>
			<section className="border-line mt-7 border-t pt-6">
				<h2 className={heading}>Ajustes y reversas</h2>
				<p className="text-ink-muted mt-1 max-w-prose">
					Corregir un gasto o usar saldo a favor cambia la deuda sin mover dinero otra vez.
				</p>
				{!s.adjustments.length && !s.changes.length && !offsets.size ? (
					<p className="mt-2">Sin ajustes registrados este mes.</p>
				) : (
					<details data-statement="changes">
						<summary className={disclosure}>Ver cambios registrados este mes</summary>
						<ul className="divide-line divide-y">
							{[...offsets].map(([id, lines]) => (
								<OffsetChange key={id} lines={lines} statement={s} />
							))}
							{s.changes.map((c) => (
								<Change key={c.eventId} statement={s} change={c} />
							))}
						</ul>
						<PaymentsByPerson payments={s.adjustments} statement={s}>
							{(payment) => <Payment adjustment payment={payment} statement={s} />}
						</PaymentsByPerson>
					</details>
				)}
				{s.undated.length > 0 && (
					<details className="border-line mt-3 border-t" data-statement="undated">
						<summary className={disclosure}>
							Pagos sin fecha registrados este mes ({s.undated.length})
						</summary>
						<p className={hint}>
							Estos montos corresponden a lo anotado en Depto. Como no conocemos la fecha de las
							transferencias, quedan fuera del dinero enviado y recibido del mes.
						</p>
						<dl className="mt-3">
							<Amount value={money(s.sent.undatedMinor)}>Registros de envío</Amount>
							<Amount value={money(s.received.undatedMinor)}>Registros de recepción</Amount>
						</dl>
						{(s.sent.undatedAmountIncomplete || s.received.undatedAmountIncomplete) && (
							<p className="text-pending-strong">
								Hay registros incompletos. Solo sumamos los montos documentados.
							</p>
						)}
						<PaymentsByPerson payments={s.undated} statement={s}>
							{(payment) => <Payment payment={payment} statement={s} />}
						</PaymentsByPerson>
					</details>
				)}
			</section>
		</>
	);
}
