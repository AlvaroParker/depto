import type { Metadata } from "next";
import { FileX2, Pencil } from "lucide-react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { DraftActions } from "@/components/expenses/draft-actions";
import { DraftBillNote } from "@/components/expenses/draft-bill-note";
import { draftEditedLabel, UNNAMED_DRAFT } from "@/components/expenses/draft-labels";
import { DraftVisibilityBadge } from "@/components/expenses/draft-list";
import { DraftSummary } from "@/components/expenses/draft-summary";
import { ExpenseKindIcon } from "@/components/expenses/expense-kind-icon";
import { EmptyState } from "@/components/ui/empty-state";
import { requireHouseholdPage } from "@/lib/auth/page";
import { findDraftBill } from "@/lib/db/bill-links";
import { findExpenseDraft } from "@/lib/db/expense-drafts";
import { listExpenseKinds } from "@/lib/db/expense-kinds";
import { findExpenseById } from "@/lib/db/expenses";
import { findActiveParticipants } from "@/lib/db/participants";
import { reviewExpenseDraft } from "@/lib/services/expense-drafts";
import { expenseDraftPath } from "@/lib/types/expense-draft";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { participantNames } from "@/lib/util/participant-names";

export const metadata: Metadata = { title: "Revisar borrador" };

export default async function ExpenseDraftPage({ params }: { params: Promise<{ id: string }> }) {
	const { actor, membership } = await requireHouseholdPage();
	const [found, expenseKinds, members] = await Promise.all([
		findExpenseDraft(actor, (await params).id),
		listExpenseKinds(actor.householdId),
		findActiveParticipants(actor.householdId),
	]);
	if (found.err || expenseKinds.err || members.err)
		throw new Error("Could not load expense draft.");
	if (!found.val) notFound();
	const { draft } = found.val;
	if (draft.publishedExpenseId) {
		const published = await findExpenseById(actor.householdId, draft.publishedExpenseId);
		if (published.err) throw new Error("Could not load published expense.");
		if (published.val) redirect(`/expenses/${published.val.id}`);
	}

	const backLink = (
		<Link
			className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
			href="/expenses/drafts"
		>
			← Todos los borradores
		</Link>
	);
	if (draft.status === "discarded" || draft.publishedExpenseId)
		return (
			<main className="mx-auto max-w-3xl px-4 py-7 sm:px-7 sm:py-10">
				{draft.publishedExpenseId ? null : backLink}
				<h1 className="sr-only">
					{draft.publishedExpenseId ? "Borrador publicado" : "Borrador descartado"}
				</h1>
				<div className="mt-6" role={draft.publishedExpenseId ? "alert" : undefined}>
					<EmptyState
						description={
							draft.publishedExpenseId
								? "Este borrador se publicó y después se eliminó el gasto. No se volvió a crear. Consulta con tu casa antes de registrarlo otra vez."
								: `${draft.updatedByName} lo descartó. Sus datos y su comprobante se borraron.`
						}
						icon={FileX2}
						title={
							draft.publishedExpenseId
								? "El gasto publicado se eliminó"
								: "Este borrador ya no existe"
						}
					/>
				</div>
				{draft.publishedExpenseId ? backLink : null}
			</main>
		);

	const [review, bill] = await Promise.all([
		reviewExpenseDraft(draft, actor.householdId),
		findDraftBill(actor.householdId, draft.id),
	]);
	if ("kind" in review || bill.err) throw new Error("Could not review expense draft.");
	const { content } = draft;
	const kind = expenseKinds.val.find((candidate) => candidate.id === content.kindId);
	const names = participantNames([...draft.participants, ...members.val]);
	const payer = names.get(content.paidByParticipantId ?? "");
	const facts = [
		"Borrador",
		...(kind ? [kind.name] : []),
		...(content.expenseDate ? [formatExpenseDate(content.expenseDate)] : []),
	];
	return (
		<main className="mx-auto max-w-5xl min-w-0 px-4 py-7 sm:px-7 sm:py-10">
			<div className="flex items-center justify-between gap-4">
				{backLink}
				<Link
					className="border-line-strong bg-paper inline-flex min-h-11 items-center gap-2 rounded-full border px-4 text-sm font-semibold"
					href={`${expenseDraftPath(draft.id)}/edit`}
				>
					<Pencil aria-hidden size={16} /> Editar
				</Link>
			</div>
			<header className="mt-8 grid min-w-0 gap-5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
				<div className="grid min-w-0 grid-cols-[3rem_minmax(0,1fr)] gap-4">
					<span className="bg-accent/10 text-accent-strong mt-1 grid size-12 place-items-center rounded-2xl">
						<ExpenseKindIcon aria-hidden iconKey={kind?.iconKey ?? "other"} size={22} />
					</span>
					<div className="min-w-0">
						<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
							{facts.join(" · ")}
						</p>
						<h1 className="font-display mt-2 text-3xl font-semibold tracking-[-0.03em] [overflow-wrap:anywhere] sm:text-5xl">
							{draft.name ?? UNNAMED_DRAFT}
						</h1>
						<p className="text-ink-muted mt-3 [overflow-wrap:anywhere]">
							{payer ? (
								<>
									Pagó <strong className="text-ink">{payer}</strong>
								</>
							) : (
								"Falta indicar quién pagó"
							)}
							{content.description ? ` · ${content.description}` : ""}
						</p>
					</div>
				</div>
				<strong className="font-display max-w-full text-[clamp(1.75rem,8vw,2.25rem)] leading-none [overflow-wrap:anywhere]">
					{content.amountMinor ? formatMoney(content.amountMinor, content.currency) : "Sin monto"}
				</strong>
			</header>
			<div className="mt-6 flex flex-wrap items-center gap-x-3 gap-y-2">
				<DraftVisibilityBadge {...draft} />
				<p className="text-ink-muted text-sm">
					{draftEditedLabel(draft)}. Aún no afecta saldos ni pagos.
				</p>
			</div>
			{bill.val ? <DraftBillNote amountMinor={content.amountMinor} bill={bill.val} /> : null}

			<div className="mt-9 grid min-w-0 items-start gap-9 lg:grid-cols-[minmax(0,1fr)_20rem]">
				<DraftSummary draft={draft} names={names} review={review} />
				<DraftActions
					draft={{
						canDiscard: draft.canDiscard,
						creatorName: draft.creatorName,
						id: draft.id,
						isCreator: draft.isCreator,
						version: draft.version,
						visibility: draft.visibility,
					}}
					householdName={membership.householdName}
					ready={review.ready}
					sendEmail={content.sendEmailNotifications}
				/>
			</div>
		</main>
	);
}
