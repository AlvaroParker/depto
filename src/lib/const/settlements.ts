export const SETTLEMENT_LINKED_MESSAGE =
	"Este gasto tiene una compensación vigente. Antes de continuar, revisa cómo revertirla en Simplificar deudas.";

export function isSettlementLinked(cause: unknown) {
	return String(cause).includes("settlement_linked");
}
