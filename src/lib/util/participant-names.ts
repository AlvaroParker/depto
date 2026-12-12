import type { Participant } from "@/lib/types/participant";

/** Ignore case and accents, because "José" and "jose" do not tell two people apart. */
export function comparableName(name: string): string {
	return name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

/** Number namesakes in household order, counting each person once across draft revisions. */
export function participantNames(
	people: readonly (Participant & { active?: boolean })[],
): Map<string, string> {
	const unique = new Map(people.map((person) => [person.id, person]));
	const ordered = [...unique.values()].sort((a, b) => a.sortOrder - b.sortOrder);
	const groups = new Map<string, string[]>();
	for (const { id, name } of ordered) {
		const key = comparableName(name);
		const matches = groups.get(key);
		if (matches) matches.push(id);
		else groups.set(key, [id]);
	}
	return new Map(
		ordered.map(({ id, name, active }) => {
			const matches = groups.get(comparableName(name))!;
			const label = matches.length > 1 ? `${name} (${matches.indexOf(id) + 1})` : name;
			// Annotate former participants only after resolving who shares their name.
			return [id, active === false ? `${label} (ya no está en la casa)` : label];
		}),
	);
}
