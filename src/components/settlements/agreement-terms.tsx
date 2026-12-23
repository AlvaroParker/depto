/** One debt as it reads in a consent review, already conjugated for the reader. */
export interface Term {
	shareId: string;
	relation: string;
	expense: string;
	date: string;
	/** What happens to this debt if everyone accepts. */
	change: string;
}

const list = new Intl.ListFormat("es", { type: "conjunction" });

export function listNames(names: string[]) {
	return list.format(names);
}

export function relationText(
	debtorId: string,
	creditorId: string,
	viewerId: string,
	name: (id: string) => string,
) {
	if (debtorId === viewerId) return `Le debes a ${name(creditorId)}`;
	if (creditorId === viewerId) return `${name(debtorId)} te debe`;
	return `${name(debtorId)} le debe a ${name(creditorId)}`;
}

/** The reader first, as "tú", then everyone else in the order given. */
export function participantNames(ids: string[], viewerId: string, name: (id: string) => string) {
	return [...ids]
		.sort((a, b) => Number(b === viewerId) - Number(a === viewerId))
		.map((id) => (id === viewerId ? "tú" : name(id)));
}

export function AgreementTerms({ label, terms }: { label: string; terms: Term[] }) {
	return (
		<ul
			aria-label={label}
			className="border-line divide-line divide-y rounded-2xl border text-sm leading-5"
		>
			{terms.map((term) => (
				<li
					className="grid items-baseline gap-x-4 gap-y-1 px-4 py-2.5 [overflow-wrap:anywhere] sm:grid-cols-[minmax(0,1fr)_auto]"
					key={term.shareId}
				>
					<div className="min-w-0">
						<p className="font-semibold">{term.relation}</p>
						<p className="text-ink-muted">
							{term.expense} · {term.date}
						</p>
					</div>
					<p className="font-semibold tabular-nums">{term.change}</p>
				</li>
			))}
		</ul>
	);
}
