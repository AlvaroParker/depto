import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { DraftEditor } from "@/components/expenses/draft-form";
import { requireHouseholdPage } from "@/lib/auth/page";
import { findExpenseDraft } from "@/lib/db/expense-drafts";
import { listExpenseKinds } from "@/lib/db/expense-kinds";
import { findActiveParticipants } from "@/lib/db/participants";
import { expenseDraftPath } from "@/lib/types/expense-draft";

export const metadata: Metadata = { title: "Editar borrador" };

export default async function EditExpenseDraftPage({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	const { actor } = await requireHouseholdPage();
	const [found, participants, expenseKinds] = await Promise.all([
		findExpenseDraft(actor, (await params).id),
		findActiveParticipants(actor.householdId),
		listExpenseKinds(actor.householdId),
	]);
	if (found.err || participants.err || expenseKinds.err)
		throw new Error("Could not load draft editor.");
	if (!found.val) notFound();
	const { draft } = found.val;
	if (draft.status !== "open") redirect(expenseDraftPath(draft.id));
	return (
		<main className="mx-auto max-w-3xl px-4 py-7 sm:px-7 sm:py-10">
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
				href={expenseDraftPath(draft.id)}
			>
				← Volver al borrador
			</Link>
			<header className="mt-6 mb-8">
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
					{draft.visibility === "household" ? "Borrador compartido" : "Borrador privado"}
				</p>
				<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.03em]">
					Editar borrador
				</h1>
				<p className="text-ink-muted mt-3">
					Guarda aunque falten datos. Antes de publicarlo podrás revisar cómo queda dividido.
				</p>
			</header>
			<section className="border-line bg-paper shadow-card min-w-0 rounded-[1.75rem] border p-5 sm:p-8">
				<DraftEditor
					draft={draft}
					expenseKinds={expenseKinds.val}
					participants={participants.val}
				/>
			</section>
		</main>
	);
}
