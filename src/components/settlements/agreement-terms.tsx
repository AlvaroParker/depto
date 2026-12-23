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

/** In a closed cycle every person stops owing and being owed the same amount. */
export function keepsBalances(lines: { debtorId: string; creditorId: string }[]) {
	const net = new Map<string, number>();
	for (const { debtorId, creditorId } of lines) {
		net.set(debtorId, (net.get(debtorId) ?? 0) + 1);
		net.set(creditorId, (net.get(creditorId) ?? 0) - 1);
	}
	return [...net.values()].every((n) => n === 0);
}

export function AgreementTerms({ label, terms }: { label: string; terms: Term[] }) {
	return (
		<ul
			aria-label={label}
			className="border-line divide-line divide-y rounded-2xl border text-sm leading-5"
		>
			{terms.map((term) => (
				<li
					className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2.5"
					key={term.shareId}
				>
					<div className="min-w-0 flex-[1_1_10rem]">
						<p className="font-semibold">{term.relation}</p>
						<p className="text-ink-muted">
							{term.expense} · {term.date}
						</p>
					</div>
					<p className="ml-auto text-right font-semibold tabular-nums">{term.change}</p>
				</li>
			))}
		</ul>
	);
}
