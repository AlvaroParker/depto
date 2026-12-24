import type { ReactNode } from "react";
import type { AccountTransfer } from "@/lib/types/departure";
import { cn } from "@/lib/util/cn";
import { formatMoney as money } from "@/lib/util/format";

/** How much of an older payment was rebuilt, kept short: the full story is on the transfer. */
export function reconstructionNote({
	amountMinor,
	evidence,
	originalAmountMinor,
}: Pick<AccountTransfer, "amountMinor" | "evidence" | "originalAmountMinor">) {
	if (evidence !== "reconstructed" && evidence !== "reconstructed_unverified") return null;
	const rebuilt = "Reconstruida de pagos anteriores";
	if (evidence === "reconstructed" || originalAmountMinor === undefined) return `${rebuilt}.`;
	if (originalAmountMinor === null) return `${rebuilt}. No se conoce el monto original.`;
	return originalAmountMinor === amountMinor
		? `${rebuilt}.`
		: `${rebuilt}. Solo hay registro de ${money(amountMinor)}.`;
}

export const heading = "font-display text-2xl font-semibold leading-tight";
export const panel = "border-line bg-paper rounded-2xl border px-4 sm:px-6";
export const disclosure =
	"text-accent-strong cursor-pointer py-3 font-semibold hover:underline focus-visible:outline-accent";
export const linkStyle =
	"text-accent-strong font-semibold underline decoration-line-strong underline-offset-4 hover:decoration-accent focus-visible:outline-accent";

export function ErrorMessage({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<p
			className={cn(
				"border-danger/20 bg-danger/8 text-danger-strong rounded-xl border px-4 py-3",
				className,
			)}
			role="alert"
		>
			{children}
		</p>
	);
}

export interface Names {
	/** The person whose accounts these are. */
	subjectId: string;
	people: { id: string; name: string }[];
	viewerId: string;
}

export function nameOf({ people, viewerId }: Names, id: string): string {
	if (id === viewerId) return "Tú";
	return people.find((person) => person.id === id)?.name ?? "Alguien de la casa";
}

/** "A Ana", or "A ti" for whoever is reading. */
export function toName(names: Names, id: string): string {
	return id === names.viewerId ? "A ti" : `A ${nameOf(names, id)}`;
}

const owes = {
	agreed: { mine: "Quedaste debiéndole", others: "quedó debiéndole", toMe: "quedó debiéndote" },
	closed: { mine: "Le habrías debido", others: "le habría debido", toMe: "te habría debido" },
	proposed: { mine: "Le deberás", others: "le deberá", toMe: "te deberá" },
};

/** Who owes whom: "Ana le deberá a Beto $5.000", told from the reader's side. */
export function debtSentence(
	names: Names,
	{ creditorId, debtorId }: { creditorId: string; debtorId: string },
	amount: string,
	moment: keyof typeof owes,
): string {
	const { mine, others, toMe } = owes[moment];
	if (creditorId === names.viewerId) return `${nameOf(names, debtorId)} ${toMe} ${amount}`;
	const creditor = nameOf(names, creditorId);
	return debtorId === names.viewerId
		? `${mine} a ${creditor} ${amount}`
		: `${nameOf(names, debtorId)} ${others} a ${creditor} ${amount}`;
}
