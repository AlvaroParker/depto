/** Hourly, so a chosen Santiago hour holds through daylight saving changes. Keep in wrangler.jsonc. */
export const NOTIFICATION_CRON = "2 * * * *";

export const NOTIFICATION_KINDS = [
	{
		description: "Cuentas sin pagar que vencen en los próximos días.",
		key: "bill_due",
		label: "Vencimientos próximos",
	},
	{
		description: "Avisos de boletas que enviaron las aplicaciones conectadas.",
		key: "bill_observed",
		label: "Boletas por revisar",
	},
	{
		description: "Montos al menos 25 % y $3.000 sobre lo habitual.",
		key: "bill_increase",
		label: "Alzas inusuales",
	},
	{
		description: "Cuentas sin un gasto asociado 3 días después de vencer.",
		key: "expense_missing",
		label: "Gastos recurrentes sin registrar",
	},
	{
		description: "Cada lunes, lo que debes y lo que te deben.",
		key: "reimbursement",
		label: "Reembolsos pendientes",
	},
	{
		description: "Cambios de otra persona en tu parte, en quién pagó o gastos eliminados.",
		key: "expense_corrected",
		label: "Correcciones de gastos",
	},
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]["key"];

export const NOTIFICATION_KIND_KEYS = NOTIFICATION_KINDS.map(({ key }) => key) as [
	NotificationKind,
	...NotificationKind[],
];

/** Nothing leaves outside these Santiago hours, not even a retry. */
export const FIRST_NOTIFICATION_HOUR = 7;
export const LAST_NOTIFICATION_HOUR = 21;

export const NOTIFICATION_LEAD_DAYS = [1, 2, 3, 5, 7, 14] as const;

export const DEFAULT_NOTIFICATION_HOUR = 9;
export const DEFAULT_NOTIFICATION_LEAD_DAYS = 3;
