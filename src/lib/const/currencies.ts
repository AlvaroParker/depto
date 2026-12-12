export const DEFAULT_CURRENCY = "CLP";

export const UNSUPPORTED_RESTORATION_CURRENCY = {
	code: "UNSUPPORTED_CURRENCY",
	message:
		"Solo puedes restaurar gastos en pesos chilenos (CLP). Para revisar esta moneda, pide ayuda a quien administra la instalación.",
} as const;

export const UNSUPPORTED_PAYMENT_CURRENCY = {
	code: "UNSUPPORTED_CURRENCY",
	message:
		"Hay gastos en otra moneda. Solo puedes editar gastos y registrar pagos en pesos chilenos (CLP). Pide ayuda a quien administra la instalación.",
} as const;

export const SUPPORTED_CURRENCIES = [DEFAULT_CURRENCY] as const;

export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];
