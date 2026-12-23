export const SETTLEMENT_LINKED_MESSAGE =
	"Este gasto tiene un acuerdo vigente. Antes de continuar, revisa cómo deshacerlo en Simplificar deudas.";

export function isSettlementLinked(cause: unknown) {
	return String(cause).includes("settlement_linked");
}
