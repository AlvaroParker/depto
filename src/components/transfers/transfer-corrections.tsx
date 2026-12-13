"use client";

import { LoaderCircle } from "lucide-react";
import { useRef, useState, useTransition } from "react";
import type { Result } from "ts-results";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { releaseAllocation, voidTransfer } from "@/lib/api/transfers";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import { TRANSFER_CHANGED_CODE, TRANSFER_HELD_CODE } from "@/lib/const/transfers";
import type {
	ChangedTransfer,
	TransferAllocation,
	TransferDetail,
	TransferError,
} from "@/lib/types/transfer";
import { formatDateTime, formatMoney } from "@/lib/util/format";

interface CorrectionProps {
	/** The transfer changed meanwhile, so the dialog needs current data. */
	onChanged: () => void;
	onClose: () => void;
	onDone: (message: string) => void;
	transfer: TransferDetail;
}

/** Sends one correction at a time. Nothing changes if the transfer is not what the person saw. */
function useCorrection({ onChanged, onClose, onDone }: Omit<CorrectionProps, "transfer">) {
	const [error, setError] = useState("");
	const [pending, startTransition] = useTransition();
	const busy = useRef(false);

	function close() {
		if (busy.current) return;
		setError("");
		onClose();
	}

	function send(
		request: () => Promise<Result<ChangedTransfer, TransferError>>,
		messages: { done: string; repeated: string },
	) {
		if (busy.current) return;
		busy.current = true;
		setError("");
		startTransition(async () => {
			const result = await request();
			busy.current = false;
			if (result.ok) {
				onDone(result.val.replayed ? messages.repeated : messages.done);
				return;
			}
			setError(result.val.message);
			if (
				result.val.code === TRANSFER_CHANGED_CODE ||
				result.val.code === TRANSFER_HELD_CODE ||
				result.val.code === UNSUPPORTED_PAYMENT_CURRENCY.code
			) {
				onChanged();
			}
		});
	}

	return { close, error, pending, send };
}

function DialogActions({
	confirmLabel,
	error,
	onCancel,
	onConfirm,
	pending,
}: {
	confirmLabel: string;
	error: string;
	onCancel: () => void;
	onConfirm: () => void;
	pending: boolean;
}) {
	const gesture = useConfirmationGesture();
	return (
		<>
			{error ? (
				<p className="text-danger text-sm leading-5" role="alert">
					{error}
				</p>
			) : null}
			<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
				<Button disabled={pending} onClick={onCancel} variant="ghost">
					Cancelar
				</Button>
				<Button
					disabled={pending}
					onPointerDown={gesture.onPointerDown}
					onClick={(event) => {
						if (gesture.accept(event)) onConfirm();
					}}
					variant="danger"
				>
					{pending ? (
						<LoaderCircle aria-hidden className="motion-safe:animate-spin" size={16} />
					) : null}
					{confirmLabel}
				</Button>
			</div>
		</>
	);
}

export function ReleaseDialog({
	allocation,
	transfer,
	...callbacks
}: CorrectionProps & { allocation: TransferAllocation | null }) {
	const { close, error, pending, send } = useCorrection(callbacks);
	const share = allocation && transfer.shares[allocation.shareId];
	const amount = formatMoney(allocation?.amountMinor ?? 0);
	return (
		<Dialog
			description={
				allocation?.appliedAt
					? `${allocation.expenseName} · Reasignado el ${formatDateTime(allocation.appliedAt)}`
					: allocation?.expenseName
			}
			onClose={close}
			open={allocation !== null}
			title="Dejar de aplicar a este gasto"
		>
			{allocation && share ? (
				<div className="grid gap-5">
					<ul className="grid list-disc gap-2 pl-5 text-sm leading-6 [overflow-wrap:anywhere]">
						<li>
							Volverás a deber{" "}
							<strong className="tabular-nums">
								{formatMoney(share.remainingMinor + allocation.amountMinor)}
							</strong>{" "}
							por este gasto.
						</li>
						<li>
							Los {amount} siguen registrados como transferidos a {transfer.creditor.name}, pero
							quedan sin aplicar hasta que los uses en otro gasto.
						</li>
						{share.remainingMinor === 0 ? (
							<li>Si la parte tenía un comprobante, se conserva en el historial del gasto.</li>
						) : null}
					</ul>
					<DialogActions
						confirmLabel="Dejar de aplicar"
						error={error}
						onCancel={close}
						onConfirm={() =>
							send(() => releaseAllocation(transfer.id, allocation.id, share.remainingMinor), {
								done: `${amount} quedaron sin aplicar. Ya puedes usarlos en otro gasto.`,
								repeated: `Los ${amount} ya no se aplicaban a ese gasto.`,
							})
						}
						pending={pending}
					/>
				</div>
			) : null}
		</Dialog>
	);
}

export function VoidDialog({ open, transfer, ...callbacks }: CorrectionProps & { open: boolean }) {
	const { close, error, pending, send } = useCorrection(callbacks);
	const active = transfer.allocations.filter(({ releasedAt }) => !releasedAt);
	// One transfer can pay the same expense twice, after being released and applied again.
	const byShare = new Map<string, { expenseName: string; paidMinor: number }>();
	for (const { amountMinor, expenseName, shareId } of active) {
		const paidMinor = (byShare.get(shareId)?.paidMinor ?? 0) + amountMinor;
		byShare.set(shareId, { expenseName, paidMinor });
	}
	const total = formatMoney(transfer.amountMinor);
	return (
		<Dialog
			description={
				transfer.originalAmountMinor === undefined
					? `Los ${total} a ${transfer.creditor.name} dejarán de contar como transferidos. Esto no se puede deshacer.`
					: `Anularás el pago a ${transfer.creditor.name}. Solo los ${total} que conservamos en el registro afectan los saldos. Esto no se puede deshacer.`
			}
			onClose={close}
			open={open}
			title="Anular transferencia"
		>
			<div className="grid gap-5">
				{byShare.size ? (
					<div>
						<h3 className="mb-2 text-sm font-medium" id="void-consequences">
							Volverás a deber
						</h3>
						<ul
							aria-labelledby="void-consequences"
							className="border-line divide-line focus-visible:outline-ink max-h-[clamp(8rem,30dvh,16rem)] divide-y overflow-y-auto overscroll-contain rounded-2xl border focus-visible:outline-2 focus-visible:-outline-offset-2"
							tabIndex={0}
						>
							{[...byShare].map(([shareId, { expenseName, paidMinor }]) => {
								const share = transfer.shares[shareId];
								const kept = (share?.reimbursedMinor ?? paidMinor) - paidMinor;
								return (
									<li
										className="grid grid-cols-[minmax(0,1fr)_auto] gap-4 px-4 py-2.5"
										key={shareId}
									>
										<div className="min-w-0">
											<p className="text-sm leading-5 font-medium [overflow-wrap:anywhere]">
												{expenseName}
											</p>
											{kept > 0 ? (
												<p className="text-ink-muted text-xs leading-5 tabular-nums">
													Se mantienen {formatMoney(kept)} de otros pagos
												</p>
											) : null}
										</div>
										<p className="text-sm leading-5 font-semibold tabular-nums">
											{formatMoney((share?.remainingMinor ?? 0) + paidMinor)}
										</p>
									</li>
								);
							})}
						</ul>
					</div>
				) : null}
				<p className="text-ink-muted text-sm leading-6">
					{transfer.unappliedMinor
						? `También dejarán de estar disponibles ${formatMoney(transfer.unappliedMinor)} sin aplicar. `
						: ""}
					Hazlo solo si el dinero nunca se movió. Si solo paga el gasto equivocado, usa «Dejar de
					aplicar».
					{transfer.proofs.some((proof) => !proof.expenseId)
						? " Se conservan los comprobantes de la transferencia."
						: ""}
					{byShare.size
						? " Los comprobantes de las partes quedan en el historial de cada gasto."
						: ""}
				</p>
				<DialogActions
					confirmLabel="Anular transferencia"
					error={error}
					onCancel={close}
					onConfirm={() =>
						send(
							() =>
								voidTransfer(
									transfer.id,
									active.map(({ id, shareId }) => {
										const { remainingMinor, reimbursedMinor } = transfer.shares[shareId];
										return { id, remainingMinor, reimbursedMinor };
									}),
								),
							{
								done: active.length
									? "Transferencia anulada. Los gastos que pagaba vuelven a estar pendientes."
									: "Transferencia anulada.",
								repeated: "Esta transferencia ya estaba anulada.",
							},
						)
					}
					pending={pending}
				/>
			</div>
		</Dialog>
	);
}
