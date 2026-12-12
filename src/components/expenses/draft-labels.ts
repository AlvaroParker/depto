import type { ExpenseDraftSummary } from "@/lib/types/expense-draft";

export const UNNAMED_DRAFT = "Gasto sin nombre";

const editedAt = new Intl.DateTimeFormat("es-CL", {
	day: "numeric",
	hour: "2-digit",
	hour12: false,
	minute: "2-digit",
	month: "short",
	timeZone: "America/Santiago",
});

export function draftEditedLabel({
	updatedAt,
	updatedByName,
}: Pick<ExpenseDraftSummary, "updatedAt" | "updatedByName">): string {
	return `Editado por ${updatedByName} el ${editedAt.format(new Date(updatedAt))}`;
}
