import { SparseExpensePatchSchema, ExpenseUpdatePreviewSchema } from "@/lib/types/expense-update";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	ListToolsRequestSchema,
	type CallToolResult,
	type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { HOUSEHOLD_ROLES } from "@/lib/const/roles";
import type { OAuthActor } from "@/lib/types/actor";
import { BillObservationInput } from "@/lib/types/bill-observations";
import { HouseholdBillQuery, HouseholdBillReference } from "@/lib/types/household-bills";
import { BudgetQuery, BudgetReadReport } from "@/lib/types/monthly-budgets";
import type { OAuthScope } from "@/lib/types/oauth";
import { AllocatedReceiptSchema, ItemizationInputSchema } from "@/lib/types/itemization";
import {
	ExpectedRemainingSchema,
	ExpenseShareAllocationSchema,
	ExpenseDateSchema,
} from "@/lib/types/expense";
import {
	ExpenseComparisonInputSchema,
	ExpenseComparisonSchema,
	ExpenseTrendsInputSchema,
	ExpenseTrendsSchema,
	MySpendingInputSchema,
	MySpendingSchema,
} from "@/lib/types/spending-insights";
import { DuplicateExpenseQuery, DuplicateExpenseMatch } from "@/lib/db/duplicate-expenses";
import { ExpenseItemHit, ExpenseItemQuery } from "@/lib/db/expense-item-search";
import { ProductHistory, ProductHistoryQuery } from "@/lib/types/product-history";
import { RecordReimbursementSchema, ReimbursementResultSchema } from "@/lib/types/reimbursement";
import { ExpenseHistoryEvent, ExpenseHistoryQuery } from "@/lib/db/expense-history";
import { RestoreImpactSchema } from "@/lib/db/restore-expense";
import {
	ExpectationInput,
	ExpectedExpenseQuery,
	ExpectedExpenseSchema,
} from "@/lib/db/expected-expenses";
import { DRAFT_PUBLISH_SCOPES, DRAFT_READ_SCOPES, DRAFT_WRITE_SCOPES } from "@/lib/oauth/constants";
import { DraftVersionSchema, ExpenseDraftVisibilitySchema } from "@/lib/types/expense-draft";
import { AcknowledgedDuplicatesSchema } from "@/lib/types/expense-review";
import {
	DraftContentInputSchema,
	DraftDuplicateSchema,
	DraftReviewSchema,
	DraftSchema,
	DraftSummarySchema,
	PresetQuerySchema,
	PresetSchema,
} from "./draft-schemas";
import * as drafts from "./draft-tools";
import * as handlers from "./tools";
import { McpInlineFileSchema, McpRemoteFileSchema } from "./files";
import {
	MonthlyStatementInputSchema,
	MonthlyStatementSchema,
	ReimbursementPreviewInputSchema,
	ReimbursementPreviewSchema,
	SettlementPlanSchema,
} from "./report-schemas";
import * as reports from "./report-tools";
import { mcpBusinessError } from "./results";
import {
	BalanceSchema,
	BulkPaymentPreviewSchema,
	DebtInputSchema,
	DebtSchema,
	ExpenseSchema,
	FileMetadataSchema,
	KindSchema,
	PageSchema,
	ParticipantSchema,
	PaymentSchema,
	ReportInputSchema,
	ReportSchema,
	ShareSchema,
	expenseInputShape,
} from "./schemas";

// A client that ran tools/list on this version can receive a committed reply from the
// previous Worker during rollback. Only the ledger additions can be absent on the wire.
// Continue to require them when validating this Worker's own responses.
const ledgerFields = new Map<z.core.$ZodType, string[]>([
	[ExpenseSchema, ["previousPaymentProofs"]],
	[
		ExpenseUpdatePreviewSchema.shape.changes.element,
		["remainingBeforeMinor", "remainingAfterMinor", "releasedMinor"],
	],
	[
		ExpenseSchema.shape.reimbursements.element,
		["evidence", "paidOn", "releaseReason", "source", "voidedAt"],
	],
	[DebtSchema, ["unappliedMinor"]],
	[MySpendingSchema, ["offsetToPayAmountMinor", "offsetToReceiveAmountMinor"]],
	[
		MySpendingSchema.shape.categories.element,
		["offsetToPayAmountMinor", "offsetToReceiveAmountMinor"],
	],
	[DebtSchema.shape.expenses.element, ["shareId"]],
	[BulkPaymentPreviewSchema, ["unapplied"]],
	[
		PaymentSchema,
		["appliedMinor", "evidence", "heldMinor", "recordedMinor", "unappliedMinor", "voidedAt"],
	],
	[
		ReimbursementResultSchema,
		["appliedMinor", "heldMinor", "paidOn", "unappliedMinor", "voidedAt"],
	],
	[ReimbursementResultSchema.shape.allocations.element, ["releasedAt"]],
]);

export function createExpenseMcpServer(actor: OAuthActor): McpServer {
	const server = new McpServer({ name: "gastos-compartidos", version: "2.8.0" });
	type PublishedTool = Tool & { securitySchemes: { type: string; scopes: OAuthScope[] }[] };
	const definitions: (() => PublishedTool)[] = [];
	function register<S extends z.ZodRawShape>(
		name: string,
		/** One scope, or a list when the tool requires all of them. */
		scope: OAuthScope | readonly OAuthScope[],
		description: string,
		input: S,
		output: z.ZodRawShape,
		handler: (input: z.output<z.ZodObject<S>>) => Promise<CallToolResult>,
		options: {
			mutation?: boolean;
			destructive?: boolean;
			idempotent?: boolean;
			fileParams?: string[];
			/** Extra fields a business error may carry beyond code, message, and issues. */
			errorDetails?: z.ZodRawShape;
			strict?: boolean;
		} = {},
	) {
		const securitySchemes = [
			{ type: "oauth2", scopes: typeof scope === "string" ? [scope] : [...scope] },
		];
		const annotations = {
			readOnlyHint: !options.mutation,
			destructiveHint: options.destructive ?? false,
			idempotentHint: options.idempotent ?? true,
			openWorldHint: false,
		};
		const _meta = {
			securitySchemes,
			...(options.fileParams ? { "openai/fileParams": options.fileParams } : {}),
		};
		const inputSchema = options.strict ? z.strictObject(input) : z.object(input);
		const outputSchema = z.object(output);
		server.registerTool<typeof outputSchema, typeof inputSchema>(
			name,
			{ description, inputSchema, outputSchema, annotations, _meta },
			async (args) => {
				const fields = args as Record<string, unknown>;
				for (const field of options.fileParams ?? []) {
					if (fields[field] !== undefined && fields[`${field}Inline`] !== undefined)
						return mcpBusinessError(`Envía solo ${field} o ${field}Inline.`, "VALIDATION_ERROR");
				}
				try {
					return await handler(args as z.output<z.ZodObject<S>>);
				} catch {
					return mcpBusinessError(
						"La operación no está disponible. Consulta su estado antes de reintentar.",
						"TEMPORARILY_UNAVAILABLE",
					);
				}
			},
		);
		// SDK 1.x omits nonstandard top-level fields from tools/list. Publish the same
		// schemas and policy here so ChatGPT sees securitySchemes as well as its _meta mirror.
		// Each request gets its own server. Only tools/list needs the JSON schemas.
		definitions.push(() => {
			const wireOutputSchema = z.union([
				outputSchema,
				z.object({
					code: z.string(),
					message: z.string(),
					issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
					...options.errorDetails,
				}),
			]);
			return {
				name,
				description,
				annotations,
				_meta,
				securitySchemes,
				inputSchema: z.toJSONSchema(inputSchema, { io: "input" }) as Tool["inputSchema"],
				outputSchema: {
					...z.toJSONSchema(wireOutputSchema, {
						override({ zodSchema, jsonSchema }) {
							const additions = ledgerFields.get(zodSchema);
							if (additions && jsonSchema.required)
								jsonSchema.required = jsonSchema.required.filter((key) => !additions.includes(key));
						},
					}),
					type: "object",
				} as Tool["outputSchema"],
			};
		});
	}
	const expenseId = z.string().min(1).describe("ID obtenido al listar o crear gastos.");
	const household = z.object({ id: z.string(), name: z.string() });
	const expectedRemainingMinor = ExpectedRemainingSchema.optional().describe(
		"remainingMinor de la parte que el usuario revisó; 0 si ya estaba pagada. Si la parte ya debe otro monto, no se registra nada y se devuelve SHARE_CHANGED.",
	);
	const paymentReview = z
		.string()
		.min(1)
		.max(2048)
		.optional()
		.describe(
			"paymentReview de tu parte en get_expense. Envíalo sin cambios tras confirmar el monto, el destinatario y el efecto del cambio. Si paymentEffect.unappliedMinor es mayor que cero, muestra ese dinero sin aplicar y confirma que se trata de otro pago.",
		);
	const reviewedShareId = z
		.string()
		.min(1)
		.optional()
		.describe(
			"ID de la parte que el usuario revisó, de shares en get_expense o shareId en get_my_debt_breakdown. Identifica el monto y a quién se le debe. Envíalo siempre: si la parte fue reemplazada, no se registra nada y se devuelve SHARE_CHANGED.",
		);
	const write = { mutation: true };
	const destructive = { mutation: true, destructive: true };
	const fileInput = {
		receipt: McpRemoteFileSchema.optional(),
		receiptInline: McpInlineFileSchema.optional(),
	};
	const proofInput = {
		proof: McpRemoteFileSchema.optional(),
		proofInline: McpInlineFileSchema.optional(),
	};
	register(
		"get_expense_reference_data",
		"expenses:read",
		"Identifica la casa autorizada, tu participante y rol actual, y las operaciones permitidas a la conexión. Incluye participantes, categorías, monedas, divisiones y límites de archivo. Consulta antes de crear o editar un gasto.",
		{},
		{
			callerParticipant: ParticipantSchema.nullable(),
			capabilities: z.object({
				canReadExpenses: z.boolean(),
				canWriteExpenses: z.boolean(),
				canWriteReimbursements: z.boolean(),
				canRecalculateOpenSplits: z.boolean(),
				canReadDrafts: z.boolean(),
				canWriteDrafts: z.boolean(),
				canPublishDrafts: z.boolean(),
			}),
			categories: z.array(KindSchema),
			household,
			householdRole: z.enum(HOUSEHOLD_ROLES),
			participants: z.array(ParticipantSchema),
			currencies: z.array(z.string()),
			splitModes: z.array(z.string()),
			fileLimits: z.object({
				maxBytes: z.number().int(),
				proofTypes: z.array(z.string()),
				receiptTypes: z.array(z.string()),
			}),
		},
		() => handlers.getExpenseReferenceData(actor),
	);
	register(
		"get_my_balance",
		"expenses:read",
		"Obtiene cuánto debe el usuario conectado y cuánto le deben, por persona, en pesos CLP.",
		{},
		{ balance: BalanceSchema, household },
		() => handlers.getMyBalance(actor),
	);
	register(
		"list_expenses",
		"expenses:read",
		"Busca gastos de la casa con fechas inclusivas y paginación. pending=mine muestra reembolsos pendientes del usuario conectado.",
		{
			state: z
				.enum(["active", "deleted"])
				.optional()
				.describe("Usa deleted para buscar el ID y la fecha de eliminación de un gasto."),
			kind: z.string().optional(),
			payer: z.string().optional(),
			page: z.number().int().min(1).max(1_000_000).optional(),
			pageSize: z.number().int().min(1).max(100).optional(),
			pending: z.enum(["all", "true", "false", "mine"]).optional(),
			q: z.string().max(120).optional(),
			dateFrom: ExpenseDateSchema.optional(),
			dateTo: ExpenseDateSchema.optional(),
		},
		{ page: PageSchema },
		(input) => handlers.listExpenseTool(input, actor),
	);
	register(
		"configure_expense_expectation",
		"expenses:write",
		"Crea o reemplaza una regla compartida de cuentas recurrentes. Envía su configuración completa con un ID estable. Indica categoría, nombre exacto del gasto o comercio y, opcionalmente, pagador. enabled=false desactiva la regla.",
		ExpectationInput.shape,
		{ expectation: ExpectationInput },
		(input) => handlers.configureExpenseExpectationTool(input, actor),
		write,
	);
	const reviewUrl = z
		.string()
		.describe("Enlace para que la persona lo abra en su navegador, en la casa de esta conexión.");
	register(
		"list_household_bills",
		"bills:read",
		"Lista las cuentas recurrentes de la casa para un mes de facturación, con proveedor, vencimiento y montos en pesos CLP. expected indica que falta la boleta y received que ya se guardó en actualAmountMinor. No muestra gastos, pagos, números de cliente ni avisos pendientes.",
		HouseholdBillQuery.shape,
		{
			household: z.object({ id: z.string(), name: z.string() }),
			month: z.string(),
			bills: z.array(HouseholdBillReference),
			page: z.number(),
			pageSize: z.number(),
			total: z.number(),
			reviewUrl,
		},
		(input) => handlers.listHouseholdBillsTool(input, actor),
		{ strict: true },
	);
	register(
		"record_bill_observation",
		"bills:observe",
		"Envía un aviso de boleta a Casa para revisión. No crea gastos ni registra pagos. Reutiliza la misma clave por boleta y versión en cada reintento. No envíes archivos, enlaces ni datos de acceso. Entrega reviewUrl a la persona para que lo revise.",
		BillObservationInput.shape,
		{
			observationId: z.uuid(),
			version: z.number().int().positive(),
			replayed: z.boolean(),
			reviewUrl,
		},
		(input) => handlers.recordBillObservationTool(input, actor),
		{ ...write, strict: true },
	);
	register(
		"list_expected_expenses",
		"expenses:read",
		"Compara las cuentas recurrentes configuradas para un mes YYYY-MM con los gastos activos. missing indica sin registro, recorded una única coincidencia y ambiguous varias posibilidades. Devuelve hasta diez gastos candidatos por regla y el total de coincidencias.",
		ExpectedExpenseQuery.shape,
		{
			expectations: z.array(ExpectedExpenseSchema),
			month: z.string(),
			page: z.number(),
			pageSize: z.number(),
			total: z.number(),
		},
		(input) => handlers.listExpectedExpensesTool(input, actor),
	);
	register(
		"get_expense_history",
		"expenses:read",
		"Consulta quién cambió el gasto, sus partes o los pagos, cuándo y los valores anteriores y nuevos. Incluye gastos eliminados y admite paginación por cursor.",
		ExpenseHistoryQuery.shape,
		{ events: z.array(ExpenseHistoryEvent), nextBeforeEventId: z.number().nullable() },
		(input) => handlers.getExpenseHistoryTool(input, actor),
	);
	register(
		"get_expense",
		"expenses:read",
		"Obtiene el detalle completo, partes y metadatos de archivos de un gasto.",
		{ expenseId },
		{ expense: ExpenseSchema },
		(input) => handlers.getExpenseTool(input.expenseId, actor),
	);
	register(
		"search_expense_items",
		"expenses:read",
		"Busca texto literal en las líneas de recibos activos guardadas, con filtros de fecha, comercio y participante. Usa expenseId con get_expense o read_expense_file para ver la compra o el recibo.",
		ExpenseItemQuery.shape,
		{ results: z.array(ExpenseItemHit), page: z.number(), pageSize: z.number(), total: z.number() },
		(input) => handlers.searchExpenseItemsTool(input, actor),
	);
	register(
		"get_product_history",
		"expenses:read",
		"Busca productos por texto o código y compara compras registradas en la casa, con fechas inclusivas. Repite los filtros con source para ver líneas, gastos de origen y últimos precios por comercio. Precios en CLP por kg, L, m o unidad, con oferta de línea y sin descuento global. No infieras cantidades, tendencias ni precios actuales. Pide permiso antes de usar matchNames. Si truncated es true, acota las fechas.",
		ProductHistoryQuery.shape,
		ProductHistory.shape,
		(input) => handlers.getProductHistoryTool(input, actor),
		{ strict: true },
	);
	register(
		"find_duplicate_expenses",
		"expenses:read",
		"Busca posibles duplicados por RUT, tipo y folio, o por comercio, fecha y total. Una coincidencia solo por fecha y total es débil. Consulta la compra por su ID antes de crear otra.",
		DuplicateExpenseQuery.shape,
		{ matches: z.array(DuplicateExpenseMatch), truncated: z.boolean() },
		(input) => handlers.findDuplicateExpensesTool(input, actor),
	);
	register(
		"preview_expense_split",
		"expenses:read",
		"Calcula las partes por persona usando líneas y descuentos sin guardar un gasto. participantIds se aplica a las líneas sin participantes propios.",
		ItemizationInputSchema.shape,
		{
			itemization: AllocatedReceiptSchema,
			shareAllocations: z.array(ExpenseShareAllocationSchema),
		},
		(input) => handlers.previewExpenseSplitTool(input, actor),
	);
	register(
		"create_expense",
		"expenses:write",
		"Crea un gasto en CLP con división equal, custom u open. Usa una clave nueva por gasto y reutiliza la misma en reintentos. Avisa a quienes participan y tienen el correo verificado, salvo si sendEmailNotifications=false. Si no se confirma el recibo, revisa el archivo antes de reemplazarlo.",
		{
			...expenseInputShape,
			...fileInput,
			idempotencyKey: z.string().trim().min(1).max(128),
			initialPaidParticipantIds: z
				.array(z.string())
				.optional()
				.describe(
					"Cada persona de la lista registra una transferencia nueva a quien pagó el gasto. Si ya se registró el pago, omite a esa persona y deja la parte pendiente para aplicar la transferencia existente.",
				),
			sendEmailNotifications: z.boolean().default(true),
		},
		{
			expense: ExpenseSchema,
			notification: z.enum(["sent", "skipped", "failed"]).optional(),
			replayed: z.boolean(),
			warning: z.string().optional(),
		},
		(input) => handlers.createExpenseTool(input, actor),
		{ ...write, fileParams: ["receipt"] },
	);
	register(
		"set_my_payment_status",
		"reimbursements:write",
		"Marca tu parte como pagada o pendiente. No mueve dinero. Explica cuánto se registrará, se volverá a aplicar o quedará sin aplicar según paymentEffect. El historial conserva el pago y su comprobante. Envía shareId, expectedRemainingMinor y paymentReview de get_expense. Si devuelve SHARE_CHANGED, consulta el gasto y pide confirmar otra vez.",
		{
			expenseId,
			status: z.enum(["paid", "pending"]),
			shareId: reviewedShareId,
			expectedRemainingMinor,
			paymentReview,
		},
		{ share: ShareSchema },
		(input) =>
			handlers.setMyPaymentStatusTool(
				input.expenseId,
				input.status,
				actor,
				input.expectedRemainingMinor,
				input.shareId,
				input.paymentReview,
			),
		destructive,
	);
	register(
		"mark_my_payment_paid_with_proof",
		"reimbursements:write",
		"Marca tu parte como pagada y adjunta un comprobante visible para el hogar. Si ya estaba pagada, solo cambia el archivo visible y conserva los anteriores. Envía proof (archivo de ChatGPT) o proofInline (base64), en JPG, PNG o WebP, hasta 10 MB. Envía shareId, expectedRemainingMinor y paymentReview de get_expense. Ante SHARE_CHANGED o PAYMENT_CHANGED, consulta el gasto y pide confirmar otra vez.",
		{ expenseId, shareId: reviewedShareId, expectedRemainingMinor, paymentReview, ...proofInput },
		{ share: ShareSchema },
		(input) =>
			handlers.markMyPaymentPaidWithProofTool(
				input.expenseId,
				input.proof ?? input.proofInline,
				actor,
				input.expectedRemainingMinor,
				input.shareId,
				input.paymentReview,
			),
		{ ...destructive, fileParams: ["proof"], idempotent: false },
	);
	register(
		"update_my_open_share_amount",
		"reimbursements:write",
		"Cambia el monto pendiente propio en una división abierta, en CLP enteros, y recalcula el resto del pagador.",
		{ expenseId, amountMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) },
		{ shares: z.array(ShareSchema) },
		(input) => handlers.updateMyOpenShareAmountTool(input.expenseId, input.amountMinor, actor),
		write,
	);
	register(
		"preview_expense_update",
		"expenses:read",
		"Previsualiza una edición parcial. Explica cuánto se debe antes y después del cambio, cuánto quedará a favor de quien pagó (releasedMinor) y qué comprobantes pasarán al historial. Usa la versión de esta revisión para aplicar el cambio.",
		{ expenseId, ...SparseExpensePatchSchema.shape },
		{ preview: ExpenseUpdatePreviewSchema },
		(input) => handlers.updateExpenseTool(input.expenseId, input, actor, true),
	);
	register(
		"update_expense",
		"expenses:write",
		"Modifica solo los campos enviados. Corrige una línea con itemEdits y su ID. participantIds=null vuelve a los predeterminados. Envía expectedVersion de la previsualización y confirma cómo cambian los pagos.",
		{ expenseId, ...SparseExpensePatchSchema.shape },
		{ expense: ExpenseSchema },
		(input) => handlers.updateExpenseTool(input.expenseId, input, actor),
		destructive,
	);
	register(
		"restore_expense",
		"expenses:write",
		"Restaura un gasto eliminado por ID. Usa list_expenses con state=deleted para encontrarlo. Con previewOnly=true calcula el impacto sin restaurarlo. Confirma antes de aplicar.",
		{ expenseId, previewOnly: z.boolean().default(false) },
		{
			expenseId: z.string(),
			status: z.enum(["already_active", "preview", "restored"]),
			balanceImpact: RestoreImpactSchema,
		},
		(input) => handlers.restoreExpenseTool(input.expenseId, input.previewOnly, actor),
		write,
	);
	register(
		"delete_expense",
		"expenses:write",
		"Confirma antes de eliminar. Si hay pagos, consulta get_expense y envía expectedVersion y la decisión del usuario. credit guarda el monto a favor para futuras deudas entre las mismas personas. cancel lo anula sin devolver dinero. Ambas conservan el historial y los comprobantes.",
		{
			expenseId,
			expectedVersion: z.number().int().positive().optional(),
			payments: z.enum(["credit", "cancel"]).optional(),
		},
		{ expenseId: z.string(), deleted: z.boolean() },
		(input) =>
			handlers.deleteExpenseTool(input.expenseId, actor, input.expectedVersion, input.payments),
		destructive,
	);
	register(
		"attach_expense_receipt",
		"expenses:write",
		"Adjunta o reemplaza el recibo de un gasto existente. Envía receipt o receiptInline; JPG, PNG, WebP o PDF, hasta 10 MB.",
		{ expenseId, ...fileInput },
		{ expense: ExpenseSchema },
		(input) =>
			handlers.attachReceiptTool(input.expenseId, input.receipt ?? input.receiptInline, actor),
		{ ...destructive, fileParams: ["receipt"], idempotent: false },
	);
	register(
		"remove_expense_receipt",
		"expenses:write",
		"Retira el recibo de un gasto sin cambiar sus montos o pagos.",
		{ expenseId },
		{ expenseId: z.string(), removed: z.boolean() },
		(input) => handlers.removeReceiptTool(input.expenseId, actor),
		destructive,
	);
	register(
		"read_expense_file",
		"expenses:read",
		"Lee un recibo o comprobante sin enlaces públicos. Todo el hogar puede ver los recibos y comprobantes de las partes. Para payment_proof usa shareId de get_expense o proofId de previousPaymentProofs. Para reimbursement_proof usa reimbursementId. Solo quien pagó o recibió la transferencia puede leer su archivo. Si no hay uno visible, devuelve el último comprobante de esa transferencia adjuntado a este gasto.",
		{
			expenseId,
			kind: z.enum(["receipt", "payment_proof", "reimbursement_proof"]),
			proofId: z.number().int().positive().optional(),
			reimbursementId: z.string().min(1).optional(),
			shareId: z.string().min(1).optional(),
		},
		{ file: FileMetadataSchema },
		(input) => handlers.readExpenseFileTool(input, actor),
	);
	register(
		"record_reimbursement",
		"reimbursements:write",
		"Registra una transferencia ya hecha en CLP. Consulta get_my_debt_breakdown con direction=owed_by_caller. Si hay dinero sin aplicar, muéstralo al usuario y confirma que hizo otra transferencia. Copia unappliedMinor en confirmedUnappliedMinor incluso si es cero. Si devuelve CONFIRMATION_REQUIRED, revisa y pregunta de nuevo. Usa expenseIds para priorizar gastos u omítelos para pagar los más antiguos. Permite pagos parciales. Solo quien envió el dinero y quien lo recibió pueden ver el comprobante adjunto. Reutiliza la misma clave y datos al reintentar.",
		{ ...RecordReimbursementSchema.shape, ...proofInput },
		{ payment: ReimbursementResultSchema, replayed: z.boolean() },
		(input) => handlers.recordReimbursementTool(input, input.proof ?? input.proofInline, actor),
		{ ...write, fileParams: ["proof"] },
	);
	const paidToParticipantId = z
		.string()
		.min(1)
		.describe("ID de la persona que recibe el pago; consulta primero los datos de referencia.");
	register(
		"preview_pay_all_my_debt",
		"expenses:read",
		"Muestra los gastos pendientes del usuario con una persona, el monto y la versión de cada gasto, el total y el confirmationToken para pay_all_my_debt. Presenta la casa, el destinatario, el total y los gastos. Si hay dinero sin aplicar (unapplied), muéstralo y confirma que es otro pago. El token es null si no debe nada.",
		{ paidToParticipantId },
		{ household, preview: BulkPaymentPreviewSchema },
		(input) => handlers.previewPayAllMyDebtTool(input.paidToParticipantId, actor),
	);
	register(
		"pay_all_my_debt",
		"reimbursements:write",
		"Marca como pagados exactamente los gastos que el usuario revisó en preview_pay_all_my_debt. No transfiere dinero. Si devuelve BULK_PAYMENT_CHANGED, muestra la revisión actualizada y pide confirmar otra vez antes de usar su confirmationToken. Obtener la revisión requiere expenses:read. Antes de adjuntar un comprobante, explica que es opcional y que todo el hogar podrá verlo en cada gasto y en el historial de pagos. Reintentar con el mismo token no duplica el pago ni cambia el comprobante original.",
		{
			paidToParticipantId,
			confirmationToken: z
				.string()
				.min(1)
				.describe("confirmationToken de la previsualización que el usuario aprobó."),
			confirmedSeparateTransfer: z
				.boolean()
				.optional()
				.describe(
					"Si la revisión incluye dinero sin aplicar (unapplied), muéstralo y pide confirmar que este pago es otra transferencia. Solo entonces envía true.",
				),
			...proofInput,
		},
		{ payment: PaymentSchema, replayed: z.boolean() },
		(input) => handlers.payAllMyDebtTool(input, input.proof ?? input.proofInline, actor),
		{
			...write,
			errorDetails: {
				household: household.optional(),
				preview: BulkPaymentPreviewSchema.optional(),
			},
			fileParams: ["proof"],
		},
	);
	register(
		"get_my_debt_breakdown",
		"expenses:read",
		"Lista los gastos pendientes entre el usuario conectado y otra persona, en una dirección, con totales y paginación.",
		DebtInputSchema.shape,
		{ debt: DebtSchema, household },
		(input) => handlers.getMyDebtBreakdownTool(input, actor),
	);
	register(
		"get_expense_report",
		"expenses:read",
		"Suma los gastos en pesos chilenos de toda la casa en un rango de fechas inclusivo, agrupados por categoría y pagador. Excluye otras monedas.",
		ReportInputSchema.shape,
		{ report: ReportSchema, household },
		(input) => handlers.getExpenseReportTool(input, actor),
	);
	register(
		"get_expense_comparison",
		"expenses:read",
		"Compara gastos de la casa entre period y baseline: totales, variación en pesos CLP y porcentaje, y aportes por categoría. Resuelve fechas relativas según la zona horaria del usuario y explicita si comparas meses completos o hasta el día actual. Máximo 60 meses por período; revisa coversFullMonths y sameDayCount. Un porcentaje null indica base cero. Consulta categorías con get_expense_reference_data y gastos concretos con list_expenses usando las mismas fechas, kind y payer. Solo refleja gastos registrados.",
		ExpenseComparisonInputSchema.shape,
		{ comparison: ExpenseComparisonSchema, household },
		(input) => handlers.getExpenseComparisonTool(input, actor),
	);
	register(
		"get_expense_trends",
		"expenses:read",
		"Obtiene la evolución mensual de gastos de la casa en pesos CLP, con totales y categorías, hasta 60 meses. Incluye meses sin registros con total cero. Las fechas son inclusivas; los meses de los extremos se recortan al rango solicitado y coversFullMonths indica si están completos. Resuelve fechas relativas según la zona horaria del usuario. Cero registros no demuestra que se hayan ingresado todas las cuentas.",
		ExpenseTrendsInputSchema.shape,
		{ trends: ExpenseTrendsSchema, household },
		(input) => handlers.getExpenseTrendsTool(input, actor),
	);
	register(
		"get_my_spending_report",
		"expenses:read",
		"Informa las partes asignadas al usuario conectado, adelantos, reembolsos enviados, recibidos y pendientes y compensaciones vigentes por categoría, en pesos CLP. Incluye divisiones abiertas actuales. En un pago redirigido, quien envió el dinero lo ve en el primer gasto y quien lo recibió, en el último. Las demás personas solo ven compensaciones. Filtra por fecha del gasto y refleja los acuerdos y pagos vigentes, incluso si ocurrieron después del período. Resuelve fechas relativas según la zona horaria del usuario. Máximo 60 meses. No admite consultar como otra persona.",
		MySpendingInputSchema.shape,
		{ report: MySpendingSchema, household },
		(input) => handlers.getMySpendingReportTool(input, actor),
	);
	register(
		"preview_reimbursement",
		"reimbursements:preview",
		"Calcula qué gastos cubriría un pago hecho fuera de Depto por el usuario conectado a otra persona, y cuánto quedaría pendiente. Usa expenseIds para elegir los gastos y su orden, u omítelos para cubrir primero los más antiguos. No registra nada ni requiere confirmación, y no garantiza el resultado si las deudas cambian después.",
		ReimbursementPreviewInputSchema.shape,
		{ household, preview: ReimbursementPreviewSchema, reviewUrl },
		(input) => reports.previewReimbursementTool(input, actor),
		{ errorDetails: { availableMinor: z.number().int().min(0).optional() }, strict: true },
	);
	register(
		"get_settlement_plan",
		"settlements:read",
		"Explica lo que se deben hoy las personas de la casa y cómo podrían simplificarlo con menos pagos. Las sugerencias son opcionales y no cambian ninguna deuda: presenta las deudas originales y quiénes tienen que aceptar. Proponer y aceptar solo se hace en Depto, con reviewUrl.",
		{},
		{ household, plan: SettlementPlanSchema, reviewUrl },
		() => reports.getSettlementPlanTool(actor),
		{ strict: true },
	);
	register(
		"get_monthly_statement",
		"statements:read",
		"Obtiene el estado de cuenta mensual del usuario conectado: consumo, compras que pagó, transferencias por fecha de pago, acuerdos y saldos inicial y final en cada dirección. Se recalcula con los datos de hoy. Un saldo con amountMinor null es incierto: informa el mínimo y el máximo, no elijas uno. No admite consultar como otra persona.",
		MonthlyStatementInputSchema.shape,
		{ household, reviewUrl, statement: MonthlyStatementSchema },
		(input) => reports.getMonthlyStatementTool(input, actor),
		{ strict: true },
	);
	register(
		"get_monthly_budget",
		"budgets:read",
		"Consulta límites, consumo, disponible y proyección en CLP para un mes YYYY-MM de Santiago. personal usa solo tus partes, household usa el total de la casa. Proyección = gastos registrados + cuentas sin vincular por su boleta o estimación. No representa deudas. Si incomplete es true, indica qué montos, divisiones o coincidencias faltan por revisar. Los meses pasados solo suman gastos registrados.",
		BudgetQuery.shape,
		{ report: BudgetReadReport, household },
		(input) => handlers.getMonthlyBudgetTool(input, actor),
	);
	const draftId = z.string().min(1).describe("ID obtenido al listar o crear borradores.");
	const version = DraftVersionSchema.describe(
		"Versión del borrador que el usuario revisó. Si ya no es la actual, no se aplica nada.",
	);
	const currentDraft = { draft: DraftSchema.optional() };
	const publishedElsewhere = { expenseId: z.string().optional() };
	const draftOutput = {
		draft: DraftSchema,
		household,
		possibleDuplicates: z
			.array(DraftDuplicateSchema)
			.optional()
			.describe(
				"Gastos parecidos que harían detener la publicación. Solo con expenses:read y el borrador listo.",
			),
		review: DraftReviewSchema.nullable().describe(
			"Partes exactas que registraría esta versión, o lo que falta. null si el borrador está cerrado.",
		),
	};
	register(
		"list_split_presets",
		"expenses:read",
		"Lista las divisiones guardadas de la casa. Con amountMinor calcula las partes exactas en pesos: copia participantIds, splitMode y shareAllocations de allocation en un borrador o gasto con ese mismo total. Con categoría, comercio, fecha, nombre y pagador indica cuál se sugiere y por qué. Solo lee: nada se aplica hasta que envías las partes.",
		PresetQuerySchema.shape,
		{
			household,
			presets: z.array(PresetSchema),
			suggestion: z.object({ presetId: z.string(), reason: z.string() }).nullable(),
		},
		(input) => drafts.listSplitPresetsTool(input, actor),
	);
	register(
		"list_expense_drafts",
		DRAFT_READ_SCOPES,
		"Lista los borradores abiertos del usuario y los que otras personas compartieron en la casa, del más reciente al más antiguo. Los borradores no cambian saldos ni informes. Usa get_expense_draft para obtener el contenido y la versión.",
		{
			page: z.number().int().min(1).max(1_000_000).default(1),
			pageSize: z.number().int().min(1).max(100).default(25),
		},
		{
			drafts: z.array(DraftSummarySchema),
			household,
			page: z.number().int(),
			pageSize: z.number().int(),
			total: z.number().int(),
		},
		(input) => drafts.listExpenseDraftsTool(input, actor),
	);
	register(
		"get_expense_draft",
		DRAFT_READ_SCOPES,
		"Obtiene un borrador, su versión, las partes exactas que registraría al publicarse o lo que falta, los gastos parecidos y un enlace para revisarlo en Depto.",
		{ draftId },
		draftOutput,
		(input) => drafts.getExpenseDraftTool(input.draftId, actor),
	);
	register(
		"create_expense_draft",
		DRAFT_WRITE_SCOPES,
		"Guarda un gasto incompleto o por revisar como borrador privado del usuario, sin cambiar saldos ni enviar correos. Usa una clave nueva por borrador y reutiliza la misma en reintentos. Presenta reviewUrl y las partes antes de publicar.",
		{
			content: DraftContentInputSchema,
			idempotencyKey: z.string().trim().min(1).max(128),
			...fileInput,
		},
		{ ...draftOutput, replayed: z.boolean(), warning: z.string().optional() },
		({ receipt, receiptInline, ...input }) =>
			drafts.createExpenseDraftTool({ ...input, receipt: receipt ?? receiptInline }, actor),
		{ ...write, errorDetails: currentDraft, fileParams: ["receipt"] },
	);
	register(
		"update_expense_draft",
		DRAFT_WRITE_SCOPES,
		"Cambia un borrador abierto. Envía un solo tipo de cambio por llamada: content y visibility, un recibo nuevo, o removeReceipt=true. Si devuelve DRAFT_VERSION_CONFLICT, trae el borrador actual: combina los cambios con el usuario en vez de sobrescribirlos. Si devuelve PAYMENT_CONFIRMATION_REQUIRED, no cambió nada: pregunta quiénes ya pagaron y repite con initialPaidParticipantIds.",
		{
			draftId,
			version,
			content: DraftContentInputSchema.optional(),
			visibility: ExpenseDraftVisibilitySchema.optional().describe(
				"household deja que toda la casa vea, edite y publique el borrador; private lo oculta. Solo su autor puede cambiarla. Compártelo únicamente si el usuario lo pide.",
			),
			removeReceipt: z.boolean().optional(),
			...fileInput,
		},
		draftOutput,
		({ receipt, receiptInline, ...input }) =>
			drafts.updateExpenseDraftTool({ ...input, receipt: receipt ?? receiptInline }, actor),
		{
			...destructive,
			errorDetails: { ...currentDraft, ...publishedElsewhere },
			fileParams: ["receipt"],
		},
	);
	register(
		"discard_expense_draft",
		DRAFT_WRITE_SCOPES,
		"Descarta un borrador y borra su contenido y su recibo. No se puede deshacer: confirma antes con el usuario. Puede hacerlo su autor, o un administrador si está compartido.",
		{ draftId, version },
		{ discarded: z.boolean(), draftId: z.string() },
		(input) => drafts.discardExpenseDraftTool(input, actor),
		{ ...destructive, errorDetails: { ...currentDraft, ...publishedElsewhere } },
	);
	register(
		"publish_expense_draft",
		DRAFT_PUBLISH_SCOPES,
		"Registra como gasto la versión revisada, una sola vez. Actualiza saldos. Si el borrador permite avisos, solo los reciben participantes con correo verificado. Confirma la casa, las partes y cada pago con el usuario. Cada marca de pago registra una transferencia nueva. Quita las de pagos ya registrados antes de publicar. Reintentar con la misma versión devuelve el mismo gasto. Si devuelve POSSIBLE_DUPLICATE, no se publicó nada. Muestra las coincidencias y pregunta si es otra compra.",
		{
			draftId,
			version,
			acknowledgedDuplicates: AcknowledgedDuplicatesSchema.default([]).describe(
				"Copia expenseId, reason y version de cada coincidencia que el usuario revisó y confirmó como otra compra. Nunca las agregues sin preguntar.",
			),
		},
		{
			expense: ExpenseSchema.nullable()
				.optional()
				.describe("Solo con expenses:read. null si el gasto se eliminó después."),
			expenseId: z.string(),
			household,
			notification: z.enum(["sent", "skipped", "failed"]).optional(),
			replayed: z.boolean(),
		},
		(input) => drafts.publishExpenseDraftTool(input, actor),
		{
			...write,
			errorDetails: {
				...currentDraft,
				...publishedElsewhere,
				duplicates: z.array(DraftDuplicateSchema).optional(),
				reviewUrl: z.string().optional(),
			},
		},
	);
	server.server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: definitions.map((describe) => describe()),
	}));
	return server;
}
