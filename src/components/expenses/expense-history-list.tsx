import {
	ArrowRight,
	ChevronDown,
	History,
	type LucideIcon,
	Paperclip,
	Pencil,
	Plus,
	RotateCcw,
	Scale,
	Trash2,
	Undo2,
	WalletCards,
} from "lucide-react";
import type { HistoryChange, HistoryEntry, HistoryEntryKind } from "@/lib/types/expense-history";
import { formatDateTime } from "@/lib/util/format";

const KIND_ICONS: Record<HistoryEntryKind, LucideIcon> = {
	corrected: Pencil,
	deleted: Trash2,
	other: History,
	payment: WalletCards,
	proof: Paperclip,
	registered: Plus,
	restored: RotateCcw,
	reversal: Undo2,
	settlement: Scale,
	share: Pencil,
};

/** A receipt can have hundreds of lines, so longer edits start collapsed. */
const MAX_OPEN_ITEMS = 5;

function Changes({ changes }: { changes: HistoryChange[] }) {
	return (
		<dl className="grid min-w-0 gap-3">
			{changes.map(({ after, before, label, note }, index) => (
				<div
					className="relative grid min-w-0 gap-x-4 gap-y-0.5 text-sm leading-5 tabular-nums md:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]"
					key={`${label}-${index}`}
				>
					<dt className="text-ink-muted [overflow-wrap:anywhere]">{label}</dt>
					<dd className="min-w-0 [overflow-wrap:anywhere] whitespace-pre-line">
						{before === null ? null : (
							<>
								<span className="sr-only">Antes: </span>
								<span className="text-ink-muted mr-1.5 inline-block max-w-full align-top">
									{before}
								</span>
							</>
						)}
						{/* The arrow travels with the new value, so a narrow line breaks between both. */}
						<span className="inline-block max-w-full align-top font-semibold">
							{before === null ? null : (
								<>
									<ArrowRight
										aria-hidden
										className="text-ink-faint mr-1.5 inline-block align-[-0.125em]"
										size={14}
									/>
									<span className="sr-only">Después: </span>
								</>
							)}
							{after}
						</span>
						{note ? (
							<span className="text-pending-strong mt-1 block font-medium">{note}</span>
						) : null}
					</dd>
				</div>
			))}
		</dl>
	);
}

function ItemChanges({ items }: { items: HistoryChange[] }) {
	const heading = `Líneas del recibo: ${items.length} ${items.length === 1 ? "cambio" : "cambios"}`;
	if (items.length <= MAX_OPEN_ITEMS) {
		return (
			<div className="grid gap-3">
				<h4 className="text-sm font-semibold">{heading}</h4>
				<Changes changes={items} />
			</div>
		);
	}
	return (
		<details className="group min-w-0">
			<summary className="focus-visible:outline-accent flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 [&::-webkit-details-marker]:hidden">
				<ChevronDown
					aria-hidden
					className="text-ink-faint transition group-open:rotate-180"
					size={16}
				/>
				{heading}
			</summary>
			<div className="pt-2">
				<Changes changes={items} />
			</div>
		</details>
	);
}

export function ExpenseHistoryList({ entries }: { entries: HistoryEntry[] }) {
	return (
		<ol className="border-line bg-paper divide-line divide-y rounded-2xl border px-5 sm:px-6">
			{entries.map((entry) => {
				const Icon = KIND_ICONS[entry.kind];
				return (
					<li
						className="grid min-w-0 gap-4 py-5 sm:py-6 xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)] xl:gap-8"
						key={entry.id}
					>
						<div className="grid min-w-0 grid-cols-[1.25rem_minmax(0,1fr)] gap-3">
							<Icon aria-hidden className="text-accent-strong mt-0.5" size={18} />
							<div className="min-w-0">
								<h3 className="leading-6 font-semibold">{entry.title}</h3>
								<p className="text-ink-muted mt-0.5 text-sm leading-5 [overflow-wrap:anywhere]">
									{entry.actorName ? `Por ${entry.actorName}` : "Sin autor registrado"}
								</p>
								<time className="text-ink-muted block text-sm leading-5" dateTime={entry.at}>
									{formatDateTime(entry.at, "medium")}
								</time>
							</div>
						</div>
						{entry.changes.length || entry.items.length || entry.note ? (
							<div className="grid min-w-0 gap-4 pl-8 xl:pl-0">
								{entry.note ? (
									<p className="text-ink-muted max-w-prose text-sm leading-6">{entry.note}</p>
								) : null}
								{entry.changes.length ? <Changes changes={entry.changes} /> : null}
								{entry.items.length ? <ItemChanges items={entry.items} /> : null}
							</div>
						) : null}
					</li>
				);
			})}
		</ol>
	);
}
