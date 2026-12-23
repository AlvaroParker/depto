import type { Metadata } from "next";
import { History, Pencil, Paperclip } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getPageContext, requireHouseholdPage } from "@/lib/auth/page";
import { ReimbursementList } from "@/components/expenses/reimbursement-list";
import { ExpenseKindIcon } from "@/components/expenses/expense-kind-icon";
import { ItemizedReceipt } from "@/components/expenses/itemized-receipt";
import { ReceiptField } from "@/components/expenses/receipt-field";
import { ReceiptViewer } from "@/components/expenses/receipt-viewer";
import { findExpenseById, findExpenseForReview } from "@/lib/db/expenses";
import { findBankTransferDetails } from "@/lib/db/bank-accounts";
import { getDatabase } from "@/lib/db/bindings";
import { readParticipantNames } from "@/lib/db/participants";
import { findAppliedTransferProofs } from "@/lib/db/reimbursements";
import { findUnappliedMoney } from "@/lib/db/transfer-history";
import { formatDateTime, formatExpenseDate, formatMoney } from "@/lib/util/format";
import { buildReceiptBreakdown } from "@/lib/util/receipt-breakdown";

interface ExpenseDetailPageProps {
	params: Promise<{ id: string }>;
}

export async function generateMetadata({ params }: ExpenseDetailPageProps): Promise<Metadata> {
	const context = await getPageContext();
	if (context.kind !== "household") return { title: "Gasto" };
	const result = await findExpenseById(context.actor.householdId, (await params).id);
	return { title: result.ok && result.val ? result.val.name : "Gasto" };
}

export default async function ExpenseDetailPage({ params }: ExpenseDetailPageProps) {
	const { actor } = await requireHouseholdPage();
	const result = await findExpenseForReview(
		actor.householdId,
		(await params).id,
		undefined,
		actor.participantId,
	);
	if (result.err) throw new Error("Could not load expense.");
	if (!result.val) notFound();
	const expense = result.val;
	const [bankTransferDetails, unapplied, roster, transferProofs] = await Promise.all([
		findBankTransferDetails(actor.householdId, expense.payer.id),
		findUnappliedMoney(actor),
		readParticipantNames(getDatabase(), actor.householdId),
		findAppliedTransferProofs(actor, expense.id),
	]);
	if (bankTransferDetails.err) throw new Error("Could not load bank transfer details.");
	if (unapplied.err || transferProofs.err) throw new Error("Could not load transfers.");
	const breakdown = expense.itemization
		? buildReceiptBreakdown({
				roster,
				expense,
				itemization: expense.itemization,
				viewerParticipantId: actor.participantId,
			})
		: null;
	const names = roster.participants;
	const participantNames = Object.fromEntries(
		expense.shares.map(({ participant }) => [participant.id, names.get(participant.id)!]),
	);
	const payerName = names.get(expense.payer.id)!;
	return (
		<main className="mx-auto max-w-5xl min-w-0 px-4 py-7 sm:px-7 sm:py-10">
			<div className="flex items-center justify-between gap-4">
				<Link
					className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
					href="/expenses"
				>
					← Todos los gastos
				</Link>
				<div className="flex shrink-0 gap-1 sm:gap-2">
					<Link
						className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2 rounded-full px-3 text-sm font-semibold"
						href={`/expenses/${expense.id}/history`}
					>
						<History aria-hidden className="hidden sm:block" size={16} /> Historial
					</Link>
					<Link
						className="border-line-strong bg-paper inline-flex min-h-11 items-center gap-2 rounded-full border px-4 text-sm font-semibold"
						href={`/expenses/${expense.id}/edit`}
					>
						<Pencil aria-hidden size={16} /> Editar
					</Link>
				</div>
			</div>
			<header className="mt-8 grid min-w-0 gap-5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
				<div className="grid min-w-0 grid-cols-[3rem_minmax(0,1fr)] gap-4 max-[299px]:grid-cols-1">
					<span className="bg-accent/10 text-accent-strong mt-1 grid size-12 place-items-center rounded-2xl">
						<ExpenseKindIcon aria-hidden iconKey={expense.kind.iconKey} size={22} />
					</span>
					<div className="min-w-0">
						<p className="text-accent-strong text-xs font-bold tracking-[0.18em] [overflow-wrap:anywhere] uppercase">
							{expense.kind.name} · {formatExpenseDate(expense.expenseDate)}
						</p>
						<h1 className="font-display mt-2 text-3xl font-semibold tracking-[-0.03em] [overflow-wrap:anywhere] sm:text-5xl">
							{expense.name}
						</h1>
						<p className="text-ink-muted mt-3 [overflow-wrap:anywhere]">
							Pagó <strong className="text-ink">{payerName}</strong>
							{expense.description ? ` · ${expense.description}` : ""}
						</p>
						{!breakdown && expense.merchantName ? (
							<p className="text-ink-muted mt-1 [overflow-wrap:anywhere]">
								Comercio: {expense.merchantName}
							</p>
						) : null}
					</div>
				</div>
				<strong className="font-display max-w-full text-[clamp(1.75rem,8vw,2.25rem)] leading-none [overflow-wrap:anywhere]">
					{formatMoney(expense.amountMinor, expense.currency)}
				</strong>
			</header>

			<ReimbursementList
				amountMinor={expense.amountMinor}
				currency={expense.currency}
				currentUser={{ participantId: actor.participantId }}
				expenseId={expense.id}
				initialShares={expense.shares}
				itemized={breakdown !== null}
				participantNames={participantNames}
				payeeBankTransferDetails={bankTransferDetails.val}
				payeeName={payerName}
				previousProofs={expense.previousPaymentProofs ?? []}
				splitMode={expense.splitMode}
				transferProofs={transferProofs.val}
				unapplied={unapplied.val[expense.payer.id]}
			/>

			{breakdown ? (
				<ItemizedReceipt
					breakdown={breakdown}
					currency={expense.currency}
					source={
						[expense.merchantName, expense.folio ? `N.º ${expense.folio}` : null]
							.filter(Boolean)
							.join(" · ") || null
					}
				/>
			) : null}

			<section className="border-line mt-4 grid min-w-0 gap-3 rounded-2xl border border-dashed p-5 sm:grid-cols-[auto_1fr] sm:items-center">
				<Paperclip aria-hidden className="text-ink-faint" size={21} />
				<div className="min-w-0">
					<p className="text-ink-muted mb-2 text-sm">
						{expense.hasReceipt
							? "Todo el hogar puede ver el comprobante de este gasto."
							: "Este gasto todavía no tiene comprobante."}
					</p>
					{expense.hasReceipt && expense.receiptFilename ? (
						<ReceiptViewer expenseId={expense.id} filename={expense.receiptFilename} />
					) : null}
					<ReceiptField expenseId={expense.id} receipt={expense.reviewedReceipt ?? null} />
				</div>
			</section>
			<p className="text-ink-faint mt-6 text-xs">Creado {formatDateTime(expense.createdAt)}</p>
		</main>
	);
}
