"use client";

import { CalendarClock, Check, Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { ChargeDialog, type ChargeDraft } from "@/components/departures/charge-dialog";
import {
	debtSentence,
	disclosure,
	ErrorMessage,
	heading,
	linkStyle,
	nameOf,
	type Names,
	panel,
} from "@/components/departures/parts";
import { useRequest } from "@/components/departures/use-request";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { answerCharge, type DepartureScope } from "@/lib/api/departures";
import type { ChargeState, DepartureCharge, AccountPerson } from "@/lib/types/departure";
import type { DepartureBill } from "@/lib/types/household-bills";
import { formatExpenseDate as date, formatMoney as money } from "@/lib/util/format";

const states: Record<
	ChargeState,
	{ label: string; tone: "neutral" | "paid" | "pending" | "settled" }
> = {
	applied: { label: "Acordada", tone: "paid" },
	declined: { label: "Rechazada", tone: "neutral" },
	expected: { label: "Por llegar", tone: "pending" },
	outdated: { label: "Hay que rehacerla", tone: "pending" },
	proposed: { label: "Por acordar", tone: "pending" },
	replaced: { label: "Reemplazada", tone: "neutral" },
	withdrawn: { label: "Retirada", tone: "neutral" },
};

interface ChargesProps {
	/** The monthly bill someone came here to prorate. */
	bill?: DepartureBill;
	charges: DepartureCharge[];
	/** Null when nobody has said when the person left, so nothing can be proposed yet. */
	departure: { departureOn: string; id: string } | null;
	defaultOthers: string[];
	kinds: { id: string; name: string }[];
	names: Names;
	people: AccountPerson[];
	scope: DepartureScope;
}

export function Charges(props: ChargesProps) {
	const { bill, charges, departure, defaultOthers, kinds, names, people, scope } = props;
	const monthly: ChargeDraft | null =
		bill && scope.kind === "member" && departure
			? { bill, correcting: charges.find(({ id }) => id === bill.chargeId), kind: "bill" }
			: null;
	// Keep the terms the person started with while the dialog checks for changes.
	const [draft, setDraft] = useState<ChargeDraft | null>(monthly);
	const current = charges.filter(({ state }) =>
		["applied", "expected", "outdated", "proposed"].includes(state),
	);
	const closed = charges.filter((charge) => !current.includes(charge));
	// Whoever is waiting for this person comes first.
	const mine = (charge: DepartureCharge) =>
		charge.state === "proposed" &&
		charge.parts.some(
			({ agreedAt, participantId }) => participantId === names.viewerId && !agreedAt,
		);
	current.sort((a, b) => Number(mine(b)) - Number(mine(a)));
	const item = (charge: DepartureCharge) => (
		<Charge
			charge={charge}
			key={charge.id}
			names={names}
			onCorrect={
				departure && charge.departureId === departure.id
					? () =>
							setDraft(
								monthly?.correcting?.id === charge.id
									? monthly
									: { correcting: charge, kind: charge.kind },
							)
					: undefined
			}
			scope={scope}
			waiting={mine(charge)}
		/>
	);
	return (
		<section aria-labelledby="charges-title" className="mt-10">
			<h2 className={heading} id="charges-title">
				Cuentas por llegar y ajustes
			</h2>
			<p className="text-ink-muted mt-1 max-w-prose">
				Anotar una cuenta que no ha llegado no cambia nada. Las que tienen monto y los ajustes se
				vuelven deuda cuando todas las personas incluidas aceptan.
			</p>
			{departure ? (
				<div className="mt-4 flex flex-wrap gap-2">
					{monthly && bill ? (
						<Button onClick={() => setDraft(monthly)}>
							{bill.actualAmountMinor === null ? "Anotar" : "Repartir"} {bill.label}
						</Button>
					) : null}
					<Button onClick={() => setDraft({ kind: "bill" })} variant="secondary">
						<Plus aria-hidden size={16} /> Agregar una cuenta
					</Button>
					<Button onClick={() => setDraft({ kind: "adjustment" })} variant="secondary">
						<Plus aria-hidden size={16} /> Proponer un ajuste
					</Button>
				</div>
			) : null}
			{current.length ? (
				<ul className={`${panel} divide-line mt-4 divide-y`}>{current.map(item)}</ul>
			) : (
				<p className="text-ink-muted mt-4">
					{departure
						? "No hay nada por acordar. ¿Falta la luz, el agua o la garantía? Agrégalas aquí."
						: "Guarda primero el último día en la casa para repartir las cuentas que falten."}
				</p>
			)}
			{closed.length ? (
				<details className="mt-2">
					<summary className={disclosure}>Propuestas cerradas ({closed.length})</summary>
					<ul className={`${panel} divide-line divide-y`}>{closed.map(item)}</ul>
				</details>
			) : null}
			{departure ? (
				<ChargeDialog
					bill={bill}
					charges={charges}
					defaultOthers={defaultOthers}
					departureOn={departure.departureOn}
					draft={draft}
					kinds={kinds}
					names={names}
					onClose={() => setDraft(null)}
					people={people}
					scope={scope}
				/>
			) : null}
		</section>
	);
}

function explain(charge: DepartureCharge, names: Names): string {
	const { creditorId, parts, state, totalMinor } = charge;
	if (charge.kind === "adjustment") {
		const debtor = parts.find(({ participantId }) => participantId !== creditorId);
		if (!debtor || !creditorId) return "";
		const moment =
			state === "applied"
				? "agreed"
				: state === "proposed" || state === "outdated"
					? "proposed"
					: "closed";
		const debt = { creditorId, debtorId: debtor.participantId };
		return `${debtSentence(names, debt, money(totalMinor!), moment)}.`;
	}
	const recordedDate = charge.expenseOn ? ` Fecha del gasto: ${date(charge.expenseOn)}.` : "";
	const period = `Cobra del ${date(charge.periodStart!)} al ${date(charge.periodEnd!)}.${recordedDate}`;
	// Whoever noted a bill may have said who will pay it. Until it has a total, nobody has.
	if (totalMinor === null)
		return creditorId
			? `${period} La ${creditorId === names.viewerId ? "pagarás tú" : `pagará ${nameOf(names, creditorId)}`}. Aún no tiene total.`
			: `${period} Aún no tiene total.`;
	const leaver =
		charge.departingId === names.viewerId
			? "Estuviste"
			: `${nameOf(names, charge.departingId)} estuvo`;
	return `${period} ${leaver} ${charge.daysPresent} de ${charge.daysTotal} días, entre ${charge.peopleCount} personas.`;
}

function Charge({
	charge,
	names: contacts,
	onCorrect,
	scope,
	waiting,
}: {
	charge: DepartureCharge;
	names: Names;
	onCorrect?: () => void;
	scope: DepartureScope;
	waiting: boolean;
}) {
	const { error, pending, run } = useRequest();
	const names = charge.counterparties
		? { ...contacts, people: [...contacts.people, ...charge.counterparties] }
		: contacts;
	const { creditorId, otherParts, parts, state, totalMinor } = charge;
	const open = state === "proposed" || state === "outdated" || state === "expected";
	const own = parts.find(({ participantId }) => participantId === names.viewerId);
	const proposedByMe = charge.proposedBy === names.viewerId;
	// Nobody can touch a proposal they have no part in. Without an amount there are no parts yet.
	const mayChange = own || proposedByMe || totalMinor === null;
	const owedMinor =
		(totalMinor ?? 0) -
		(parts.find(({ participantId }) => participantId === creditorId)?.amountMinor ?? 0);
	const missing =
		otherParts.pending +
		parts.filter(({ agreedAt, participantId }) => !agreedAt && participantId !== names.viewerId)
			.length;
	const agreeLabel = !own
		? ""
		: own.participantId === creditorId
			? `Acepto recibir ${money(owedMinor)}`
			: own.amountMinor > 0
				? `Acepto pagar ${money(own.amountMinor)}`
				: "Acepto";
	const answer = (value: "agree" | "decline") => run(() => answerCharge(scope, charge.id, value));
	return (
		<li aria-label={charge.label} className="py-4">
			<div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
				<h3 className="min-w-0 flex-1 basis-40 text-base font-semibold [overflow-wrap:anywhere]">
					{charge.label}
				</h3>
				<div className="flex items-center gap-3">
					{totalMinor ? (
						<strong className="shrink-0 text-base whitespace-nowrap">{money(totalMinor)}</strong>
					) : null}
					<Badge tone={states[state].tone}>{states[state].label}</Badge>
				</div>
			</div>
			<p className="text-ink-muted mt-1 max-w-prose">{explain(charge, names)}</p>
			{state === "outdated" ? (
				<p className="text-pending-strong mt-2 flex gap-2">
					<CalendarClock aria-hidden className="mt-1 shrink-0" size={16} />
					<span>
						{charge.kind === "bill"
							? "Cambió la salida o el monto de la boleta. Revisen la cuenta antes de volver a proponer el reparto."
							: "Cambió la salida. Hay que revisar el ajuste."}
						{otherParts.count ? " Alguien de la casa tiene que rehacerla." : ""}
					</span>
				</p>
			) : null}
			{parts.length || otherParts.count ? (
				<ul className="mt-2 max-w-md">
					{parts.map(({ agreedAt, amountMinor, participantId }) => (
						<li className="flex items-baseline justify-between gap-4 py-1" key={participantId}>
							<span className="min-w-0 [overflow-wrap:anywhere]">
								{nameOf(names, participantId)}
								{participantId === creditorId && charge.kind === "bill" ? (
									<span className="text-ink-muted">
										{participantId === names.viewerId ? " · ya la pagaste" : " · ya la pagó"}
									</span>
								) : null}
								{state === "proposed" ? (
									<span
										className={`block text-xs font-semibold ${agreedAt ? "text-positive-strong" : "text-pending-strong"}`}
									>
										{agreedAt ? (
											<>
												<Check aria-hidden className="mr-1 inline" size={13} />
												{participantId === names.viewerId ? "Aceptaste" : "Aceptó"}
											</>
										) : participantId === names.viewerId ? (
											"Falta tu respuesta"
										) : (
											"Falta su respuesta"
										)}
									</span>
								) : null}
							</span>
							<span className="shrink-0 font-semibold whitespace-nowrap">
								{charge.kind === "adjustment" && participantId === creditorId
									? "Recibe"
									: money(amountMinor)}
							</span>
						</li>
					))}
					{otherParts.count ? (
						<li className="flex items-baseline justify-between gap-4 py-1">
							<span>
								{otherParts.count === 1 ? "Otra persona" : `Otras ${otherParts.count} personas`}
								{state === "proposed" ? (
									<span className="text-pending-strong block text-xs font-semibold">
										{otherParts.pending
											? `Falta${otherParts.pending === 1 ? "" : "n"} ${otherParts.pending}`
											: ""}
									</span>
								) : null}
							</span>
							<span className="shrink-0 font-semibold whitespace-nowrap">
								{money(otherParts.amountMinor)}
							</span>
						</li>
					) : null}
					{/* What each person used adds up to the total. Only part of it is owed to someone. */}
					{charge.kind === "bill" && creditorId && (state === "proposed" || state === "applied") ? (
						<li className="border-line mt-1 flex items-baseline justify-between gap-4 border-t pt-2 font-semibold">
							<span className="min-w-0 [overflow-wrap:anywhere]">
								{state === "applied" ? "Reembolso acordado para " : "Reembolso para "}
								{creditorId === names.viewerId ? "ti" : nameOf(names, creditorId)}
							</span>
							<span className="shrink-0 whitespace-nowrap">{money(owedMinor)}</span>
						</li>
					) : null}
				</ul>
			) : null}
			{waiting ? (
				<p className="text-ink-muted mt-2 max-w-prose">
					{missing
						? `Además de la tuya, ${missing === 1 ? "falta otra respuesta" : `faltan otras ${missing} respuestas`}. Hasta entonces nadie debe nada.`
						: "Solo falta tu respuesta. Si aceptas, se vuelve deuda de inmediato. Depto no mueve dinero."}
				</p>
			) : null}
			{state === "applied" && charge.expenseId && scope.kind === "member" ? (
				<Link
					className={`${linkStyle} inline-flex min-h-11 items-center`}
					href={`/expenses/${encodeURIComponent(charge.expenseId)}`}
				>
					Ver el gasto
				</Link>
			) : null}
			{open && mayChange ? (
				<div className="mt-3 flex flex-wrap gap-2">
					{waiting ? (
						<Button disabled={pending} onClick={() => answer("agree")}>
							{pending ? "Guardando…" : agreeLabel}
						</Button>
					) : null}
					{/* Someone outside cannot name, or include, people they never shared an amount with. */}
					{onCorrect && !otherParts.count && !charge.counterparties?.length ? (
						<Button disabled={pending} onClick={onCorrect} variant="secondary">
							{state === "expected"
								? "Agregar el total"
								: state === "outdated"
									? "Rehacer"
									: "Corregir"}
						</Button>
					) : null}
					<Button
						className="first:-ml-5"
						disabled={pending}
						onClick={() => answer("decline")}
						variant="ghost"
					>
						{proposedByMe ? "Retirar" : totalMinor === null ? "Descartar" : "No acepto"}
					</Button>
				</div>
			) : null}
			{error ? <ErrorMessage className="mt-3">{error.message}</ErrorMessage> : null}
		</li>
	);
}
