import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { DraftBillNote } from "@/components/expenses/draft-bill-note";
import { DraftEditor } from "@/components/expenses/draft-form";
import { requireHouseholdPage } from "@/lib/auth/page";
import { FORM_COLUMN } from "@/lib/const/layout";
import { findDraftBill } from "@/lib/db/bill-links";
import { findExpenseDraft } from "@/lib/db/expense-drafts";
import { listExpenseKinds } from "@/lib/db/expense-kinds";
import { findActiveParticipants } from "@/lib/db/participants";
import { readPresetCatalog } from "@/lib/db/split-presets";
import { expenseDraftPath } from "@/lib/types/expense-draft";

export const metadata: Metadata = { title: "Editar borrador" };

export default async function EditExpenseDraftPage({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	const { actor } = await requireHouseholdPage();
	const { id } = await params;
	const [found, bill, participants, expenseKinds, presets] = await Promise.all([
		findExpenseDraft(actor, id),
		findDraftBill(actor.householdId, id),
		findActiveParticipants(actor.householdId),
		listExpenseKinds(actor.householdId),
		readPresetCatalog(actor),
	]);
	if (found.err || bill.err || participants.err || expenseKinds.err)
		throw new Error("Could not load draft editor.");
	if (!found.val) notFound();
	const { draft } = found.val;
	if (draft.status !== "open") redirect(expenseDraftPath(draft.id));
	return (
		<main className="mx-auto max-w-6xl px-4 py-7 sm:px-7 sm:py-10">
			<div className={FORM_COLUMN}>
				<Link
					className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
					href={expenseDraftPath(draft.id)}
				>
					← Volver al borrador
				</Link>
				{bill.val ? (
					<DraftBillNote amountMinor={draft.content.amountMinor} bill={bill.val} />
				) : null}
			</div>
			<DraftEditor
				draft={draft}
				expenseKinds={expenseKinds.val}
				participants={participants.val}
				presets={presets.ok ? presets.val : null}
			/>
		</main>
	);
}
