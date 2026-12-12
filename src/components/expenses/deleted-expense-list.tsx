import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { ExpenseKindIcon } from "@/components/expenses/expense-kind-icon";
import type { ExpenseSummary } from "@/lib/types/expense";
import { formatDateTime, formatExpenseDate, formatMoney } from "@/lib/util/format";

export function DeletedExpenseList({
	deletedBy,
	expenses,
}: {
	deletedBy: ReadonlyMap<string, string>;
	expenses: ExpenseSummary[];
}) {
	return (
		<ul className="grid gap-3">
			{expenses.map((expense) => {
				const actor = deletedBy.get(expense.id);
				return (
					<li className="min-w-0" key={expense.id}>
						<Link
							className="group border-line bg-paper hover:border-line-strong hover:shadow-card focus-visible:outline-accent grid min-w-0 gap-3 rounded-2xl border p-4 transition focus-visible:outline-2 focus-visible:outline-offset-2 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center sm:gap-4 sm:px-5"
							href={`/expenses/${expense.id}/history`}
						>
							<div className="grid min-w-0 grid-cols-[2.75rem_minmax(0,1fr)] items-start gap-3">
								<span className="bg-ink/6 text-ink-muted grid size-11 place-items-center rounded-xl">
									<ExpenseKindIcon aria-hidden iconKey={expense.kind.iconKey} size={19} />
								</span>
								<div className="min-w-0">
									<h2 className="line-clamp-2 font-semibold [overflow-wrap:anywhere]">
										{expense.name}
									</h2>
									<p className="text-ink-muted mt-1 text-sm [overflow-wrap:anywhere]">
										{formatExpenseDate(expense.expenseDate)} · Pagó {expense.payer.name}
									</p>
									{expense.deletedAt ? (
										<p className="text-ink-muted mt-0.5 text-sm [overflow-wrap:anywhere]">
											{actor ? `${actor} lo eliminó` : "Se eliminó"} el{" "}
											<time className="whitespace-nowrap" dateTime={expense.deletedAt}>
												{formatDateTime(expense.deletedAt)}
											</time>
										</p>
									) : null}
								</div>
							</div>
							<strong className="font-display pl-14 text-xl [overflow-wrap:anywhere] sm:pl-0">
								{formatMoney(expense.amountMinor, expense.currency)}
							</strong>
							<ArrowRight
								aria-hidden
								className="text-ink-faint group-hover:text-accent-strong hidden transition sm:block"
								size={19}
							/>
						</Link>
					</li>
				);
			})}
		</ul>
	);
}
