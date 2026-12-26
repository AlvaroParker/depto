import { z } from "zod";
import type { SplitPresetInput } from "@/lib/split-presets";
import { ChargeInputSchema, type ChargeState } from "./departure";
import { ExpenseDateSchema, type ExpenseShareAllocation } from "./expense";
import type { ExpenseDraftVisibility } from "./expense-draft";
import type { ReceiptMetadata } from "./receipt";

export const BillMonth = z
	.string()
	.regex(/^[1-9]\d{3}-(0[1-9]|1[012])$/, "Usa el formato YYYY-MM.");
const id = z.string().trim().min(1).max(150);
const amount = z.number().int().nonnegative();

export const ExpectationInput = z.object({
	id: id
		.max(100)
		.describe("Identificador estable de la regla. Reutilízalo para reemplazar su configuración."),
	label: id.max(120),
	startMonth: BillMonth,
	endMonth: BillMonth.optional(),
	intervalMonths: z.number().int().min(1).max(60).default(1),
	dueDay: z.number().int().min(1).max(31).optional(),
	expectedAmountMinor: amount
		.optional()
		.describe("Importe de referencia. Las facturas pueden variar de un mes a otro."),
	kindId: id.optional(),
	merchantName: id.optional(),
	expenseName: id.optional(),
	paidByParticipantId: id.optional(),
	enabled: z.boolean().default(true),
});

export const BillRuleInput = ExpectationInput.extend({
	updatedAt: z.string().nullable(),
	providerId: id.optional(),
	responsibleId: id.optional(),
	participantIds: z
		.array(id)
		.min(1)
		.refine((ids) => new Set(ids).size === ids.length),
})
	.refine(
		(r) => !r.endMonth || r.startMonth <= r.endMonth,
		"El término debe ser igual o posterior al inicio.",
	)
	.refine(
		(r) => r.kindId || r.merchantName || r.expenseName,
		"Indica una categoría, un comercio o el nombre del gasto.",
	);

export type BillRule = z.infer<typeof BillRuleInput>;
export function santiagoDate(now = new Date()) {
	return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(now);
}

export const BillKey = z.object({ month: BillMonth, ruleId: id.max(100) });
export const BillTarget = BillKey.extend({ revision: id });
export const BillChange = z.discriminatedUnion("action", [
	BillTarget.extend({
		action: z.literal("invoice"),
		actualAmountMinor: amount,
		dueDate: ExpenseDateSchema.nullable(),
	}),
	BillTarget.extend({
		action: z.literal("payment"),
		paidOn: ExpenseDateSchema.nullable().refine(
			(d) => !d || d <= santiagoDate(),
			"El pago no puede ser futuro.",
		),
	}),
	BillTarget.extend({
		action: z.literal("link"),
		expenseId: id,
		version: z.number().int().positive(),
	}),
	BillTarget.extend({ action: z.literal("unlink") }),
]);
export type BillChange = z.infer<typeof BillChange>;
export type BillTarget = z.infer<typeof BillTarget>;

export interface BillSnapshot {
	label: string;
	providerId?: string;
	providerName?: string;
	paymentUrl?: string;
	customerReference?: string;
	responsibleId?: string;
	/** The people of the rule, in equal parts. `division` takes precedence when there is one. */
	allocation: { splitMode: "equal"; participantIds: string[] };
	/** A legacy rule can suggest the entire roster without anyone having agreed to that split. */
	hasExplicitAllocation?: boolean;
	/** A copy of the saved division that was the rule's default. Later changes to it stay out. */
	division?: {
		presetId: string;
		version: number;
		name: string;
		method: SplitPresetInput["method"];
		/** In the household order of that moment, which decides who takes the pesos left over. */
		members: SplitPresetInput["members"];
	};
	expectedAmountMinor: number | null;
	criteria: Pick<BillRule, "kindId" | "merchantName" | "expenseName" | "paidByParticipantId">;
}

export interface BillExpense {
	id: string;
	name: string;
	expenseDate: string;
	amountMinor: number;
	/** Anything but CLP is an old expense that cannot be compared with a bill nor linked to it. */
	currency: string;
	payer: string;
	payerId: string;
	version: number;
}

/** How the bill would be divided. It never moves balances: only an expense does. */
export interface BillProposal {
	/** Which amount was divided. An `expected` one is only an estimate. */
	basis: "actual" | "expected" | null;
	amountMinor: number | null;
	participantIds: string[];
	/** Exact pesos per person. Empty without an amount, or when `problem` asks for a manual split. */
	shares: ExpenseShareAllocation[];
	problem: { kind: "departure" | "members" | "amount"; message: string } | null;
}

/** An unpublished draft started from the bill. Drafts are private, so it carries no amounts. */
export interface BillDraft {
	id: string;
	createdBy: { id: string; name: string };
	visibility: ExpenseDraftVisibility;
}

/** The proposal, still without effect, in which people agree on a bill that spans a departure. */
export interface BillCharge {
	id: string;
	departureId: string;
	departingId: string;
	state: Extract<ChargeState, "expected" | "outdated" | "proposed">;
	totalMinor: number | null;
	/** How many people still have to accept. */
	pendingCount: number;
}

export interface BillDeparture {
	id: string;
	participantId: string;
	departureOn: string;
}

export interface MonthlyBill extends BillTarget, BillSnapshot {
	dueDate: string | null;
	actualAmountMinor: number | null;
	invoice: Omit<ReceiptMetadata, "objectKey"> | null;
	paidOn: string | null;
	proposal: BillProposal;
	/** People whose last day falls in the months this bill can cover. */
	departures: BillDeparture[];
	/** At most one of `draft`, `charge` and `expense` is set. */
	draft: BillDraft | null;
	charge: BillCharge | null;
	expense:
		| (BillExpense & {
				/** Someone corrected the expense since it was linked. Payments do not count. */
				changed: boolean;
				/** What transfers paid, plus `settledMinor`. */
				reimbursedMinor: number;
				/** What agreements between several people took off. Nobody paid it. */
				settledMinor: number;
				remainingMinor: number;
		  })
		| null;
	deletedExpenseId: string | null;
}

export interface BillInbox {
	month: string;
	bills: MonthlyBill[];
	rules: BillRule[];
	/** The saved division that each rule uses by default, by rule id. */
	divisions: Record<string, string>;
	participants: { id: string; name: string; active: boolean }[];
}

export const BillChargeRequest = BillTarget.extend({
	departureId: id,
	charge: ChargeInputSchema,
});
export type BillChargeRequest = z.infer<typeof BillChargeRequest>;

/** A bill that someone brought to a departure. The boleta decides the total of the proposal. */
export interface DepartureBill {
	/** Null while the boleta has not arrived. */
	actualAmountMinor: number | null;
	/** The proposal the bill is waiting for, which a new one replaces. */
	chargeId: string | null;
	creditorId: string;
	/** The saved division that does not apply there, because the rest is split equally. */
	divisionName: string | null;
	expenseOn: string;
	kindId: string;
	label: string;
	others: { id: string; name: string }[];
	periodEnd: string;
	periodStart: string;
	target: BillTarget;
}

export const HouseholdBillQuery = z.strictObject({
	month: BillMonth.optional().describe(
		"Mes de facturación YYYY-MM. Si lo omites se usa el mes actual en Chile.",
	),
	page: z.number().int().min(1).max(100000).default(1),
	pageSize: z.number().int().min(1).max(100).default(25),
});
export type HouseholdBillQuery = z.infer<typeof HouseholdBillQuery>;

/** What a connected application may see of a bill: enough to recognize it and spot a new invoice. */
export const HouseholdBillReference = z.object({
	ruleId: z.string(),
	label: z.string(),
	providerName: z.string().nullable(),
	dueDate: z.string().nullable(),
	expectedAmountMinor: amount.nullable(),
	actualAmountMinor: amount.nullable(),
	status: z.enum(["expected", "received"]),
});
export type HouseholdBillReference = z.infer<typeof HouseholdBillReference>;

export interface BillCandidates {
	expenses: (BillExpense & { suggested: boolean; linked: boolean })[];
	more: boolean;
}
