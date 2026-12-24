import { z } from "zod";
import { ReimbursementEvidenceSchema, ReimbursementSourceSchema } from "@/lib/types/reimbursement";
import { TransferPreviewInputSchema } from "@/lib/types/transfer";
import {
	type MonthlyStatement,
	StatementMonth,
	type StatementPayment,
} from "@/lib/util/monthly-statement";

/**
 * What connected applications may read about payments, agreements and statements. Every result goes
 * through these schemas, which drop any field they do not name. Confirmation and agreement tokens,
 * files and other people's transfers must never be added here.
 */

const money = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const day = z.string().describe("YYYY-MM-DD.");
const PersonSchema = z.object({ id: z.string(), name: z.string() });

export const ReimbursementPreviewInputSchema = z.strictObject({
	...TransferPreviewInputSchema.shape,
	paidOn: TransferPreviewInputSchema.shape.paidOn.optional(),
	paidToParticipantId: TransferPreviewInputSchema.shape.paidToParticipantId.describe(
		"ID de quien recibió o recibirá el dinero.",
	),
	amountMinor: TransferPreviewInputSchema.shape.amountMinor.describe(
		"Monto en pesos CLP enteros, sin decimales; 1000 representa $1.000.",
	),
});

export const ReimbursementPreviewSchema = z.object({
	paidToParticipant: PersonSchema,
	hasPendingAgreementPayment: z
		.boolean()
		.optional()
		.describe(
			"El usuario debe revisar un pago acordado antes de hacer o registrar otra transferencia.",
		),
	amountMinor: money,
	allocations: z
		.array(
			z.object({
				expenseId: z.string(),
				name: z.string(),
				expenseDate: day,
				purchaseNumber: z.number().int().positive().optional(),
				owedMinor: money.describe("Lo que debe hoy en ese gasto."),
				amountMinor: money.describe("Lo que cubriría este pago."),
				remainingMinor: money.describe("Lo que seguiría debiendo en ese gasto."),
			}),
		)
		.describe("En el orden en que se aplicaría el pago."),
	remainingDebtMinor: money.describe("Todo lo que seguiría debiendo a esa persona."),
	amountDueToMeMinor: money.describe("Lo que esa persona le debe al usuario. No se descuenta."),
	unappliedMinor: money.describe(
		"Dinero que el usuario ya transfirió a esa persona y que no cubre ningún gasto. No se descuenta. Conviene aplicarlo en Depto antes de registrar otro pago.",
	),
	similarTransfers: z
		.array(z.object({ id: z.string(), paidOn: day.nullable(), recordedAt: z.string() }))
		.describe(
			"Pagos ya registrados a esa persona por el mismo monto en fechas cercanas. Pregunta si es el mismo antes de registrar otro.",
		),
});

const DebtSchema = z.object({
	debtorId: z.string(),
	creditorId: z.string(),
	amountMinor: money,
});

const SettlementRouteSchema = z.object({
	amountMinor: money.describe("Monto que se descontaría de cada deuda de la ruta."),
	people: z
		.array(z.string())
		.describe(
			"IDs en orden: cada persona le debe a la siguiente. En un círculo se repite la primera.",
		),
	explanation: z
		.string()
		.describe("Las deudas originales de la ruta, dichas al usuario conectado."),
	requiresAgreementFrom: z
		.array(z.string())
		.describe("Todas estas personas tienen que aceptar en Depto. Sin eso nada cambia."),
	agreementStatus: z
		.enum(["awaiting_agreement", "awaiting_payment"])
		.nullable()
		.describe(
			"Solo los participantes de esta ruta ven el estado del acuerdo vigente. awaiting_agreement indica que faltan respuestas. awaiting_payment indica que quien paga aún debe confirmar una transferencia que quizás ya hizo. Sin acuerdo visible, devuelve null.",
		),
	overlapsOpenAgreement: z
		.boolean()
		.describe("Avisa a quien puede proponer la ruta si otro acuerdo en curso usa estos gastos."),
	obligations: z
		.array(
			DebtSchema.extend({
				expenseId: z.string(),
				expenseName: z.string(),
				expenseDate: day,
				owedMinor: money.describe("Lo que se debe hoy en ese gasto."),
				amountMinor: money.describe("Lo que se descontaría de esa deuda en esta ruta."),
			}),
		)
		.describe("Cada gasto original, con quién debe y a quién."),
});

export const SettlementPlanSchema = z.object({
	callerParticipantId: z.string(),
	people: z.array(PersonSchema),
	obligations: z
		.array(DebtSchema)
		.describe("Lo que cada persona debe hoy a otra, sin compensar. Estas son las deudas vigentes."),
	suggestions: z
		.array(
			z.object({
				kind: z
					.enum(["offset", "payment"])
					.describe(
						"offset descuenta deudas cruzadas sin mover dinero; payment supone una transferencia.",
					),
				payerId: z.string().nullable(),
				recipientId: z.string().nullable(),
				paymentMinor: money.nullable().describe("null si no se mueve dinero."),
				involvesCaller: z
					.boolean()
					.describe(
						"Indica si la ruta requiere tu consentimiento. Solo quien paga puede proponer y confirmar un pago redirigido.",
					),
				unusedTransferNotice: z
					.string()
					.nullable()
					.describe("Aviso si el usuario ya envió o recibió dinero que serviría para este pago."),
				routes: z.array(SettlementRouteSchema),
			}),
		)
		.describe("Sugerencias opcionales. Ninguna está aplicada ni cambia obligations."),
	directAfterSuggestions: z
		.array(DebtSchema)
		.describe(
			"Lo que quedaría por pagar directamente si se aplicaran todas las sugerencias. No necesita acuerdo.",
		),
	excluded: z
		.array(DebtSchema)
		.describe(
			"Deudas con alguien que ya no participa. Si hay alguna, se suspenden todas las sugerencias.",
		),
	callerUnapplied: z
		.array(DebtSchema)
		.describe(
			"Transferencias del usuario, enviadas (es debtorId) o recibidas (es creditorId), que no cubren ningún gasto. No están descontadas de obligations.",
		),
});

export const MonthlyStatementInputSchema = z.strictObject({
	month: StatementMonth.optional().describe(
		"Mes YYYY-MM. Si lo omites se usa el mes actual en Chile.",
	),
});

const purchaseNumber = z
	.number()
	.int()
	.positive()
	.optional()
	.describe("Distingue compras de la casa con el mismo nombre y fecha.");

const StatementBalanceSchema = z.strictObject({
	amountMinor: money
		.nullable()
		.describe("null si faltan fechas de pago: el saldo está entre minimumMinor y maximumMinor."),
	minimumMinor: money.describe("El saldo si todo lo pagado sin fecha se pagó antes de ese día."),
	maximumMinor: money.describe("El saldo si nada de lo pagado sin fecha se pagó antes de ese día."),
});

const directionFields = {
	opening: StatementBalanceSchema,
	incurredMinor: money.describe("Partes de gastos del mes."),
	appliedMinor: money.describe("Pagos que rebajaron la deuda este mes, aunque se pagaran en otro."),
	offsetMinor: money.describe(
		"Compensado por acuerdos sin transferir dinero. No es dinero pagado.",
	),
	redirectedMinor: money.describe(
		"Rebajado por acuerdos de pago directo. El dinero, si lo hubo, se cuenta una vez en transfers.",
	),
	closing: StatementBalanceSchema.describe(
		"maximumMinor = opening.maximumMinor + incurredMinor - appliedMinor - offsetMinor - redirectedMinor.",
	),
};

const StatementDirectionSchema = z.strictObject(directionFields);

const counted = z
	.enum(["before_month", "in_month", "undated", "after_close"])
	.describe(
		"before_month ya está en opening; in_month está en appliedMinor, offsetMinor o redirectedMinor; undated no tiene fecha conocida y es la diferencia entre minimumMinor y maximumMinor del cierre; after_close rebajó la deuda después del cierre y explica remainingMinor.",
	);

const StatementLineSchema = z.strictObject({
	expenseId: z.string(),
	name: z.string(),
	expenseDate: day,
	purchaseNumber,
	direction: z.enum(["owed_by_caller", "due_to_caller"]),
	shareMinor: money.describe("La parte de quien debe en ese gasto."),
	remainingMinor: money.describe("Lo pendiente hoy, no al cierre del mes."),
	...directionFields,
	uncoveredMinor: money.describe(
		"Parte que figura pagada sin una transferencia que la respalde. Vuelve incierto el saldo.",
	),
	payments: z
		.array(
			z.strictObject({
				transferId: z
					.string()
					.describe(
						"Una transferencia del usuario. Está en transfers solo si se pagó, registró sin fecha o cambió este mes, o si hoy retiene o tiene dinero disponible.",
					),
				amountMinor: money,
				paidOn: day.nullable().describe("Fecha de pago informada. null si nadie la indicó."),
				effectiveOn: day.nullable().describe("Día exacto desde el que baja la deuda, si se sabe."),
				knownBy: day.describe(
					"La deuda ya había bajado a más tardar este día. No es la fecha de pago.",
				),
				counted,
			}),
		)
		.describe("Pagos vigentes aplicados a este gasto, de cualquier mes."),
	agreements: z
		.array(
			z.strictObject({
				settlementId: z.string(),
				redirectRole: z.enum(["payer", "recipient", "intermediary"]).nullable(),
				amountMinor: money,
				effectiveOn: day,
				counted: counted.exclude(["undated"]),
			}),
		)
		.describe(
			"Acuerdos vigentes que rebajan este gasto. Con redirectRole null suman a offsetMinor; si no, a redirectedMinor.",
		),
});

const StatementCashSchema = z.strictObject({
	datedMinor: money.describe("Dinero transferido en el mes, según la fecha de pago informada."),
	datedAmountIncomplete: z
		.boolean()
		.describe("true si datedMinor es solo el mínimo documentado de pagos antiguos."),
	undatedMinor: money.describe(
		"Pagos sin fecha conocida registrados este mes en Chile. No suman a datedMinor.",
	),
	undatedAmountIncomplete: z.boolean(),
	heldMinor: money.describe("Dinero retenido hoy por gastos eliminados, de cualquier mes."),
	unappliedMinor: money.describe("Dinero que hoy no cubre ningún gasto, de cualquier mes."),
});

const StatementExplanationSchema = z
	.strictObject({
		paid: z
			.strictObject({
				thisMonthMinor: money,
				earlierMinor: money,
				laterMinor: money,
				undatedMinor: money,
			})
			.describe("appliedMinor según cuándo se movió el dinero. Suma appliedMinor."),
		redirectCashMinor: money.describe("Dinero de pagos directos del mes, que no paga gastos."),
		cashElsewhere: z
			.strictObject({
				otherMonthsMinor: money.describe("Rebajó deudas de otros meses."),
				retiredMinor: money.describe("Se anuló o archivó y ya no cuenta como pago."),
				heldMinor: money,
				unappliedMinor: money,
			})
			.describe(
				"Dinero con fecha de pago del mes que no rebajó deuda este mes. Con paid.thisMonthMinor y redirectCashMinor suma sent.datedMinor en owed y received.datedMinor en due.",
			),
	})
	.describe("Solo explica la dirección: nunca se compensa con la otra.");

const TransferSchema = z.strictObject({
	id: z.string(),
	shownBecause: z
		.array(z.enum(["paid_in_month", "changed_in_month", "undated", "held_or_unapplied"]))
		.describe(
			"paid_in_month se pagó en el mes. changed_in_month se aplicó, liberó o anuló este mes. undated se registró este mes sin fecha de pago. held_or_unapplied es dinero retenido o disponible hoy, de cualquier mes.",
		),
	debtorId: z.string().describe("Quien envió el dinero."),
	creditorId: z.string().describe("Quien lo recibió."),
	amountMinor: money.describe("Monto documentado, incluida cualquier parte anulada o archivada."),
	originalAmountMinor: money
		.nullable()
		.optional()
		.describe(
			"Solo en pagos antiguos que pudieron cubrir más: lo confirmado, o null si no se sabe en pesos.",
		),
	paidOn: day.nullable().describe("Fecha de pago informada. null si nadie la indicó."),
	recordedAt: z.string().describe("Cuándo se registró en Depto. No es la fecha de pago."),
	source: ReimbursementSourceSchema,
	evidence: ReimbursementEvidenceSchema.describe(
		"recorded se registró al pagar; reconstructed se reconstruyó de datos antiguos; reconstructed_unverified pudo ser por un monto mayor.",
	),
	voidedAt: z.string().nullable().describe("Si se anuló, no cuenta en ningún total."),
	appliedMinor: money.describe("Lo que rebaja deudas hoy, incluido redirectedMinor."),
	redirectedMinor: money.describe("La parte que paga un acuerdo de pago directo vigente."),
	heldMinor: money.describe("Retenido por gastos eliminados."),
	unappliedMinor: money.describe("No cubre ningún gasto."),
	creditMinor: money.describe(
		"La parte de unappliedMinor que se puede usar como saldo a favor en otro gasto.",
	),
	retiredMinor: money.describe("Anulado o archivado. Ya no es un pago."),
	settlementId: z.string().nullable().describe("El acuerdo de pago directo vigente que paga."),
	allocations: z
		.array(
			z.strictObject({
				expenseId: z.string(),
				expenseName: z.string(),
				expenseDate: day,
				purchaseNumber,
				amountMinor: money,
				appliedAt: z.string().nullable().describe("null si se aplicó al registrar el pago."),
				releasedAt: z.string().nullable().describe("Desde entonces no cubre este gasto."),
				releaseReason: z.enum(["reopened", "released", "expense_edited", "voided"]).nullable(),
				decision: z
					.enum(["credit", "cancel", "archive"])
					.nullable()
					.describe(
						"Al liberar: credit dejó saldo a favor, cancel anuló el monto y archive lo archivó.",
					),
				deletedAt: z
					.string()
					.nullable()
					.describe("Si el gasto se eliminó, retiene el dinero mientras no se libere."),
			}),
		)
		.describe("Todo lo que el pago cubrió alguna vez."),
});

const StatementDebtSchema = z.strictObject({
	debtorId: z.string(),
	creditorId: z.string(),
	amountMinor: money,
});

export const MonthlyStatementSchema = z.strictObject({
	month: z.string(),
	currency: z.literal("CLP"),
	basis: z
		.literal("current_restated")
		.describe("Recalculado con los datos de hoy. No es una foto de lo que se sabía ese mes."),
	participantId: z.string().describe("Siempre el usuario conectado."),
	people: z.array(z.strictObject({ id: z.string(), name: z.string(), active: z.boolean() })),
	consumptionMinor: money.describe("Suma de las partes del usuario en gastos del mes."),
	paidUpfrontMinor: money.describe("Total de las compras del mes que pagó el usuario."),
	purchases: z.array(
		z.strictObject({
			expenseId: z.string(),
			expenseDate: day,
			name: z.string(),
			purchaseNumber,
			payerId: z.string(),
			totalMinor: money,
			consumptionMinor: money.describe("La parte del usuario."),
		}),
	),
	owed: StatementDirectionSchema.describe("Lo que debe el usuario."),
	due: StatementDirectionSchema.describe("Lo que le deben al usuario. No se compensa con owed."),
	explanation: z.strictObject({
		owed: StatementExplanationSchema,
		due: StatementExplanationSchema,
	}),
	counterparties: z.array(
		z.strictObject({
			participantId: z.string(),
			owed: StatementDirectionSchema,
			due: StatementDirectionSchema,
			lines: z.array(StatementLineSchema),
		}),
	),
	sent: StatementCashSchema,
	received: StatementCashSchema,
	transfers: z.array(TransferSchema).describe("Transferencias del usuario, una sola vez cada una."),
	agreements: z
		.array(
			z.strictObject({
				settlementId: z.string(),
				redirectRole: z
					.enum(["payer", "recipient", "intermediary"])
					.nullable()
					.describe(
						"null compensa sin mover dinero. payer o recipient: el usuario envió o recibió el pago directo, que está en transfers. intermediary: el dinero se movió entre otras personas.",
					),
				appliedAt: z.string(),
				effectiveOn: day.describe("Día desde el que rebaja las deudas."),
				reversedAt: z
					.string()
					.nullable()
					.describe("Si se deshizo, ya no rebaja ninguna deuda. null si sigue vigente."),
				lines: z.array(
					StatementDebtSchema.extend({
						expenseId: z.string(),
						expenseName: z.string().describe("Como se llamaba el gasto al acordarlo."),
						purchaseNumber,
					}),
				),
			}),
		)
		.describe(
			"Acuerdos aplicados o deshechos en el mes, solo con las deudas del usuario. No son pagos: si hubo una transferencia, está en transfers.",
		),
	changes: z
		.array(
			z.strictObject({
				expenseId: z.string(),
				name: z.string(),
				action: z.enum([
					"expense_updated",
					"deleted",
					"restored",
					"participant_added",
					"participant_removed",
					"share_updated",
				]),
				at: z.string(),
				participantId: z.string().nullable(),
				beforeMinor: money.nullable(),
				afterMinor: money.nullable(),
				revertedMinor: money.describe(
					"Abono retirado que no corresponde a una liberación de dinero documentada. No indica que se haya devuelto dinero.",
				),
				beforeDate: day.nullable(),
				afterDate: day.nullable(),
				oldPayer: z.string().nullable(),
				newPayer: z.string().nullable(),
			}),
		)
		.describe("Correcciones hechas en el mes. Ya están en los saldos: no las sumes."),
});

type Output<S extends z.ZodType> = z.input<S>;
type Statement = Output<typeof MonthlyStatementSchema>;
type Direction = MonthlyStatement["owed"];
type Line = MonthlyStatement["counterparties"][number]["lines"][number];

function balance({ amountMinor, beforeUndatedMinor, minimumMinor }: Direction["opening"]) {
	return { amountMinor, minimumMinor, maximumMinor: beforeUndatedMinor };
}

function direction(side: Direction) {
	const { appliedMinor, closing, incurredMinor, offsetMinor, opening, redirectedMinor } = side;
	return {
		opening: balance(opening),
		incurredMinor,
		appliedMinor,
		offsetMinor,
		redirectedMinor,
		closing: balance(closing),
	};
}

/** The calculation's own split: what the month's closing includes and what came after it. */
function line(
	{ applications, later, laterOffsets, offsets, share, uncertain, ...figures }: Line,
	month: string,
	caller: string,
	numbered: (expenseId: string) => { purchaseNumber?: number },
): Output<typeof StatementLineSchema> {
	const when = (on: string): "before_month" | "in_month" =>
		on.slice(0, 7) < month ? "before_month" : "in_month";
	return {
		expenseId: share.expenseId,
		name: share.name,
		expenseDate: share.expenseDate,
		...numbered(share.expenseId),
		direction: share.payerId === caller ? "due_to_caller" : "owed_by_caller",
		shareMinor: share.shareMinor,
		remainingMinor: share.remainingMinor,
		...direction(figures),
		uncoveredMinor: figures.uncoveredMinor,
		payments: applications.map((a) => ({
			transferId: a.transferId,
			amountMinor: a.amountMinor,
			paidOn: a.paidOn,
			effectiveOn: a.effectiveOn,
			knownBy: a.knownBy,
			counted: uncertain.includes(a)
				? "undated"
				: later.includes(a)
					? "after_close"
					: when(a.knownBy),
		})),
		agreements: [...offsets, ...laterOffsets].map((o) => ({
			settlementId: o.settlementId,
			redirectRole: o.redirectRole,
			amountMinor: o.amountMinor,
			effectiveOn: o.effectiveOn,
			counted: laterOffsets.includes(o) ? "after_close" : when(o.effectiveOn),
		})),
	};
}

function explanation({
	cashElsewhere,
	paid,
	redirectCashMinor,
}: MonthlyStatement["explanation"]["owed"]) {
	return {
		paid: { ...paid },
		redirectCashMinor,
		cashElsewhere: { ...cashElsewhere },
	};
}

/** The statement lists a transfer once per reason. Joins them so nobody adds it twice. */
function transfers(
	{ adjustments, cash, reserved, undated }: MonthlyStatement,
	numbered: (expenseId: string) => { purchaseNumber?: number },
) {
	const listed = new Map<string, Statement["transfers"][number]>();
	for (const [reason, payments] of [
		["paid_in_month", cash],
		["changed_in_month", adjustments],
		["undated", undated],
		["held_or_unapplied", reserved],
	] as const)
		for (const payment of payments) {
			const known = listed.get(payment.id);
			if (known) known.shownBecause.push(reason);
			else listed.set(payment.id, transfer(payment, reason, numbered));
		}
	return [...listed.values()];
}

/** Only the caller's own transfers reach here. Proofs and who recorded them never do. */
function transfer(
	payment: StatementPayment,
	reason: Statement["transfers"][number]["shownBecause"][number],
	numbered: (expenseId: string) => { purchaseNumber?: number },
): Statement["transfers"][number] {
	const { amountMinor, appliedMinor, heldMinor, unappliedMinor } = payment;
	return {
		id: payment.id,
		shownBecause: [reason],
		debtorId: payment.debtorId,
		creditorId: payment.creditorId,
		amountMinor,
		...(payment.originalAmountMinor !== undefined && {
			originalAmountMinor: payment.originalAmountMinor,
		}),
		paidOn: payment.paidOn,
		recordedAt: payment.recordedAt,
		source: payment.source,
		evidence: payment.evidence,
		voidedAt: payment.voidedAt,
		appliedMinor,
		redirectedMinor: payment.redirectedMinor ?? 0,
		heldMinor,
		unappliedMinor,
		creditMinor: payment.creditMinor ?? 0,
		retiredMinor: amountMinor - appliedMinor - unappliedMinor - heldMinor,
		settlementId: payment.redirectId ?? null,
		allocations: payment.allocations.map((a) => ({
			expenseId: a.expenseId,
			expenseName: a.expenseName,
			expenseDate: a.expenseDate,
			...numbered(a.expenseId),
			amountMinor: a.amountMinor,
			appliedAt: a.appliedAt,
			releasedAt: a.releasedAt,
			releaseReason: a.releaseReason,
			decision: a.decision ?? null,
			deletedAt: a.deletedAt,
		})),
	};
}

/** One entry per agreement. The calculation repeats its date and role on every line. */
function agreements(
	{ offsetChanges }: MonthlyStatement,
	numbered: (expenseId: string) => { purchaseNumber?: number },
): Statement["agreements"] {
	return [...Map.groupBy(offsetChanges, (o) => o.settlementId).values()].map(
		([first, ...rest]) => ({
			settlementId: first.settlementId,
			redirectRole: first.redirectRole,
			appliedAt: first.appliedAt,
			effectiveOn: first.effectiveOn,
			reversedAt: first.reversedAt,
			lines: [first, ...rest].map((o) => ({
				debtorId: o.debtorId,
				creditorId: o.creditorId,
				amountMinor: o.amountMinor,
				expenseId: o.expenseId,
				expenseName: o.expenseName,
				...numbered(o.expenseId),
			})),
		}),
	);
}

/**
 * The connected person's statement as the web shows it. `purchaseNumbers`, by expense ID, only
 * distinguishes household purchases with the same name and date.
 */
export function toMonthlyStatementDto(
	statement: MonthlyStatement,
	purchaseNumbers?: ReadonlyMap<string, number>,
) {
	const { month, participantId } = statement;
	const numbered = (expenseId: string) => {
		const number = purchaseNumbers?.get(expenseId);
		return number === undefined ? {} : { purchaseNumber: number };
	};
	const dto: Statement = {
		month,
		currency: statement.currency,
		basis: statement.basis,
		participantId,
		people: statement.people.map(({ active, id, name }) => ({ id, name, active })),
		consumptionMinor: statement.consumptionMinor,
		paidUpfrontMinor: statement.paidUpfrontMinor,
		purchases: statement.purchases.map((p) => ({
			expenseId: p.expenseId,
			expenseDate: p.expenseDate,
			name: p.name,
			...numbered(p.expenseId),
			payerId: p.payerId,
			totalMinor: p.totalMinor,
			consumptionMinor: p.consumptionMinor,
		})),
		owed: direction(statement.owed),
		due: direction(statement.due),
		explanation: {
			owed: explanation(statement.explanation.owed),
			due: explanation(statement.explanation.due),
		},
		counterparties: statement.counterparties.map((other) => ({
			participantId: other.participantId,
			owed: direction(other.owed),
			due: direction(other.due),
			lines: other.lines.map((entry) => line(entry, month, participantId, numbered)),
		})),
		sent: { ...statement.sent },
		received: { ...statement.received },
		transfers: transfers(statement, numbered),
		agreements: agreements(statement, numbered),
		changes: statement.changes.map((c) => ({
			expenseId: c.expenseId,
			name: c.name,
			action: c.action,
			at: c.at,
			participantId: c.participantId,
			beforeMinor: c.beforeMinor,
			afterMinor: c.afterMinor,
			revertedMinor: c.revertedMinor,
			beforeDate: c.beforeDate,
			afterDate: c.afterDate,
			oldPayer: c.oldPayer,
			newPayer: c.newPayer,
		})),
	};
	const involved = new Set([
		participantId,
		...dto.purchases.map(({ payerId }) => payerId),
		...dto.counterparties.map((other) => other.participantId),
		...[...dto.transfers, ...dto.agreements.flatMap(({ lines }) => lines)].flatMap(
			({ creditorId, debtorId }) => [creditorId, debtorId],
		),
		...dto.changes.flatMap((change) => [change.participantId, change.oldPayer, change.newPayer]),
	]);
	return MonthlyStatementSchema.parse({
		...dto,
		people: dto.people.filter(({ id }) => involved.has(id)),
	});
}
