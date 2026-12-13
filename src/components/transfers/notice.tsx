import { TriangleAlert } from "lucide-react";
import Link from "next/link";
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
		? "Este dinero se liberó antes de que Depto guardara el motivo. Comprueba si ya volviste a registrar el mismo pago antes de aplicarlo."
		: null;
}

/** Restoring the expense also restores the original application of this transfer. */
export function HeldMoneyNotice({
	amountMinor,
	expenseNames,
	sent,
}: {
	amountMinor: number;
	expenseNames: string[];
	sent: boolean;
}) {
	const one = expenseNames.length === 1;
	return (
		<Notice>
			<p>
				<strong className="tabular-nums">{formatMoney(amountMinor)}</strong> están reservados en{" "}
				{one ? "un gasto eliminado" : "gastos eliminados"}: {expenseNames.join(", ")}. El dinero no
				se perdió, pero no paga otra deuda mientras {one ? "siga eliminado" : "sigan eliminados"}.
			</p>
			<p className="mt-2">
				{sent ? "No transfieras de nuevo por esto. " : ""}
				Para recuperarlo, revisa y restaura {one ? "el gasto" : "los gastos"} en{" "}
				<Link className="font-semibold underline underline-offset-4" href="/expenses/deleted">
					Gastos eliminados
				</Link>
				. Después {sent ? "podrás" : "quien transfirió podrá"} dejarlo aplicado o usarlo en otro
				gasto.
			</p>
		</Notice>
	);
}

/** Where to use money that was sent but pays nothing. */
export function unappliedMoneyHref({ transferIds }: UnappliedMoney): string {
	return transferIds.length === 1
		? `/transfers/${encodeURIComponent(transferIds[0])}/apply`
		: "/transfers?filter=open";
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
				{recipientName ? "Ya hay" : "Ya le transferiste"}{" "}
				<strong className="tabular-nums">{formatMoney(money.amountMinor)}</strong>{" "}
				{recipientName ? `transferidos a ${recipientName} ` : ""}que no pagan ningún gasto. Antes de
				usar ese dinero, revisa si ya registraste el mismo pago otra vez.
			</p>
			<Link
				className="text-warning-strong mt-1 inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
				href={unappliedMoneyHref(money)}
			>
				{money.transferIds.length === 1 ? "Aplicar ese dinero" : "Ver esas transferencias"}
			</Link>
		</Notice>
	);
}
