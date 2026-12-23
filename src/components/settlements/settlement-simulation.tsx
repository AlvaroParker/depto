import Link from "next/link";
import type { ReactNode } from "react";
import type {
	SettlementOffer,
	SettlementSimulation,
	SimulationDebt,
} from "@/lib/db/settlement-simulation";
import type { SettlementPath } from "@/lib/settlement-plan";
import { cn } from "@/lib/util/cn";
import { formatExpenseDate as date, formatMoney } from "@/lib/util/format";
import { ProposeAgreement } from "./agreement-actions";
import { listNames, participantNames, relationText } from "./agreement-terms";
import { PlanDisclosure } from "./plan-disclosure";

type Props = { simulation: SettlementSimulation; viewerId: string };
type Context = Props & { debts: Map<string, SimulationDebt>; labels: Map<string, string> };

const section = "border-line mt-8 border-t pt-6";
const heading = "font-display text-2xl leading-tight font-semibold";
const hint = "text-ink-muted max-w-prose leading-5";
const disclosure =
	"text-accent-strong min-h-11 cursor-pointer py-2.5 font-semibold hover:underline focus-visible:outline-accent";
const link = "decoration-line-strong hover:decoration-accent underline underline-offset-4";

const problemText = {
	currency:
		"Hay deudas en otra moneda. Para no sumarlas como pesos chilenos, no calculamos una simplificación.",
	creditor: "En al menos un gasto, las personas del reparto y las del pago no coinciden.",
	membership:
		"Hay deudas con personas sin acceso activo a la casa. Necesitaríamos su acuerdo para incluirlas.",
};

const list = new Intl.ListFormat("es", { type: "conjunction" });

function name({ simulation, viewerId }: Props, id: string) {
	return id === viewerId ? "Tú" : (simulation.names.get(id) ?? "Exintegrante");
}

/** Who owes or pays whom, conjugated for the reader. */
function relation(props: Props, debtorId: string, creditorId: string, verb: "debe" | "pagaría") {
	const strong = (id: string) => <strong className="font-semibold">{name(props, id)}</strong>;
	if (debtorId === props.viewerId)
		return (
			<>
				Le {verb}s a {strong(creditorId)}
			</>
		);
	if (creditorId === props.viewerId)
		return (
			<>
				{strong(debtorId)} te {verb}
			</>
		);
	return (
		<>
			{strong(debtorId)} le {verb} a {strong(creditorId)}
		</>
	);
}

/** Repeated purchases with the same name and day are told apart by their order. */
function expenseLabels(debts: SimulationDebt[]) {
	const groups = Map.groupBy(debts, (d) => d.expenseName + "\n" + d.expenseDate);
	const labels = new Map<string, string>();
	for (const group of groups.values()) {
		const order = new Map<string, number>();
		for (const { expenseId } of group) {
			if (!order.has(expenseId)) order.set(expenseId, order.size + 1);
		}
		for (const debt of group) {
			labels.set(
				debt.shareId,
				order.size > 1
					? `${debt.expenseName} (compra ${order.get(debt.expenseId)})`
					: debt.expenseName,
			);
		}
	}
	return labels;
}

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
		<div className={cn("flex flex-wrap items-baseline gap-x-4", className)}>
			<dt className="min-w-0 flex-[1_1_8rem]">{children}</dt>
			<dd className="ml-auto min-w-0 text-right font-semibold tabular-nums">{value}</dd>
		</div>
	);
}

function ExpenseLink({ debt, label }: { debt: SimulationDebt; label: string }) {
	return (
		<Link
			className={cn(link, "font-semibold")}
			data-statement-line={debt.shareId}
			href={"/expenses/" + encodeURIComponent(debt.expenseId)}
			prefetch={false}
		>
			{label}
		</Link>
	);
}

/** One original share. A path only uses part of it when the amount is smaller than what remains. */
function DebtLine({
	context,
	debt,
	usedMinor,
}: {
	context: Context;
	debt: SimulationDebt;
	usedMinor?: number;
}) {
	const money = (amount: number) => formatMoney(amount, debt.currency);
	const partial = usedMinor !== undefined && usedMinor !== debt.remainingMinor;
	return (
		<Amount
			className="py-2"
			value={
				<>
					{money(usedMinor ?? debt.remainingMinor)}
					{partial && (
						<span className="text-ink-muted block text-xs font-normal">
							de {money(debt.remainingMinor)}
						</span>
					)}
				</>
			}
		>
			<span className="block">{relation(context, debt.debtorId, debt.creditorId, "debe")}</span>
			<span className="text-ink-muted">
				<ExpenseLink debt={debt} label={context.labels.get(debt.shareId)!} /> ·{" "}
				<time className="inline-block max-w-full" dateTime={debt.expenseDate}>
					{date(debt.expenseDate)}
				</time>
			</span>
		</Amount>
	);
}

function Agreement({ context, ids }: { context: Context; ids: string[] }) {
	const ordered = [...ids].sort(
		(a, b) => Number(b === context.viewerId) - Number(a === context.viewerId),
	);
	const names = ordered.map((id) => (id === context.viewerId ? "tú" : name(context, id)));
	return (
		<p className="text-pending-strong leading-5">
			Tendrían que estar de acuerdo {list.format(names)}.
		</p>
	);
}

function Path({
	children,
	context,
	intro,
	path,
}: {
	children?: ReactNode;
	context: Context;
	intro: ReactNode;
	path: SettlementPath;
}) {
	return (
		<li className="py-2">
			<p className="leading-5">{intro}</p>
			<dl className="divide-line divide-y">
				{path.shareIds.map((id) => (
					<DebtLine
						context={context}
						debt={context.debts.get(id)!}
						key={id}
						usedMinor={path.amountMinor}
					/>
				))}
			</dl>
			{path.requiredAgreementParticipantIds.length > 0 && (
				<Agreement context={context} ids={path.requiredAgreementParticipantIds} />
			)}
			{children}
		</li>
	);
}

/** The proposed amount is the amount of one transfer or one cycle. */
function OfferAction({ context, offer }: { context: Context; offer: SettlementOffer }) {
	const { viewerId } = context;
	const who = (id: string) => name(context, id);
	const money = formatMoney(offer.amountMinor);
	if (offer.agreementId)
		return (
			<p className="mt-2 leading-5">
				Ya hay una propuesta abierta para estas deudas.{" "}
				<Link
					className={cn(link, "text-accent-strong inline-flex min-h-11 items-center font-semibold")}
					href={`/settlements/${encodeURIComponent(offer.agreementId)}`}
					prefetch={false}
				>
					Ver propuesta abierta
				</Link>
			</p>
		);
	if (offer.blocked)
		return (
			<p className="text-ink-muted mt-2 max-w-prose leading-5">
				{offer.blocked === "unverified"
					? "No podemos comprobar todos los pagos registrados en estas deudas."
					: offer.blocked === "open"
						? "Uno de estos gastos tiene una propuesta en curso. Revisa los saldos cuando se resuelva."
						: "Primero resuelve el pago anterior que incluye este gasto. Luego vuelve a revisar el monto."}
			</p>
		);
	if (!offer.token) return null;
	const lines = offer.shareIds.map((id) => context.debts.get(id)!);
	const recipient = lines.at(-1)!.creditorId;
	const redirect = lines[0].debtorId !== recipient;
	const ids = offer.requiredAgreementParticipantIds;
	const participants = participantNames(ids, viewerId, who);
	return (
		<div className="mt-3">
			<ProposeAgreement
				amountMinor={offer.amountMinor}
				context={`de ${money} entre ${listNames(participants)}`}
				kind={redirect ? "redirect" : "offset"}
				recipient={redirect ? who(recipient) : undefined}
				others={ids.filter((id) => id !== viewerId).map(who)}
				participants={participants}
				terms={lines.map((debt) => ({
					shareId: debt.shareId,
					relation: relationText(debt.debtorId, debt.creditorId, viewerId, who),
					expense: context.labels.get(debt.shareId)!,
					date: date(debt.expenseDate),
					change: `De ${formatMoney(debt.remainingMinor)} a ${formatMoney(debt.remainingMinor - offer.amountMinor)}`,
				}))}
				token={offer.token}
			/>
		</div>
	);
}

function Position({ context, currency }: { context: Context; currency: string }) {
	const { viewerId, simulation } = context;
	const creditors = new Map<string, number>();
	for (const debt of simulation.debts) {
		if (debt.debtorId === viewerId)
			creditors.set(debt.creditorId, (creditors.get(debt.creditorId) ?? 0) + debt.remainingMinor);
	}
	const owed = [...creditors.values()].reduce((s, n) => s + n, 0);
	const due = simulation.debts
		.filter((d) => d.creditorId === viewerId)
		.reduce((s, d) => s + d.remainingMinor, 0);
	const net = due - owed;
	const money = (amount: number) => formatMoney(amount, currency);
	return (
		<section
			aria-labelledby="settlement-position"
			className="border-line bg-paper mt-5 rounded-2xl border px-4 py-3 sm:px-6 sm:py-4"
		>
			<h2 className="font-semibold" id="settlement-position">
				Tus deudas de hoy
			</h2>
			<dl className="mt-1">
				{[...creditors].map(([id, amount]) => (
					<Amount key={id} className="py-1" value={money(amount)}>
						Le debes a {name(context, id)}
					</Amount>
				))}
				{creditors.size !== 1 && (
					<Amount className="py-1" value={money(owed)}>
						Debes en total
					</Amount>
				)}
				<Amount className="py-1" value={money(due)}>
					Te deben
				</Amount>
				<Amount
					className={cn(
						"border-line-strong mt-1 border-t pt-2 font-bold sm:text-lg",
						net > 0 && "text-positive-strong",
						net < 0 && "text-accent-strong",
					)}
					value={money(Math.abs(net))}
				>
					{net > 0 ? "Recibirías en total" : net < 0 ? "Pagarías en total" : "Sin pago neto"}
					<span className="text-ink-muted block text-xs font-normal">En la simulación</span>
				</Amount>
			</dl>
		</section>
	);
}

function Credits({ context }: { context: Context }) {
	const { credits } = context.simulation;
	if (!credits.length) return null;
	return (
		<p className={cn(hint, "mt-3")}>
			Tienes saldo a favor de{" "}
			{list.format(
				credits.map((c) => `${formatMoney(c.amountMinor)} con ${name(context, c.creditorId)}`),
			)}
			. Se aplica a gastos futuros y queda fuera de estos cálculos.
		</p>
	);
}

function CurrentDebts({ context, open }: { context: Context; open: boolean }) {
	const { debts } = context.simulation;
	return (
		<section aria-labelledby="current-debts" className={section}>
			<h2 className={heading} id="current-debts">
				Deudas actuales
			</h2>
			<PlanDisclosure section="debts" open={open}>
				<summary className={disclosure}>Ver deudas actuales ({debts.length})</summary>
				<dl className="divide-line divide-y">
					{debts.map((debt) => (
						<DebtLine context={context} debt={debt} key={debt.shareId} />
					))}
				</dl>
			</PlanDisclosure>
		</section>
	);
}

function Plan({ context }: { context: Context }) {
	const plan = context.simulation.plan!;
	const { viewerId } = context;
	const currency = context.simulation.debts[0].currency;
	const money = (amount: number) => formatMoney(amount, currency);
	const pairs = new Set(context.simulation.debts.map((d) => d.debtorId + " " + d.creditorId)).size;
	const involved = (t: { debtorId: string; creditorId: string }) =>
		Number(t.debtorId === viewerId || t.creditorId === viewerId);
	const transfers = [...plan.transfers].sort((a, b) => involved(b) - involved(a));
	return (
		<section aria-labelledby="suggested-transfers" className={section}>
			<h2 className={heading} id="suggested-transfers">
				Transferencias sugeridas
			</h2>
			<p className={cn(hint, "mt-1")}>
				{transfers.length === pairs
					? `Seguirían siendo ${pairs} transferencias. Quien debe y a la vez tiene que cobrar podría pagar o recibir solo la diferencia.`
					: transfers.length === 0
						? "Si todos aceptaran, no haría falta transferir dinero."
						: transfers.length > pairs
							? `Esta opción necesita ${transfers.length} transferencias por separado. Pagar las deudas actuales requiere ${pairs}.`
							: `Con un acuerdo, la casa podría pasar de ${pairs} transferencias a ${transfers.length}.`}
			</p>
			{transfers.length > 0 && (
				<div className="border-pending/30 bg-pending/10 text-pending-strong mt-3 max-w-prose rounded-2xl border px-4 py-3 leading-5 text-pretty">
					<p className="font-semibold">Espera el acuerdo antes de pagarle a otra persona.</p>
					<p className="mt-1">
						Revisa cada pago por separado, aunque vaya a la misma persona. Si cambia el
						destinatario, abre el detalle y espera a que todos acepten. Depto no mueve dinero.
					</p>
				</div>
			)}
			{transfers.length > 0 && (
				<ul className="divide-line mt-3 divide-y">
					{transfers.map((t) => (
						<li className="py-3" key={JSON.stringify(t.paths[0].shareIds)}>
							<dl>
								<Amount className="text-base sm:text-lg" value={money(t.amountMinor)}>
									{relation(context, t.debtorId, t.creditorId, "pagaría")}
								</Amount>
							</dl>
							<PlanDisclosure
								section={`plan-${t.paths[0].shareIds.map(encodeURIComponent).join(":")}`}
							>
								<summary className={disclosure}>
									Ver de qué deudas sale
									<span className="sr-only">
										{` esta transferencia de ${t.debtorId === viewerId ? "ti" : name(context, t.debtorId)} a ${t.creditorId === viewerId ? "ti" : name(context, t.creditorId)} por ${money(t.amountMinor)}`}
									</span>
								</summary>
								<ul className="divide-line divide-y">
									{t.paths.map((path, index) => (
										<Path
											context={context}
											intro={
												path.shareIds.length === 1
													? `De esta transferencia, ${money(path.amountMinor)} se aplicarían a la siguiente deuda.`
													: `De esta transferencia, ${money(path.amountMinor)} reducirían cada una de estas deudas.`
											}
											key={index}
											path={path}
										>
											{path.shareIds.length > 1 && <OfferAction context={context} offer={path} />}
										</Path>
									))}
								</ul>
							</PlanDisclosure>
						</li>
					))}
				</ul>
			)}
			{plan.offsets.length > 0 && (
				<PlanDisclosure section="offsets" open>
					<summary className={cn(disclosure, "mt-3")}>Compensaciones sin transferir dinero</summary>
					<ul className="divide-line divide-y">
						{plan.offsets.map((offer) => (
							<Path
								context={context}
								intro={`Se descontarían ${money(offer.amountMinor)} de cada deuda de este grupo.`}
								key={offer.shareIds.join(" ")}
								path={offer}
							>
								<OfferAction context={context} offer={offer} />
							</Path>
						))}
					</ul>
				</PlanDisclosure>
			)}
		</section>
	);
}

export function SettlementSimulationView(props: Props) {
	const { simulation } = props;
	const { debts, plan } = simulation;
	const context: Context = {
		...props,
		debts: new Map(debts.map((d) => [d.shareId, d])),
		labels: expenseLabels(debts),
	};
	const simplifies =
		!!plan &&
		(plan.offsets.length > 0 ||
			plan.transfers.some((t) => t.paths.some((p) => p.shareIds.length > 1)));

	if (simulation.problems.length) {
		return (
			<>
				<div
					className="border-pending/30 bg-pending/10 text-pending-strong mt-5 rounded-2xl border px-4 py-3 sm:px-6"
					role="alert"
				>
					<p className="font-semibold">No podemos simular una simplificación.</p>
					<ul className="mt-1 grid gap-1 leading-5">
						{simulation.problems.map((problem) => (
							<li key={problem}>{problemText[problem]}</li>
						))}
					</ul>
					<p className="mt-1 leading-5">
						Revisa los registros originales con quien administra la casa.
					</p>
				</div>
				<Credits context={context} />
				{debts.length > 0 && <CurrentDebts context={context} open />}
			</>
		);
	}

	if (!debts.length) {
		return (
			<>
				<p className="border-line bg-paper mt-5 rounded-2xl border px-4 py-3 font-semibold sm:px-6">
					No hay deudas pendientes en la casa. No hay nada que simplificar.
				</p>
				<Credits context={context} />
			</>
		);
	}

	return (
		<>
			<Position context={context} currency={debts[0].currency} />
			<Credits context={context} />
			{simplifies ? (
				<Plan context={context} />
			) : (
				<p className="mt-6 max-w-prose font-semibold">
					Por ahora, lo más simple es pagarle directamente a cada persona.
				</p>
			)}
			<CurrentDebts context={context} open={!simplifies} />
		</>
	);
}
