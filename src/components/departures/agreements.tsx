"use client";

import { Check, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import {
	disclosure,
	ErrorMessage,
	heading,
	linkStyle,
	type Names,
	panel,
} from "@/components/departures/parts";
import { useRequest } from "@/components/departures/use-request";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { answerUndo, requestUndo } from "@/lib/api/departures";
import type { AccountAgreement } from "@/lib/types/departure";
import { formatExpenseDate as date, formatMoney } from "@/lib/util/format";
import { santiagoDay } from "@/lib/util/monthly-statement";
import { joinNames } from "@/lib/util/departure";

function agreementNames(people: AccountAgreement["people"], viewer: string) {
	return {
		isReader: (id: string) => id === viewer,
		name: (id: string) => people.find((p) => p.id === id)?.name ?? "Otra persona",
	};
}
type AgreementNames = ReturnType<typeof agreementNames>;

const statuses: Record<
	AccountAgreement["status"],
	{ label: string; tone: "neutral" | "paid" | "pending" }
> = {
	applied: { label: "Aplicado", tone: "paid" },
	awaiting_agreement: { label: "Faltan respuestas", tone: "pending" },
	awaiting_payment: { label: "Falta la transferencia", tone: "pending" },
	cancelled: { label: "Sin efecto", tone: "neutral" },
	reversed: { label: "Deshecho", tone: "neutral" },
	stale: { label: "Sin efecto", tone: "neutral" },
};

/** Everyone had agreed to a payment that can no longer apply, so the money may already be gone. */
const mayHavePaid = ({ payment, people, status }: AccountAgreement) =>
	payment !== null &&
	(status === "stale" || status === "cancelled") &&
	people.every(({ agreedAt }) => agreedAt);

interface AgreementsProps {
	agreements: AccountAgreement[];
	/** The person already left, so nothing new can be agreed with them. */
	left: boolean;
	names: Names;
	/** Set when that person is reading. Current members open the agreement itself. */
	participantId?: string;
}

/**
 * Agreements between several people that still say something about this person's accounts. What an
 * agreement took off is never shown as a payment.
 */
export function Agreements({ agreements, left, names, participantId }: AgreementsProps) {
	if (!agreements.length) return null;
	const open = agreements.filter(
		(agreement) =>
			agreement.undo ||
			agreement.status.startsWith("awaiting") ||
			(agreement.status === "stale" && mayHavePaid(agreement)),
	);
	const applied = agreements.filter(
		(agreement) => agreement.status === "applied" && !open.includes(agreement),
	);
	const closed = agreements.filter(
		(agreement) => !open.includes(agreement) && !applied.includes(agreement),
	);
	const list = (items: AccountAgreement[]) =>
		items.map((agreement) => (
			<Agreement
				agreement={agreement}
				key={agreement.id}
				left={left}
				names={names}
				participantId={participantId}
			/>
		));
	return (
		<section aria-labelledby="agreements-title" className="mt-10">
			<h2 className={heading} id="agreements-title">
				Acuerdos entre varias personas
			</h2>
			<p className="text-ink-muted mt-1 max-w-prose">
				Descuentan deudas sin que quienes se deben se transfieran. Lo que descontaron ya no aparece
				como pendiente.
			</p>
			{open.length ? <ul className={`${panel} divide-line mt-4 divide-y`}>{list(open)}</ul> : null}
			{applied.length ? (
				<details className="mt-2">
					<summary className={disclosure}>Acuerdos aplicados ({applied.length})</summary>
					<ul className={`${panel} divide-line divide-y`}>{list(applied)}</ul>
				</details>
			) : null}
			{closed.length ? (
				<details className="mt-2">
					<summary className={disclosure}>Acuerdos sin efecto ({closed.length})</summary>
					<ul className={`${panel} divide-line divide-y`}>{list(closed)}</ul>
				</details>
			) : null}
		</section>
	);
}

function Agreement({
	agreement,
	left,
	names,
	participantId,
}: Omit<AgreementsProps, "agreements"> & { agreement: AccountAgreement }) {
	const { currency, lines, otherDebts, payment, people, status, undo } = agreement;
	const writer = agreementNames(people, names.viewerId);
	const title = payment
		? writer.isReader(payment.payerId)
			? `Tu pago directo de ${formatMoney(payment.amountMinor)} a ${writer.name(payment.recipientId)}`
			: `Pago de ${writer.name(payment.payerId)} a ${writer.name(payment.recipientId)} por ${formatMoney(payment.amountMinor)}`
		: `Acuerdo con ${joinNames(people.filter(({ id }) => id !== names.viewerId).map(({ name }) => name))}`;
	const foreign = currency !== "CLP";
	return (
		<li aria-label={title} className="py-4">
			<div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
				<h3 className="min-w-0 flex-1 basis-40 text-base font-semibold [overflow-wrap:anywhere]">
					{foreign ? "Acuerdo con gastos en otra moneda" : title}
				</h3>
				<Badge tone={statuses[status].tone}>{statuses[status].label}</Badge>
			</div>
			<p className="text-ink-muted">
				{agreement.reversedAt
					? `Se deshizo el ${date(santiagoDay(agreement.reversedAt))}. Las deudas originales volvieron.`
					: agreement.appliedAt
						? `Descontado el ${date(santiagoDay(agreement.appliedAt))}${payment?.paidOn ? `, con la transferencia del ${date(payment.paidOn)}` : ""}.`
						: status.startsWith("awaiting")
							? "Nada cambia todavía. Si alguien deja la casa antes de que se aplique, queda sin efecto."
							: "No descontó nada. Las deudas siguen como estaban."}
			</p>
			{left && payment && mayHavePaid(agreement) && !foreign ? (
				<SentMoney payment={payment} writer={writer} />
			) : null}
			{status === "applied" || undo ? (
				<>
					<ul className="mt-2 max-w-xl">
						{lines.map((line) => (
							<li className="flex items-baseline justify-between gap-4 py-1" key={line.shareId}>
								<span className="min-w-0 [overflow-wrap:anywhere]">
									{line.expenseName}
									<span className="text-ink-muted block">
										{settledDebt(writer, line.debtorId, line.creditorId)}
									</span>
								</span>
								<span className="shrink-0 font-semibold whitespace-nowrap">
									−{formatMoney(line.amountMinor, currency)}
								</span>
							</li>
						))}
					</ul>
					{otherDebts ? (
						<p className="text-ink-muted mt-1">
							También descuenta {otherDebts === 1 ? "una deuda" : `${otherDebts} deudas`} entre
							otras personas.
						</p>
					) : null}
				</>
			) : null}
			{participantId ? (
				<Undo
					agreement={agreement}
					key={undo?.id ?? agreement.id}
					participantId={participantId}
					writer={writer}
				/>
			) : (
				<p className="mt-1">
					{undo ? (
						<span className="text-pending-strong font-semibold">
							{writer.isReader(undo.proposedBy)
								? "Pediste deshacerlo. "
								: `${writer.name(undo.proposedBy)} pidió deshacerlo. `}
						</span>
					) : null}
					{people.some((p) => p.id === names.viewerId) && (
						<Link
							className={`${linkStyle} inline-flex min-h-11 items-center`}
							href={`/settlements/${encodeURIComponent(undo?.id ?? agreement.id)}`}
						>
							{undo ? "Ver la solicitud" : "Ver el acuerdo"}
						</Link>
					)}
				</p>
			)}
		</li>
	);
}

/** The agreement already took this debt off, so it is told in the past. */
const settledDebt = (writer: AgreementNames, debtorId: string, creditorId: string) =>
	writer.isReader(debtorId)
		? `Debías a ${writer.name(creditorId)}.`
		: writer.isReader(creditorId)
			? `${writer.name(debtorId)} te debía.`
			: `${writer.name(debtorId)} debía a ${writer.name(creditorId)}.`;

/** What to do with money that was sent for an agreement that never applied, without paying twice. */
function SentMoney({
	payment: { amountMinor, payerId, recipientId },
	writer,
}: {
	payment: NonNullable<AccountAgreement["payment"]>;
	writer: AgreementNames;
}) {
	const amount = formatMoney(amountMinor);
	const payer = writer.name(payerId);
	const recipient = writer.name(recipientId);
	const [sent, next] = writer.isReader(payerId)
		? [
				`Si ya transferiste ${amount} a ${recipient} por este acuerdo, no transfieras de nuevo.`,
				`Pídele que te los devuelva, o propón un ajuste en que ${recipient} te deba ${amount}.`,
			]
		: writer.isReader(recipientId)
			? [
					`Si ${payer} ya te transfirió ${amount} por este acuerdo, ese dinero no paga ninguna deuda.`,
					`Devuélveselos, o propón un ajuste en que le debas ${amount}.`,
				]
			: [
					`Si ${payer} ya transfirió ${amount} a ${recipient} por este acuerdo, no tiene que transferir de nuevo.`,
					`${recipient} puede devolverlos, o pueden acordar un ajuste en que le deba ${amount} a ${payer}.`,
				];
	return (
		<div className="border-warning/25 bg-warning/8 mt-3 grid max-w-xl grid-cols-[auto_minmax(0,1fr)] gap-3 rounded-2xl border p-4 [overflow-wrap:anywhere]">
			<TriangleAlert aria-hidden className="text-warning-strong mt-1" size={16} />
			<div>
				<p className="font-semibold">{sent}</p>
				<p className="mt-1">{next} Hagan solo una de las dos cosas.</p>
				<p className="mt-1">Si nadie transfirió, no hay nada que hacer.</p>
			</div>
		</div>
	);
}

/** Asking to undo an applied agreement, or answering, for someone who cannot open the household. */
function Undo({
	agreement: { canUndo, currency, id, lines, payment, people, status, undo },
	participantId,
	writer,
}: {
	agreement: AccountAgreement;
	participantId: string;
	writer: AgreementNames;
}) {
	const { clear, error, pending, run } = useRequest();
	const [dialog, setDialog] = useState<"accept" | "close" | "request" | null>(null);
	const [requestKey, setRequestKey] = useState("");
	if (status !== "applied") return null;
	if (currency !== "CLP")
		return (
			<p className="text-ink-muted mt-2">
				No se puede deshacer desde aquí, porque incluye gastos en otra moneda.
			</p>
		);
	const others = (ids: string[]) =>
		joinNames(people.filter((person) => ids.includes(person.id)).map(({ name }) => name));
	if (!undo && !canUndo) {
		const unable = people.filter(({ canAgree }) => !canAgree).map((person) => person.id);
		return (
			<p className="text-ink-muted mt-2">
				No se puede deshacer por ahora: {others(unable)} no{" "}
				{unable.length === 1 ? "tiene" : "tienen"} una cuenta activa para aceptarlo.
			</p>
		);
	}

	const missing = undo?.agreed.filter(({ agreedAt }) => !agreedAt).map((person) => person.id) ?? [];
	const mine = missing.includes(participantId);
	const asked = undo?.proposedBy === participantId;
	const missingOthers = missing.filter((person) => person !== participantId);
	const close = () => {
		if (pending) return;
		clear();
		setDialog(null);
	};
	const done = () => setDialog(null);
	const everyoneElse = others(people.map((person) => person.id).filter((p) => p !== participantId));
	const texts = {
		accept: {
			confirm: missingOthers.length ? "Aceptar" : "Aceptar y deshacer",
			description: missingOthers.length
				? `Nada cambia hasta que también ${missingOthers.length === 1 ? "acepte" : "acepten"} ${others(missingOthers)}.`
				: "Eres la última persona que falta. Al aceptar, estas deudas vuelven de inmediato.",
			send: () => answerUndo(participantId, undo!, "agree"),
			title: "Aceptar deshacer el acuerdo",
		},
		close: {
			confirm: undo?.stale ? "Cerrar solicitud" : asked ? "Retirar solicitud" : "Rechazar",
			description: "El acuerdo sigue aplicado y ninguna deuda cambia. Se puede volver a pedir.",
			send: () =>
				answerUndo(participantId, undo!, undo!.stale ? "close" : asked ? "withdraw" : "decline"),
			title: undo?.stale
				? "Cerrar la solicitud desactualizada"
				: asked
					? "Retirar la solicitud"
					: "Rechazar la solicitud",
		},
		request: {
			confirm: "Pedir deshacerlo",
			description: `Cuenta como tu respuesta. Nada cambia hasta que acepten ${everyoneElse}.`,
			send: () => requestUndo(participantId, id, requestKey),
			title: "Pedir deshacer el acuerdo",
		},
	};
	const current = dialog && texts[dialog];
	return (
		<div className="mt-3">
			{undo ? (
				<>
					<p className="font-semibold">
						{asked ? "Pediste deshacerlo." : `${writer.name(undo.proposedBy)} pidió deshacerlo.`}
					</p>
					<ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
						{undo.agreed.map(({ agreedAt, id: person }) => (
							<li
								className={`text-xs font-semibold ${agreedAt ? "text-positive-strong" : "text-pending-strong"}`}
								key={person}
							>
								{agreedAt ? <Check aria-hidden className="mr-1 inline" size={13} /> : null}
								{writer.isReader(person)
									? agreedAt
										? "Aceptaste"
										: "Falta tu respuesta"
									: agreedAt
										? `${writer.name(person)} aceptó`
										: `Falta ${writer.name(person)}`}
							</li>
						))}
					</ul>
				</>
			) : null}
			<div className="mt-2 flex flex-wrap gap-2">
				{undo ? (
					<>
						{undo.stale ? (
							<p>Las condiciones cambiaron. Cierren la solicitud para volver a proponerla.</p>
						) : mine ? (
							<Button onClick={() => setDialog("accept")}>Revisar y aceptar</Button>
						) : null}
						{(undo.stale || mine || asked) && (
							<Button onClick={() => setDialog("close")} variant="secondary">
								{texts.close.confirm}
							</Button>
						)}
					</>
				) : (
					<Button
						onClick={() => {
							setRequestKey(crypto.randomUUID());
							setDialog("request");
						}}
						variant="secondary"
					>
						Pedir deshacerlo
					</Button>
				)}
			</div>
			<Dialog
				description={current?.description}
				onClose={close}
				open={dialog !== null}
				title={current?.title ?? "Deshacer el acuerdo"}
			>
				<div className="grid gap-5 text-sm">
					{dialog && dialog !== "close" ? (
						<div className="grid gap-3 leading-6 [overflow-wrap:anywhere]">
							<div>
								<p className="font-semibold">Si se deshace</p>
								<ul className="mt-1 grid gap-1">
									{lines.map((l) => (
										<li key={l.shareId}>
											{l.debtorId === participantId
												? `Vuelves a deber ${formatMoney(l.amountMinor)} a ${writer.name(l.creditorId)}.`
												: `${writer.name(l.debtorId)} vuelve a deberte ${formatMoney(l.amountMinor)}.`}
										</li>
									))}
								</ul>
							</div>
							{payment ? <KeptPayment payment={payment} writer={writer} /> : null}
							<p className="text-ink-muted">
								Como ya no estás en la casa, después no se puede volver a hacer el mismo acuerdo.
							</p>
						</div>
					) : null}
					{error ? <ErrorMessage>{error.message}</ErrorMessage> : null}
					<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
						<Button disabled={pending} onClick={close} variant="secondary">
							Volver
						</Button>
						{current ? (
							<Button
								disabled={pending}
								onClick={() => run(current.send, done)}
								variant={dialog === "close" ? "danger" : "primary"}
							>
								{pending ? "Enviando…" : current.confirm}
							</Button>
						) : null}
					</div>
				</div>
			</Dialog>
		</div>
	);
}

/** Undoing moves no money, so the payment stays and someone has to decide what it is for. */
function KeptPayment({
	payment: { amountMinor, payerId, recipientId },
	writer,
}: {
	payment: NonNullable<AccountAgreement["payment"]>;
	writer: AgreementNames;
}) {
	const amount = formatMoney(amountMinor);
	return (
		<p>
			{writer.isReader(payerId)
				? `Los ${amount} que transferiste a ${writer.name(recipientId)} siguen registrados, pero dejan de pagar estas deudas. Podrás usarlos en lo que le debas a ${writer.name(recipientId)}. Si no le debes nada, pídele que te los devuelva.`
				: `Los ${amount} que te transfirió ${writer.name(payerId)} siguen registrados, pero dejan de pagar estas deudas. Si no te debe nada, tendrás que devolvérselos.`}
		</p>
	);
}
