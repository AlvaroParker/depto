import { z } from "zod";
import { ExpenseDateSchema } from "@/lib/types/expense";
import type { ReimbursementEvidence } from "@/lib/types/reimbursement";
import { RecordTransferSchema, type TransferPreview } from "@/lib/types/transfer";
import { billPeriodProblem } from "@/lib/util/departure";
import type { MonthlyStatement } from "@/lib/util/monthly-statement";

const RequestKeySchema = z.string().trim().min(1).max(128);
const ParticipantIdSchema = z.string().trim().min(1);
const AmountSchema = z
	.number()
	.int("Ingresa un monto en pesos, sin decimales.")
	.positive("Ingresa un monto mayor que cero.")
	.max(Number.MAX_SAFE_INTEGER);
const LabelSchema = z
	.string()
	.trim()
	.min(1, "Escribe de qué se trata.")
	.max(120, "El nombre no puede superar los 120 caracteres.");

/** The last day someone lived in the household. `version` is null when there is none yet. */
export const DepartureInputSchema = z.object({
	departureId: z.string().min(1).optional(),
	departureOn: ExpenseDateSchema,
	participantId: ParticipantIdSchema,
	version: z.number().int().positive().nullable(),
});

export const DepartureDateSchema = DepartureInputSchema.omit({ participantId: true });
export type DepartureDateInput = z.infer<typeof DepartureDateSchema>;

export const DepartureCancelSchema = z.object({ version: z.number().int().positive() });

/** What the person saw before confirming. The server computes the parts again and compares. */
const ReviewedPartsSchema = z
	.array(
		z.object({
			amountMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
			participantId: ParticipantIdSchema,
		}),
	)
	.min(2)
	.max(100);

const chargeFields = {
	label: LabelSchema,
	/** The proposal this one corrects. It stops counting, and everyone has to agree again. */
	replacesId: z.string().min(1).optional(),
	requestKey: RequestKeySchema,
};

const billFields = {
	...chargeFields,
	periodEnd: ExpenseDateSchema,
	periodStart: ExpenseDateSchema,
};

const ExpectedBillSchema = z.object({
	...billFields,
	creditorId: ParticipantIdSchema.optional(),
	kind: z.literal("expected"),
});

const BillSchema = z.object({
	...billFields,
	creditorId: ParticipantIdSchema,
	/** The day of the expense that the agreement creates. */
	expenseOn: ExpenseDateSchema,
	kind: z.literal("bill"),
	/** Omit it to use the household's category for other expenses. */
	kindId: z.string().min(1).optional(),
	/** Who else used the service. The person who leaves is always included. */
	othersIds: z
		.array(ParticipantIdSchema)
		.min(1, "Elige al menos a una persona más.")
		.max(50)
		.refine((ids) => new Set(ids).size === ids.length, "No repitas personas."),
	parts: ReviewedPartsSchema,
	totalMinor: AmountSchema,
});

const AdjustmentSchema = z.object({
	...chargeFields,
	amountMinor: AmountSchema,
	creditorId: ParticipantIdSchema,
	debtorId: ParticipantIdSchema,
	kind: z.literal("adjustment"),
});

export const ChargeInputSchema = z
	.discriminatedUnion("kind", [ExpectedBillSchema, BillSchema, AdjustmentSchema])
	.superRefine((input, context) => {
		if (input.kind === "adjustment") {
			if (input.creditorId === input.debtorId)
				context.addIssue({
					code: "custom",
					message: "Elige a dos personas distintas.",
					path: ["debtorId"],
				});
			return;
		}
		const message = billPeriodProblem(input.periodStart, input.periodEnd);
		if (message) context.addIssue({ code: "custom", message, path: ["periodEnd"] });
	});
export type ChargeInput = z.infer<typeof ChargeInputSchema>;

export const ChargeAnswerSchema = z.object({ answer: z.enum(["agree", "decline"]) });
export type ChargeAnswer = z.infer<typeof ChargeAnswerSchema>["answer"];

export const StatementIssueSchema = z.object({ reviewToken: z.string().min(1).max(128) });

/** After departure the payer reviews only their oldest outstanding debts to this person. */
export const FormerTransferSchema = RecordTransferSchema.omit({ expenseIds: true });
export const FormerTransferPreviewSchema = FormerTransferSchema.pick({
	amountMinor: true,
	paidOn: true,
	paidToParticipantId: true,
});
export interface FormerTransferReview extends TransferPreview {
	similarCount: number;
	unappliedMinor: number;
}
export const TransferConfirmationSchema = z.object({
	confirmationToken: z.string().min(1).max(128),
});

export interface Departure {
	/** When access to the household ended. Null while it has not, or when nobody recorded it. */
	accessEndedAt: string | null;
	cancelledAt: string | null;
	/** The last day in the household, as someone stated it. */
	departureOn: string;
	id: string;
	participantId: string;
	/** The person joined again after this departure. */
	returned: boolean;
	version: number;
}

export interface DepartureEvent {
	action: "opened" | "date_changed" | "cancelled";
	actorId: string;
	afterOn: string | null;
	at: string;
	beforeOn: string | null;
	id: number;
}

export interface AccountPerson {
	/** Can open Depto and agree to something. Account-less and disabled people cannot. */
	canAgree: boolean;
	id: string;
	name: string;
}

/** One amount between the person and someone else, in one direction. */
export interface AccountLine {
	chargeId: string | null;
	creditorId: string;
	/** Anything but CLP is an old expense that cannot be added to the rest nor paid here. */
	currency: string;
	debtorId: string;
	expenseDate: string;
	expenseId: string;
	expenseVersion: number;
	name: string;
	/** What transfers between these two people paid. */
	paidMinor: number;
	remainingMinor: number;
	/** What agreements between several people took off. Never a payment between these two. */
	settledMinor: number;
	shareId: string;
	shareMinor: number;
	totalMinor: number;
}

export interface AccountTransferUse {
	allocationId: number;
	amountMinor: number;
	expenseId: string;
	expenseName: string;
	/** The expense was deleted. Its money stays reserved in case someone restores it. */
	held: boolean;
	reimbursedMinor: number;
	remainingMinor: number;
	shareId: string;
}

export interface AccountTransfer {
	amountMinor: number;
	canVoid: boolean;
	evidence: ReimbursementEvidence;
	originalAmountMinor?: number | null;
	creditMinor: number;
	retiredMinor: number;
	creditorId: string;
	/** Anything but CLP comes from an old expense it paid. */
	currency: string;
	debtorId: string;
	heldMinor: number;
	id: string;
	paidOn: string | null;
	proofIds: number[];
	recordedAt: string;
	/** The part that pays an agreement in force. It cannot be used or voided until it is undone. */
	settledMinor: number;
	/** The last agreement it paid, in force or not. */
	settlementId: string | null;
	unappliedMinor: number;
	uses: AccountTransferUse[];
	voidedAt: string | null;
}

export interface AgreementPerson extends AccountPerson {
	agreedAt: string | null;
}

/** What an agreement takes from one debt of the person. */
export interface AgreementLine {
	amountMinor: number;
	creditorId: string;
	debtorId: string;
	expenseDate: string;
	expenseName: string;
	shareId: string;
}

/**
 * An agreement between several people that the person is part of. It shows their own debts, and who
 * they agreed with, because undoing it needs those same people.
 */
export interface AccountAgreement {
	appliedAt: string | null;
	/** Everyone in it can still sign in and nobody has asked to undo it. */
	canUndo: boolean;
	/** Anything but CLP comes from an old expense, and then it cannot be undone after leaving. */
	currency: string;
	id: string;
	lines: AgreementLine[];
	/** How many debts between other people it also lowers. */
	otherDebts: number;
	/** Only for whoever sends or receives it. Null also when no money moves. */
	payment: {
		amountMinor: number;
		paidOn: string | null;
		payerId: string;
		recipientId: string;
	} | null;
	people: AgreementPerson[];
	proposedAt: string;
	reversedAt: string | null;
	/** `cancelled` only when everyone had agreed to a payment that could no longer apply. */
	status:
		"applied" | "awaiting_agreement" | "awaiting_payment" | "cancelled" | "reversed" | "stale";
	/** The open request to undo it. */
	undo: {
		agreed: { agreedAt: string | null; id: string }[];
		id: string;
		proposedBy: string;
		stale: boolean;
	} | null;
}

export type ChargeState =
	/** A bill that has not arrived. It has no amount to agree on. */
	| "expected"
	/** Waiting for everyone with a part. */
	| "proposed"
	/** The day of departure or the departure itself changed, so it has to be proposed again. */
	| "outdated"
	/** Everyone agreed, and it became an expense. */
	| "applied"
	| "declined"
	| "withdrawn"
	| "replaced";

export interface ChargePart {
	agreedAt: string | null;
	amountMinor: number;
	participantId: string;
}

export interface DepartureCharge {
	/** A direct party needed for this decision only. Does not expand the former member's contacts. */
	counterparty?: { id: string; name: string };
	creditorId: string | null;
	daysPresent: number | null;
	daysTotal: number | null;
	/** The person whose departure it belongs to. */
	departingId: string;
	departureId: string;
	departureOn: string | null;
	expenseId: string | null;
	expenseOn: string | null;
	id: string;
	kind: "bill" | "adjustment";
	label: string;
	/** Parts of people this viewer should not identify, only counted. */
	otherParts: { amountMinor: number; count: number; pending: number };
	parts: ChargePart[];
	peopleCount: number | null;
	periodEnd: string | null;
	periodStart: string | null;
	proposedAt: string;
	proposedBy: string | null;
	state: ChargeState;
	totalMinor: number | null;
}

/** Everything still open between one person and the rest, from the live ledger. */
export interface DepartureAccounts {
	agreements: AccountAgreement[];
	charges: DepartureCharge[];
	lines: AccountLine[];
	/** Only people the person has something in common with. */
	people: AccountPerson[];
	participantId: string;
	transfers: AccountTransfer[];
}

/** An agreement as a final statement keeps it: without tokens, nor who can act on it now. */
export type StatementAgreement = Omit<AccountAgreement, "canUndo" | "people" | "undo"> & {
	people: Omit<AgreementPerson, "canAgree">[];
	undoRequested: boolean;
};

/**
 * What an issued final statement says. It never changes, so new fields need a new `format`. Every
 * amount in it is in CLP.
 */
export interface FinalStatementSnapshot {
	agreements: StatementAgreement[];
	charges: DepartureCharge[];
	departureOn: string;
	/** What others owed the person. Never subtracted from what the person owed. */
	dueMinor: number;
	format: 1;
	lines: AccountLine[];
	/** The month of departure, as the monthly statement showed it. */
	month: { due: MonthlyStatement["due"]; month: string; owed: MonthlyStatement["owed"] };
	owedMinor: number;
	participantId: string;
	people: { id: string; name: string }[];
	transfers: Omit<AccountTransfer, "proofIds" | "canVoid">[];
}

export interface FinalStatement {
	departureId: string;
	id: string;
	issuedAt: string;
	issuedByName: string;
	number: number;
	/** The review it keeps. A current review with the same token has nothing new to keep. */
	reviewToken: string;
	snapshot: FinalStatementSnapshot;
}

export type StatementReview =
	| { kind: "review"; reviewToken: string; snapshot: FinalStatementSnapshot }
	/** An old expense in another currency would have to be added up with the rest. */
	| { kind: "unsupported_currency" };

/** A household the account left, named only so the person can tell them apart. */
export interface FormerHousehold {
	accessEndedAt: string | null;
	householdName: string;
	participantId: string;
	/** Agreements waiting for this person. */
	waitingCount: number;
}
