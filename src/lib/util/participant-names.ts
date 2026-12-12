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
	const groups = new Map<string, string[]>();
	const group = (name: string, active?: boolean) =>
		`${active === false ? "former" : "current"}:${comparableName(name)}`;
	for (const { id, name, active } of ordered) {
		const key = group(name, active);
		const matches = groups.get(key);
		if (matches) matches.push(id);
		else groups.set(key, [id]);
	}
	return new Map(
		ordered.map(({ id, name, active }) => {
			const matches = groups.get(group(name, active))!;
			const label = matches.length > 1 ? `${name} (${matches.indexOf(id) + 1})` : name;
			return [id, active === false ? label + departureNote : label];
		}),
	);
}
