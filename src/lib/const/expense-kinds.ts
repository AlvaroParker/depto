export const DEFAULT_EXPENSE_KIND_ID = "kind-other";

export const EXPENSE_KIND_ICON_KEYS = [
	"house",
	"building",
	"water",
	"electricity",
	"gas",
	"internet",
	"groceries",
	"food",
	"cleaning",
	"appliances",
	"furniture",
	"repairs",
	"transport",
	"health",
	"pets",
	"education",
	"other",
	"children",
	"car",
	"gift",
	"travel",
	"clothing",
	"fitness",
	"entertainment",
] as const;

export type ExpenseKindIconKey = (typeof EXPENSE_KIND_ICON_KEYS)[number];

export function isExpenseKindIconKey(value: string): value is ExpenseKindIconKey {
	return EXPENSE_KIND_ICON_KEYS.some((iconKey) => iconKey === value);
}

/**
 * Categories every new household starts with. The installation that existed before households keeps
 * the same rows under their original `kind-<key>` IDs.
 */
export const DEFAULT_EXPENSE_KINDS: readonly {
	iconKey: ExpenseKindIconKey;
	key: string;
	name: string;
}[] = [
	{ iconKey: "house", key: "rent", name: "Arriendo" },
	{ iconKey: "building", key: "common-expenses", name: "Gastos comunes" },
	{ iconKey: "water", key: "water", name: "Agua" },
	{ iconKey: "electricity", key: "electricity", name: "Luz" },
	{ iconKey: "gas", key: "gas", name: "Gas" },
	{ iconKey: "internet", key: "internet", name: "Internet" },
	{ iconKey: "groceries", key: "groceries", name: "Supermercado" },
	{ iconKey: "food", key: "food", name: "Comida" },
	{ iconKey: "cleaning", key: "cleaning", name: "Limpieza" },
	{ iconKey: "appliances", key: "appliances", name: "Electrodomésticos" },
	{ iconKey: "furniture", key: "furniture", name: "Muebles" },
	{ iconKey: "repairs", key: "repairs", name: "Reparaciones" },
	{ iconKey: "transport", key: "transport", name: "Transporte" },
	{ iconKey: "health", key: "health", name: "Salud" },
	{ iconKey: "pets", key: "pets", name: "Mascotas" },
	{ iconKey: "education", key: "education", name: "Educación" },
	{ iconKey: "other", key: "other", name: "Otros" },
];
