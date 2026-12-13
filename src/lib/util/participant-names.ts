import type { Participant } from "@/lib/types/participant";

/** Ignore case and accents, because "José" and "jose" do not tell two people apart. */
export function comparableName(name: string): string {
	return name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

const departureNote = " (ya no está en la casa)";

/** Use when a badge or sentence already explains the person's departure. */
export function withoutDepartureNote(label: string): string {
	return label.endsWith(departureNote) ? label.slice(0, -departureNote.length) : label;
}

/** Keep current namesakes' numbers stable when a draft stops referencing a former member.
 * Former members have their own suffix and use household order within that group. */
export function participantNames(
	people: readonly (Participant & { active?: boolean })[],
): Map<string, string> {
	const unique = new Map(people.map((person) => [person.id, person]));
	const ordered = [...unique.values()].sort((a, b) => a.sortOrder - b.sortOrder);
	const counts = new Map<string, number>();
	const reserved = new Set(ordered.map(({ name }) => comparableName(name)));
	const lastNumber = new Map<string, number>();
	const group = (name: string, active?: boolean) =>
		`${active === false ? "former" : "current"}:${comparableName(name)}`;
	for (const { name, active } of ordered) {
		const key = group(name, active);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return new Map(
		ordered.map(({ id, name, active }) => {
			const key = group(name, active);
			const suffix = active === false ? departureNote : "";
			const label = name + suffix;
			if (counts.get(key) === 1 && (!suffix || !reserved.has(comparableName(label))))
				return [id, label];
			// A member can actually be called "Camila (1)". Don't assign that label to someone else.
			let number = lastNumber.get(key) ?? 0;
			let numbered: string;
			do {
				numbered = `${name} (${++number})${suffix}`;
			} while (reserved.has(comparableName(numbered)));
			lastNumber.set(key, number);
			return [id, numbered];
		}),
	);
}

export function participantLabels(people: readonly (Participant & { active: boolean })[]) {
	return {
		participants: participantNames(people),
		inactiveIds: new Set(people.filter(({ active }) => !active).map(({ id }) => id)),
	};
}
