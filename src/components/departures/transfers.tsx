"use client";

import { useState } from "react";
import {
	ErrorMessage,
	heading,
	linkStyle,
	nameOf,
	type Names,
	panel,
	reconstructionNote,
} from "@/components/departures/parts";
import { useRequest } from "@/components/departures/use-request";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
	applyFormerTransfer,
	formerProofUrl,
	previewFormerApplication,
	voidFormerTransfer,
} from "@/lib/api/departures";
import type { AccountTransfer } from "@/lib/types/departure";
import type { TransferApplicationPreview } from "@/lib/types/transfer";
import { formatExpenseDate as date, formatMoney as money } from "@/lib/util/format";
import { santiagoDay } from "@/lib/util/monthly-statement";

interface TransfersProps {
	names: Names;
	/** Set for someone who left. Current members see and correct their transfers elsewhere. */
	participantId?: string;
	transfers: AccountTransfer[];
}

/** The transfers behind the amounts above, so each one can be matched with a bank statement. */
export function Transfers({ names, participantId, transfers }: TransfersProps) {
	if (!transfers.length) return null;
	return (
		<section aria-labelledby="transfers-title" className="mt-10">
			<h2 className={heading} id="transfers-title">
				Transferencias
			</h2>
			<p className="text-ink-muted mt-1 max-w-prose">Compáralas con la cartola de tu banco.</p>
			<ul className={`${panel} divide-line mt-4 divide-y`}>
				{transfers.toReversed().map((transfer) => (
					<Transfer
						key={transfer.id}
						names={names}
						participantId={participantId}
						transfer={transfer}
					/>
				))}
			</ul>
		</section>
	);
}

/** How to use or return money that pays nothing, so that nobody transfers it twice. */
function unusedAdvice(names: Names, { creditorId, debtorId }: AccountTransfer): string {
	const payer = nameOf(names, debtorId);
	const recipient = nameOf(names, creditorId);
	if (debtorId === names.viewerId)
		return `Antes de transferir otra vez, úsalos en lo que le debas a ${recipient}. Si no le debes nada, pídele que te los devuelva fuera de Depto.`;
	if (creditorId === names.viewerId)
		return `${payer} puede usarlos en lo que te deba. Si no te debe nada, devuélveselos fuera de Depto.`;
	return `${payer} puede usarlos en lo que le deba a ${recipient}. Si no le debe nada, ${recipient} puede devolverlos fuera de Depto.`;
}

/** A credit is part of the unused amount. A refund outside Depto would leave it available. */
function creditAdvice(names: Names, { debtorId, creditMinor }: AccountTransfer): string {
	const beneficiary =
		debtorId === names.viewerId ? "a tu favor" : `a favor de ${nameOf(names, debtorId)}`;
	return `De ese monto, ${money(creditMinor)} quedan ${beneficiary}. Se descontarán automáticamente de próximas deudas entre las mismas personas en esta dirección.`;
}

function Transfer({
	names,
	participantId,
	transfer,
}: {
	names: Names;
	participantId?: string;
	transfer: TransfersProps["transfers"][number];
}) {
	const [dialog, setDialog] = useState<"apply" | "void" | null>(null);
	const sent = transfer.debtorId === names.subjectId;
	const otherId = sent ? transfer.creditorId : transfer.debtorId;
	const other = otherId === names.viewerId ? "ti" : nameOf(names, otherId);
	const { currency } = transfer;
	const foreign = currency !== "CLP";
	const note = reconstructionNote(transfer);
	return (
		<li className="py-4">
			<div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
				<h3 className="min-w-0 flex-1 basis-40 text-base font-semibold [overflow-wrap:anywhere]">
					{sent ? "A " : "De "}
					{other}
				</h3>
				<strong
					className={`shrink-0 text-base whitespace-nowrap ${transfer.voidedAt ? "text-ink-muted line-through" : ""}`}
				>
					{transfer.originalAmountMinor === null ? "Al menos " : ""}
					{money(transfer.originalAmountMinor ?? transfer.amountMinor, currency)}
				</strong>
			</div>
			<p className="text-ink-muted">
				{transfer.paidOn ? date(transfer.paidOn) : "Sin fecha de pago"} · Registrada el{" "}
				{date(santiagoDay(transfer.recordedAt))}
				{transfer.proofIds.map((proofId, index) => (
					<span key={proofId}>
						{" · "}
						{participantId ? (
							<a
								className={linkStyle}
								href={formerProofUrl(participantId, transfer.id, proofId)}
								rel="noopener"
								target="_blank"
							>
								Comprobante{transfer.proofIds.length > 1 ? ` ${index + 1}` : ""}
							</a>
						) : (
							"Con comprobante"
						)}
					</span>
				))}
			</p>
			{note && <p className="text-pending-strong mt-1">{note}</p>}
			{transfer.voidedAt ? (
				<p className="text-danger-strong mt-1">
					Anulada el {date(santiagoDay(transfer.voidedAt))}. No paga nada.
				</p>
			) : null}
			{transfer.uses.length ? (
				<ul className="mt-2">
					{transfer.uses.map((use) => (
						<li className="flex justify-between gap-4 py-0.5" key={use.allocationId}>
							<span className="min-w-0 [overflow-wrap:anywhere]">
								{use.expenseName}
								{use.held ? <span className="text-pending-strong"> · gasto eliminado</span> : null}
							</span>
							<span className="shrink-0 whitespace-nowrap">{money(use.amountMinor, currency)}</span>
						</li>
					))}
				</ul>
			) : null}
			{transfer.settledMinor > 0 ? (
				<p className="mt-2 flex justify-between gap-4">
					<span className="min-w-0">Paga un acuerdo entre varias personas</span>
					<span className="shrink-0 whitespace-nowrap">
						{money(transfer.settledMinor, currency)}
					</span>
				</p>
			) : null}
			{transfer.heldMinor > 0 ? (
				<p className="text-ink-muted mt-2">
					{money(transfer.heldMinor, currency)} quedan reservados para un gasto eliminado. Vuelven a
					pagarlo si alguien de la casa lo restaura.
				</p>
			) : null}
			{!transfer.voidedAt && transfer.retiredMinor > 0 ? (
				<p className="text-ink-muted mt-2">
					{money(transfer.retiredMinor, currency)} se anularon o archivaron. No generan saldo a
					favor.
				</p>
			) : null}
			{transfer.unappliedMinor > 0 ? (
				<p className="mt-2">
					<span className="text-pending-strong font-semibold">
						{money(transfer.unappliedMinor, currency)} no están pagando nada.
					</span>
					{foreign
						? null
						: ` ${transfer.creditMinor ? creditAdvice(names, transfer) : unusedAdvice(names, transfer)}`}
				</p>
			) : null}
			{participantId && !transfer.voidedAt && sent && !foreign ? (
				<div className="mt-2 flex flex-wrap gap-2">
					{transfer.unappliedMinor > 0 ? (
						<Button onClick={() => setDialog("apply")} variant="secondary">
							Usar en lo que debo
						</Button>
					) : null}
					{transfer.canVoid && !transfer.settledMinor && !transfer.heldMinor ? (
						<Button className="first:-ml-5" onClick={() => setDialog("void")} variant="ghost">
							Anular
						</Button>
					) : null}
					<Dialog
						description={
							dialog === "void"
								? `Hazlo solo si esta transferencia nunca ocurrió. Volverás a deber a ${other} lo que paga hoy. No se puede deshacer.`
								: `Este dinero ya lo recibió ${other}. Úsalo para pagar lo que todavía le debes.`
						}
						onClose={() => setDialog(null)}
						open={dialog !== null}
						title={dialog === "void" ? "Anular la transferencia" : "Usar el dinero disponible"}
					>
						{dialog === "void" ? (
							<VoidTransfer
								onClose={() => setDialog(null)}
								participantId={participantId}
								transfer={transfer}
							/>
						) : dialog === "apply" ? (
							<ApplyTransfer
								onClose={() => setDialog(null)}
								participantId={participantId}
								transferId={transfer.id}
							/>
						) : null}
					</Dialog>
				</div>
			) : null}
		</li>
	);
}

function VoidTransfer({
	onClose,
	participantId,
	transfer,
}: {
	onClose: () => void;
	participantId: string;
	transfer: AccountTransfer;
}) {
	const { error, pending, run } = useRequest();
	return (
		<div className="grid gap-5 text-sm">
			{transfer.creditMinor > 0 ? (
				<p>También perderás {money(transfer.creditMinor)} de saldo a favor.</p>
			) : null}
			{error ? <ErrorMessage>{error.message}</ErrorMessage> : null}
			<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
				<Button disabled={pending} onClick={onClose} variant="secondary">
					Volver
				</Button>
				<Button
					disabled={pending}
					onClick={() =>
						run(
							() =>
								voidFormerTransfer(
									participantId,
									transfer.id,
									transfer.uses.map(({ allocationId, reimbursedMinor, remainingMinor }) => ({
										id: allocationId,
										reimbursedMinor,
										remainingMinor,
									})),
								),
							onClose,
						)
					}
					variant="danger"
				>
					{pending ? "Anulando…" : `Anular ${money(transfer.amountMinor)}`}
				</Button>
			</div>
		</div>
	);
}

function ApplyTransfer({
	onClose,
	participantId,
	transferId,
}: {
	onClose: () => void;
	participantId: string;
	transferId: string;
}) {
	const { error, pending, run } = useRequest();
	const [preview, setPreview] = useState<TransferApplicationPreview | null>(null);
	return (
		<div className="grid gap-5 text-sm">
			<div aria-live="polite" className="min-h-16">
				{preview?.lines.length ? (
					<ul className="divide-line divide-y">
						{preview.lines.map((line) => (
							<li className="flex justify-between gap-4 py-2" key={line.shareId}>
								<span className="min-w-0 [overflow-wrap:anywhere]">{line.name}</span>
								<strong className="shrink-0 whitespace-nowrap">{money(line.amountMinor)}</strong>
							</li>
						))}
					</ul>
				) : preview ? (
					<p>No le debes nada ahora. El dinero queda disponible.</p>
				) : (
					<p className="text-ink-muted">Revisa qué pagaría antes de confirmarlo.</p>
				)}
			</div>
			{error ? <ErrorMessage>{error.message}</ErrorMessage> : null}
			<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
				<Button disabled={pending} onClick={onClose} variant="secondary">
					Volver
				</Button>
				{preview?.confirmationToken ? (
					<Button
						disabled={pending}
						onClick={() =>
							run(
								() => applyFormerTransfer(participantId, transferId, preview.confirmationToken!),
								onClose,
							)
						}
					>
						{pending ? "Guardando…" : `Pagar ${money(preview.amountMinor)}`}
					</Button>
				) : preview ? null : (
					<Button
						disabled={pending}
						onClick={() =>
							run(() => previewFormerApplication(participantId, transferId), setPreview, false)
						}
					>
						{pending ? "Revisando…" : "Revisar"}
					</Button>
				)}
			</div>
		</div>
	);
}
