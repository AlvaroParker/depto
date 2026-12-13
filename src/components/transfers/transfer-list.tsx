import { ArrowDownLeft, ArrowUpRight, Paperclip } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import type { TransferSummary } from "@/lib/types/transfer";
import { santiagoDate } from "@/lib/util/calendar";
import { cn } from "@/lib/util/cn";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { withoutDepartureNote } from "@/lib/util/participant-names";

function expensesLabel({ expenseCount, expenseNames }: TransferSummary): string {
	if (!expenseCount) return "No paga ningún gasto";
	const others = expenseCount - expenseNames.length;
	return `${expenseNames.join(", ")}${others ? ` y ${others} más` : ""}`;
}

/** What is missing from an older payment, when Depto does not know all of it. */
function missingRecord(transfer: TransferSummary): string {
	const { amountMinor, originalAmountMinor, unsupportedCurrency } = transfer;
	if (unsupportedCurrency || originalAmountMinor === undefined) return "";
	if (originalAmountMinor === null) return " · No conservamos el monto original";
	return originalAmountMinor === amountMinor
		? ""
		: ` · Solo conservamos el registro de ${formatMoney(amountMinor)}`;
}

export function TransferList({ transfers }: { transfers: TransferSummary[] }) {
	return (
		<ul className="border-line divide-line bg-paper divide-y overflow-hidden rounded-3xl border">
			{transfers.map((transfer) => {
				const { amountMinor, counterparty, direction, heldMinor, id, paidOn, recordedAt } =
					transfer;
				const sent = direction === "sent";
				const voided = transfer.voidedAt !== null;
				const Icon = sent ? ArrowUpRight : ArrowDownLeft;
				return (
					<li key={id}>
						<Link
							className="hover:bg-paper-strong/70 focus-visible:outline-ink grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 px-4 py-4 transition focus-visible:outline-2 focus-visible:-outline-offset-2 sm:px-6"
							href={`/transfers/${encodeURIComponent(id)}`}
						>
							<span className="flex min-w-0 items-start gap-2 font-semibold">
								<Icon
									aria-hidden
									className={cn(
										"mt-1 shrink-0",
										voided
											? "text-ink-faint"
											: sent
												? "text-pending-strong"
												: "text-positive-strong",
									)}
									size={16}
								/>
								<span className="min-w-0 [overflow-wrap:anywhere]">
									{sent ? "A" : "De"}{" "}
									{counterparty.member
										? counterparty.name
										: withoutDepartureNote(counterparty.name)}
								</span>
							</span>
							<span
								className={cn(
									"text-right font-semibold tabular-nums",
									voided && "text-ink-faint line-through",
								)}
							>
								{transfer.unsupportedCurrency ? (
									"Otra moneda"
								) : (
									<>
										{transfer.originalAmountMinor === null ? (
											<span className="text-xs font-normal">Al menos </span>
										) : null}
										{formatMoney(transfer.originalAmountMinor ?? amountMinor)}
									</>
								)}
							</span>
							<span className="text-ink-muted col-span-2 min-w-0 pl-6 text-xs leading-5 [overflow-wrap:anywhere]">
								{paidOn
									? formatExpenseDate(paidOn)
									: `Sin fecha de pago · registrada el ${formatExpenseDate(santiagoDate(recordedAt))}`}
								{voided ? null : ` · ${expensesLabel(transfer)}`}
								{missingRecord(transfer)}
								{transfer.hasProof ? (
									<>
										{" · "}
										<span className="whitespace-nowrap">
											<Paperclip aria-hidden className="inline align-[-1px]" size={12} /> Con
											comprobante
										</span>
									</>
								) : null}
							</span>
							{voided || transfer.unappliedMinor || heldMinor || !counterparty.member ? (
								<span className="col-span-2 mt-1 flex flex-wrap gap-1.5 pl-6">
									{voided ? <Badge>Anulada</Badge> : null}
									{transfer.unsupportedCurrency &&
									!voided &&
									(transfer.unappliedMinor || heldMinor) ? (
										<Badge tone="pending">Revisa la moneda del pago</Badge>
									) : null}
									{!transfer.unsupportedCurrency && !voided && transfer.unappliedMinor ? (
										<Badge tone="pending">{formatMoney(transfer.unappliedMinor)} sin aplicar</Badge>
									) : null}
									{!transfer.unsupportedCurrency && heldMinor ? (
										<Badge tone="pending">{formatMoney(heldMinor)} en un gasto eliminado</Badge>
									) : null}
									{counterparty.member ? null : <Badge>Ya no está en el hogar</Badge>}
								</span>
							) : null}
						</Link>
					</li>
				);
			})}
		</ul>
	);
}
