import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import {
	AgreementResponse,
	type Decision,
	ProposeAgreement,
} from "@/components/settlements/agreement-actions";
import {
	agreementStatus,
	isStale,
	RedirectSummary,
} from "@/components/settlements/agreement-history";
import { AgreementNotice } from "@/components/settlements/agreement-notice";
import { RedirectPayment } from "@/components/settlements/redirect-payment";
import { getRedirectReview } from "@/lib/db/redirect-payment";
import { santiagoDate } from "@/lib/util/calendar";
import {
	listNames,
	participantNames,
	relationText,
	type Term,
} from "@/components/settlements/agreement-terms";
import { requireHouseholdPage } from "@/lib/auth/page";
import { findAgreement } from "@/lib/db/settlements";
import { formatDateTime, formatExpenseDate, formatMoney } from "@/lib/util/format";

export const metadata: Metadata = { title: "Detalle del acuerdo" };

/** Why an open proposal can no longer be accepted. */
const STALE_REASONS: Record<string, string> = {
	expense_changed:
		"Una de las deudas cambió después de la propuesta, por un pago o una corrección del gasto.",
	uncovered_payment: "No podemos comprobar todos los pagos registrados en una de las deudas.",
	inconsistent_parties: "En una de las deudas, quien debe y quien cobra ya no coinciden.",
	member_inactive: "Una de las personas ya no tiene acceso activo a la casa.",
	incomplete_terms: "A la propuesta le faltan datos para aplicarla.",
};

const CLOSED = {
	withdrawn: ["retiró", "retiraste"],
	declined: ["rechazó", "rechazaste"],
	outdated: ["cerró", "cerraste"],
} as const;

export default async function AgreementPage({
	params,
	searchParams,
}: {
	params: Promise<{ id: string }>;
	searchParams: Promise<{ aviso?: string | string[] }>;
}) {
	const { actor } = await requireHouseholdPage();
	const [{ id }, { aviso }] = await Promise.all([params, searchParams]);
	const result = await findAgreement(actor, id);
	if (result.err) throw new Error("Could not read agreement");
	if (!result.val) notFound();
	const { agreement: a, names, participants, lines, reversalToken } = result.val;
	const me = actor.participantId;
	const who = (person: string) => names.get(person) ?? "Exintegrante";
	const reversal = a.kind === "reversal";
	const related = a.reversesId ?? a.reversalId;
	const open = !a.appliedAt && !a.closedAt;
	const needsPayment = open && !reversal && !!a.approvedAt;
	const review = needsPayment && a.payerId === me ? await getRedirectReview(actor, id) : null;
	const stale = isStale(a);
	const money = formatMoney(a.amountMinor);
	const applies = reversal ? "deshará" : "aplicará";
	const waiting = participants
		.filter((p) => !p.agreedAt && p.participantId !== me)
		.map((p) => who(p.participantId));
	const waitingText = waiting.length ? `Falta la respuesta de ${listNames(waiting)}.` : "";
	const staleReason = a.blocker
		? (STALE_REASONS[a.blocker] ?? "Las deudas cambiaron después de la propuesta.")
		: undefined;

	const decisions: Decision[] = [];
	if (open && !stale && !a.agreedAt) decisions.push("agree", "decline");
	if (open && !stale && a.proposedBy === me) decisions.push("withdraw");
	if (stale) decisions.push("close");

	const relation = (l: (typeof lines)[number]) => relationText(l.debtorId, l.creditorId, me, who);
	const terms: Term[] = lines.map((l) => ({
		shareId: l.shareId,
		relation: relation(l),
		expense: l.expenseName,
		date: formatExpenseDate(l.expenseDate),
		change: reversal
			? `Vuelve a sumar ${money}`
			: `De ${formatMoney(l.owedMinor)} a ${formatMoney(l.owedMinor - l.amountMinor)}`,
	}));
	// Anything that would change what an open confirmation says or does.
	const version = JSON.stringify([
		a.appliedAt,
		a.closedAt,
		a.blocker,
		a.reversalId,
		a.reversedAt,
		participants.map((p) => [p.participantId, p.agreedAt]),
		reversalToken ?? null,
	]);
	const undoable = a.kind === "offset" && !!a.appliedAt && !a.reversedAt && !a.reversalId;

	// A query string can request focus, but only the current membership's saved action
	// can produce a confirmation, including after someone else's later response.
	const recorded =
		a.payerId === me && !reversal && a.paymentDecision
			? a.paymentDecision === "applied"
				? "Pago registrado y aplicado."
				: a.paymentDecision === "unapplied"
					? "Transferencia registrada sin aplicar."
					: "Acuerdo cerrado sin registrar otra transferencia."
			: a.closedBy === me && a.closeReason
				? `Tú ${CLOSED[a.closeReason][1]} la propuesta. Ningún saldo cambió.`
				: a.agreedAt
					? a.proposedBy === me
						? "Propusiste y aceptaste este acuerdo."
						: "Tu aceptación quedó registrada."
					: null;
	const notice = aviso === "guardado" || aviso === "repetido" ? recorded : null;

	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="mx-auto max-w-3xl px-4 py-6 text-sm leading-6 [overflow-wrap:anywhere] sm:px-7 lg:px-10"
		>
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2"
				href="/settlements#agreements"
			>
				<ArrowLeft aria-hidden size={16} /> Tus acuerdos
			</Link>
			<h1 className="font-display mt-2 text-4xl font-semibold tracking-tight">
				{agreementStatus(a)}
			</h1>
			<p className="text-ink-muted mt-3">
				{a.proposedBy === me ? "Propusiste" : `${who(a.proposedBy)} propuso`}{" "}
				{reversal
					? "deshacer el acuerdo"
					: a.payerId
						? "un pago entre dos personas"
						: "compensar las deudas"}{" "}
				el {formatDateTime(a.proposedAt)}
			</p>
			{notice && (
				<AgreementNotice
					key={notice}
					informational={aviso === "repetido"}
					message={aviso === "repetido" ? `Esta respuesta ya estaba registrada. ${notice}` : notice}
				/>
			)}
			{a.payerId ? (
				<RedirectSummary agreement={a} viewerId={me} who={who} />
			) : (
				<>
					<p className="mt-4 font-semibold tabular-nums">
						{money} por deuda · Sin transferencia de dinero
					</p>
					{a.appliedAt ? (
						<p>
							{reversal ? "Las deudas volvieron a aumentar" : "Se descontó el monto de cada deuda"}{" "}
							el {formatDateTime(a.appliedAt)}
						</p>
					) : a.closedAt && a.closedBy && a.closeReason ? (
						<p>
							{a.closedBy === me
								? `Tú ${CLOSED[a.closeReason][1]}`
								: `${who(a.closedBy)} ${CLOSED[a.closeReason][0]}`}{" "}
							la propuesta el {formatDateTime(a.closedAt)}
							<span className="block">Esta propuesta no cambió ningún saldo.</span>
						</p>
					) : stale ? (
						<p className="text-pending-strong max-w-prose">
							{staleReason} Ya no se puede aceptar y ningún saldo cambió. Cualquier persona de la
							propuesta puede cerrarla.
						</p>
					) : (
						<p className="max-w-prose">
							Todavía no cambia ningún saldo. Se {applies} automáticamente cuando acepten todas las
							personas.{a.agreedAt && waiting.length ? ` Ya aceptaste. ${waitingText}` : ""}
						</p>
					)}
				</>
			)}
			{a.reversedAt && (
				<p>
					Los pagos reales se conservaron al revertir el acuerdo el {formatDateTime(a.reversedAt)}
				</p>
			)}
			{review && a.recipientId && (
				<RedirectPayment
					id={a.id}
					amountMinor={a.amountMinor}
					recipient={who(a.recipientId)}
					review={review}
					terms={terms}
					today={santiagoDate()}
				/>
			)}
			{!needsPayment && (
				<AgreementResponse
					agreementId={a.id}
					amountMinor={a.amountMinor}
					decisions={decisions}
					kind={a.kind}
					payment={
						a.payerId && a.recipientId
							? `${who(a.payerId)} transferiría ${money} a ${who(a.recipientId)}. Ese pago reduciría cada una de estas deudas.`
							: undefined
					}
					staleReason={staleReason}
					terms={terms}
					version={version}
					waiting={waiting}
				/>
			)}
			{undoable && (
				<div className="mt-4 max-w-prose">
					<p className="text-ink-muted">
						Para deshacer el acuerdo, todas las personas tienen que volver a aceptar. Los pagos
						reales registrados se mantienen.
					</p>
					{reversalToken ? (
						<div className="mt-3">
							<ProposeAgreement
								amountMinor={a.amountMinor}
								kind="reversal"
								recipient={a.recipientId ? who(a.recipientId) : undefined}
								others={participants
									.filter((p) => p.participantId !== me)
									.map((p) => who(p.participantId))}
								participants={participantNames(
									participants.map((p) => p.participantId),
									me,
									who,
								)}
								reversesId={a.id}
								terms={terms.map((t) => ({ ...t, change: `Vuelve a sumar ${money}` }))}
								token={reversalToken}
							/>
						</div>
					) : (
						<p className="text-ink-muted mt-1">
							{lines.some((line) => line.reserved)
								? "Uno de estos gastos tiene otra propuesta en curso. Cuando se resuelva podrás volver a revisar el acuerdo."
								: "Por ahora no se puede proponer deshacer este acuerdo."}
						</p>
					)}
				</div>
			)}
			{related && (
				<Link
					href={`/settlements/${encodeURIComponent(related)}`}
					className="text-accent-strong mt-2 inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
				>
					{reversal
						? "Ver acuerdo original"
						: a.reversedAt
							? "Ver reversa"
							: "Ver solicitud de reversa"}
				</Link>
			)}
			<h2 className="font-display mt-7 text-2xl font-semibold">Deudas de la propuesta original</h2>
			<p className="text-ink-muted">
				Montos revisados en ese momento, antes y después del descuento.
			</p>
			<ol className="divide-line mt-2 divide-y">
				{lines.map((l) => (
					<li
						key={l.shareId}
						className="grid items-baseline gap-x-5 py-3 sm:grid-cols-[minmax(0,1fr)_auto]"
					>
						<div className="min-w-0">
							<p className="font-semibold">
								{who(l.debtorId)} le debía a {who(l.creditorId)}
							</p>
							<Link
								className="text-accent-strong underline underline-offset-4"
								prefetch={false}
								href={`/expenses/${encodeURIComponent(l.expenseId)}${l.deletedAt ? "/history" : ""}`}
							>
								{l.expenseName}
							</Link>
							<span className="text-ink-muted"> · {formatExpenseDate(l.expenseDate)}</span>
						</div>
						<p className="font-semibold tabular-nums">
							De {formatMoney(l.owedMinor)} a {formatMoney(l.owedMinor - l.amountMinor)}
						</p>
					</li>
				))}
			</ol>
			<h2 className="font-display mt-7 text-2xl font-semibold">Respuestas</h2>
			<ul className="divide-line mt-2 divide-y">
				{participants.map((p) => (
					<li key={p.participantId} className="flex flex-wrap justify-between gap-x-5 py-3">
						<span>
							{who(p.participantId)}
							{p.participantId === me ? " (tú)" : ""}
						</span>
						<span className="text-ink-muted">
							{p.agreedAt
								? `${p.participantId === a.proposedBy ? "Propuso y aceptó" : "Aceptó"} el ${formatDateTime(p.agreedAt)}`
								: a.closedBy === p.participantId && a.closeReason === "declined" && a.closedAt
									? `Rechazó el ${formatDateTime(a.closedAt)}`
									: open && !stale
										? p.participantId === me
											? "Falta tu respuesta"
											: "Falta su respuesta"
										: "Sin respuesta"}
						</span>
					</li>
				))}
			</ul>
		</HouseholdMain>
	);
}
