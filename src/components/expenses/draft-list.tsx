import { ArrowRight, FilePenLine, LockKeyhole, Paperclip, UsersRound } from "lucide-react";
import Link from "next/link";
import { draftEditedLabel, UNNAMED_DRAFT } from "@/components/expenses/draft-labels";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { type ExpenseDraftSummary, expenseDraftPath } from "@/lib/types/expense-draft";
import { formatMoney } from "@/lib/util/format";

export function DraftVisibilityBadge({
	creatorName,
	isCreator,
	visibility,
}: Pick<ExpenseDraftSummary, "creatorName" | "isCreator" | "visibility">) {
	if (visibility === "private")
		return (
			<Badge className="gap-1.5">
				<LockKeyhole aria-hidden size={13} /> Solo tú lo ves
			</Badge>
		);
	return (
		<Badge className="gap-1.5" tone="paid">
			<UsersRound aria-hidden size={13} />{" "}
			{isCreator ? "Compartido con la casa" : `Compartido por ${creatorName}`}
		</Badge>
	);
}

export function DraftList({ drafts }: { drafts: ExpenseDraftSummary[] }) {
	if (drafts.length === 0)
		return (
			<EmptyState
				action={
					<Link
						className="bg-accent text-accent-foreground inline-flex min-h-11 items-center rounded-full px-5 text-sm font-semibold"
						href="/expenses/new"
					>
						Agregar gasto
					</Link>
				}
				description="Si te falta un dato al agregar un gasto, elige «Guardar borrador» y termínalo después."
				icon={FilePenLine}
				title="No tienes borradores"
			/>
		);
	return (
		<ul className="grid gap-3">
			{drafts.map((draft) => (
				<li className="min-w-0" key={draft.id}>
					<Link
						className="group border-line bg-paper hover:border-line-strong hover:shadow-card grid max-w-full min-w-0 gap-x-4 gap-y-3 rounded-2xl border p-4 transition sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center sm:px-5"
						href={expenseDraftPath(draft.id)}
					>
						<div className="min-w-0">
							<div className="flex min-w-0 items-start gap-2">
								<h2
									className={`line-clamp-2 [overflow-wrap:anywhere] sm:line-clamp-1 ${draft.name ? "font-semibold" : "text-ink-muted font-medium italic"}`}
								>
									{draft.name ?? UNNAMED_DRAFT}
								</h2>
								{draft.hasReceipt ? (
									<Paperclip
										aria-label="Con comprobante"
										className="text-accent-strong mt-1 shrink-0"
										size={15}
									/>
								) : null}
							</div>
							<p className="text-ink-muted mt-1 text-sm">{draftEditedLabel(draft)}</p>
						</div>
						<div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 sm:flex-col sm:items-end sm:justify-center">
							{draft.amountMinor ? (
								<strong className="font-display text-xl">{formatMoney(draft.amountMinor)}</strong>
							) : (
								<span className="text-ink-muted text-sm">Sin monto</span>
							)}
							<DraftVisibilityBadge {...draft} />
						</div>
						<ArrowRight
							aria-hidden
							className="text-ink-faint group-hover:text-accent-strong hidden transition sm:block"
							size={19}
						/>
					</Link>
				</li>
			))}
		</ul>
	);
}
