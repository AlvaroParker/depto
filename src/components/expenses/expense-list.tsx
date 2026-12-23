import { ArrowRight, CheckCircle2, Clock3, Paperclip, WalletCards } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { ExpenseKindIcon } from "@/components/expenses/expense-kind-icon";
import { EmptyState } from "@/components/ui/empty-state";
import type { ExpenseSummary } from "@/lib/types/expense";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";

export function ExpenseList({
	expenses,
	personalParticipantId,
	showPersonalEmptyState = Boolean(personalParticipantId),
}: {
	expenses: ExpenseSummary[];
	personalParticipantId?: string | null;
	showPersonalEmptyState?: boolean;
}) {
	if (expenses.length === 0) {
		if (showPersonalEmptyState) {
			return (
				<EmptyState
					action={
						<Link
							className="border-line-strong bg-paper inline-flex min-h-11 items-center rounded-full border px-5 text-sm font-semibold"
							href="/expenses?pending=all"
						>
							Ver todos los gastos
						</Link>
					}
					description="Tus reembolsos están al día. Cuando tengas una parte pendiente, aparecerá aquí."
					icon={CheckCircle2}
					title="No tienes pagos pendientes"
				/>
			);
		}
		return (
			<EmptyState
				action={
					<Link
						className="bg-accent text-accent-foreground inline-flex min-h-11 items-center rounded-full px-5 text-sm font-semibold"
						href="/expenses/new"
					>
						Agregar el primer gasto
					</Link>
				}
				description="Cuando registres un gasto compartido, aparecerá aquí con su división."
				icon={Paperclip}
				title="Todavía no hay gastos"
			/>
		);
	}
	return (
		<div className="grid gap-3">
			{expenses.map((expense) => {
				const pending = expense.shares.filter(
					(share) => share.status === "pending" && share.shareAmountMinor > 0,
				).length;
				const personalShare = personalParticipantId
					? expense.shares.find((share) => share.participant.id === personalParticipantId)
					: undefined;
				const paidByPersonalParticipant = expense.payer.id === personalParticipantId;
				return (
					<Link
						className="group border-line bg-paper hover:border-line-strong hover:shadow-card grid max-w-full min-w-0 gap-4 rounded-2xl border p-4 transition sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center sm:px-5"
						href={`/expenses/${expense.id}`}
						key={expense.id}
					>
						<div className="grid min-w-0 grid-cols-[2.75rem_minmax(0,1fr)] items-center gap-3">
							<span className="bg-accent/9 text-accent-strong grid size-11 place-items-center rounded-xl">
								<ExpenseKindIcon aria-hidden iconKey={expense.kind.iconKey} size={19} />
							</span>
							<div className="min-w-0">
								<div className="flex items-center gap-2">
									<h2 className="truncate font-semibold">{expense.name}</h2>
									{expense.hasReceipt ? (
										<Paperclip
											aria-label="Con comprobante"
											className="text-accent-strong"
											size={15}
										/>
									) : null}
								</div>
								<p className="text-ink-muted mt-1 truncate text-sm">
									{expense.kind.name} · {formatExpenseDate(expense.expenseDate)} · Pagó{" "}
									{expense.payer.name}
									{expense.splitMode === "open"
										? " · Cuenta abierta"
										: expense.splitMode === "custom"
											? " · División específica"
											: ""}
								</p>
							</div>
						</div>
						<div className="flex max-w-full min-w-0 items-center justify-between gap-3 [overflow-wrap:anywhere] sm:block sm:text-right [&>div]:max-w-full [&>div]:min-w-0">
							{paidByPersonalParticipant && !personalShare ? (
								<div>
									<strong className="font-display text-xl">
										{formatMoney(expense.amountMinor, expense.currency)}
									</strong>
									<div className="mt-1">
										<Badge tone="paid">
											<CheckCircle2 aria-hidden size={13} /> Pagaste tú
										</Badge>
									</div>
								</div>
							) : personalShare?.shareAmountMinor === 0 ? (
								<div>
									<strong className="font-display text-xl">
										{formatMoney(expense.amountMinor, expense.currency)}
									</strong>
									<div className="mt-1">
										<Badge tone="neutral">Sin monto asignado</Badge>
									</div>
								</div>
							) : personalShare?.status === "pending" ? (
								<div>
									<p className="text-pending-strong flex items-center gap-1.5 text-xs font-bold tracking-wide uppercase sm:justify-end">
										<WalletCards aria-hidden size={14} /> Debes
									</p>
									<strong className="font-display mt-0.5 block text-xl">
										{formatMoney(
											personalShare.remainingMinor ?? personalShare.shareAmountMinor,
											expense.currency,
										)}
									</strong>
									<p className="text-ink-faint mt-1 text-xs">
										Total {formatMoney(expense.amountMinor, expense.currency)}
									</p>
								</div>
							) : personalShare ? (
								<div>
									<strong className="font-display text-xl">
										{formatMoney(expense.amountMinor, expense.currency)}
									</strong>
									<div className="mt-1">
										<Badge tone="paid">
											<CheckCircle2 aria-hidden size={13} />{" "}
											{paidByPersonalParticipant
												? "Pagaste tú"
												: personalShare.settledMinor
													? "Tu parte saldada"
													: "Tu parte pagada"}
										</Badge>
									</div>
								</div>
							) : (
								<div>
									<strong className="font-display text-xl">
										{formatMoney(expense.amountMinor, expense.currency)}
									</strong>
									<div className="mt-1">
										{pending ? (
											<Badge tone="pending">
												<Clock3 aria-hidden size={13} /> {pending} pendiente
												{pending === 1 ? "" : "s"}
											</Badge>
										) : (
											<Badge tone="paid">
												<CheckCircle2 aria-hidden size={13} /> Al día
											</Badge>
										)}
									</div>
								</div>
							)}
						</div>
						<ArrowRight
							aria-hidden
							className="text-ink-faint group-hover:text-accent-strong hidden transition sm:block"
							size={19}
						/>
					</Link>
				);
			})}
		</div>
	);
}
