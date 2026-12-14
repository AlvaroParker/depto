import { TriangleAlert } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import type { TransferAllocation, UnappliedMoney } from "@/lib/types/transfer";
import { cn } from "@/lib/util/cn";
import { formatMoney } from "@/lib/util/format";

/** Something to settle before going on with the money in question. */
export function Notice({
	children,
	className,
	noticeRef,
	role,
}: {
	children: ReactNode;
	className?: string;
	/** Makes the notice focusable from code, for when it answers what the person just did. */
	noticeRef?: Ref<HTMLDivElement>;
	role?: "alert";
}) {
	return (
		<div
			className={cn(
				"border-warning/25 bg-warning/8 focus-visible:outline-warning-strong grid grid-cols-[auto_minmax(0,1fr)] gap-3 rounded-2xl border p-4 text-sm leading-5 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2",
				className,
			)}
			ref={noticeRef}
			role={role}
			tabIndex={noticeRef ? -1 : undefined}
		>
			<TriangleAlert aria-hidden className="text-warning-strong mt-0.5" size={16} />
			<div>{children}</div>
		</div>
	);
}

export function UnsupportedCurrencyNotice() {
	return <Notice role="alert">{UNSUPPORTED_PAYMENT_CURRENCY.message}</Notice>;
}

/** Before the ledger, a second payment record could stand for the same bank transfer. */
export function priorReleaseWarning(
	allocations: readonly Pick<TransferAllocation, "releasedAt" | "releaseReason">[],
) {
	return allocations.some(({ releasedAt, releaseReason }) => releasedAt && !releaseReason)
		? "El historial de este pago está incompleto. Comprueba si ya lo registraste antes de anotarlo otra vez."
		: null;
}

/** Keeps someone from recording again a payment that is already recorded and unused. */
export function UnappliedMoneyNotice({
	className,
	money,
	recipientName,
}: {
	className?: string;
	money: UnappliedMoney;
	/** Leave it out where the recipient is already named right above. */
	recipientName?: string;
}) {
	return (
		<Notice className={className}>
			<p>
				Ya registraste <strong className="tabular-nums">{formatMoney(money.amountMinor)}</strong>
				{recipientName ? ` para ${recipientName}` : ""}. Confirma solo si hiciste otro pago.
			</p>
		</Notice>
	);
}
