import "server-only";
import { z } from "zod";
import { getDatabase } from "./bindings";
import { safeDbCall } from "./safe-db-call";
import { foldSql, foldText } from "./text-fold";
import { ExpenseDateSchema, ExpenseShareAllocationSchema } from "@/lib/types/expense";
import { AllocatedReceiptSchema, ExpenseItemSchema } from "@/lib/types/itemization";
import { ProductSchema } from "@/lib/types/product";

export const ExpenseItemQuery = z.object({
	q: z.string().trim().min(1).max(200),
	dateFrom: ExpenseDateSchema.optional(),
	dateTo: ExpenseDateSchema.optional(),
	merchantName: z.string().trim().min(1).max(150).optional(),
	participantId: z.string().min(1).optional(),
	page: z.number().int().min(1).max(1_000_000).default(1),
	pageSize: z.number().int().min(1).max(100).default(25),
});
export const ExpenseItemHit = z.object({
	expenseId: z.string(),
	expenseName: z.string(),
	expenseDate: z.string(),
	merchantName: z.string().nullable(),
	hasReceipt: z.boolean(),
	itemId: z.string(),
	label: z.string(),
	netAmountMinor: z.number(),
	originalAmountMinor: z.number().optional(),
	lineDiscountMinor: z.number().optional(),
	type: ExpenseItemSchema.shape.type,
	product: ProductSchema.optional(),
	discountMinor: z.number(),
	finalAmountMinor: z.number(),
	shareAllocations: z.array(ExpenseShareAllocationSchema),
});

export function searchExpenseItems(
	householdId: string,
	input: z.infer<typeof ExpenseItemQuery>,
	database = getDatabase(),
) {
	return safeDbCall(async () => {
		const where = [
			"e.household_id = ?",
			"e.deleted_at IS NULL",
			`instr(${foldSql("json_extract(i.value,'$.label')")},?) > 0`,
		];
		const params: string[] = [householdId, foldText(input.q)];
		if (input.dateFrom) {
			where.push("e.expense_date >= ?");
			params.push(input.dateFrom);
		}
		if (input.dateTo) {
			where.push("e.expense_date <= ?");
			params.push(input.dateTo);
		}
		if (input.merchantName) {
			where.push(`${foldSql("e.merchant_name")} = ?`);
			params.push(foldText(input.merchantName));
		}
		if (input.participantId) {
			where.push(
				"EXISTS (SELECT 1 FROM json_each(i.value,'$.shareAllocations') a WHERE json_extract(a.value,'$.participantId')=?)",
			);
			params.push(input.participantId);
		}
		const source = `FROM expenses e JOIN json_each(e.itemization,'$.items') i WHERE ${where.join(" AND ")}`;
		const [count, page] = await database.batch<Record<string, unknown>>([
			database.prepare(`SELECT COUNT(*) AS total ${source}`).bind(...params),
			database
				.prepare(
					`SELECT e.id AS expenseId,e.name AS expenseName,e.expense_date AS expenseDate,e.merchant_name AS merchantName,
				e.receipt_object_key IS NOT NULL AS hasReceipt,i.value AS item ${source}
				ORDER BY e.expense_date DESC,e.created_at DESC,e.id DESC,CAST(i.key AS INTEGER) LIMIT ? OFFSET ?`,
				)
				.bind(...params, input.pageSize, (input.page - 1) * input.pageSize),
		]);
		const results = page.results.map((row) => {
			const {
				id: itemId,
				label,
				netAmountMinor,
				originalAmountMinor,
				lineDiscountMinor,
				type,
				product,
				discountMinor,
				finalAmountMinor,
				shareAllocations,
			} = AllocatedReceiptSchema.shape.items.element.parse(JSON.parse(String(row.item)));
			return ExpenseItemHit.parse({
				...row,
				hasReceipt: Boolean(row.hasReceipt),
				itemId,
				label,
				netAmountMinor,
				originalAmountMinor,
				lineDiscountMinor,
				type,
				product,
				discountMinor,
				finalAmountMinor,
				shareAllocations,
			});
		});
		return {
			results,
			page: input.page,
			pageSize: input.pageSize,
			total: Number(count.results[0].total),
		};
	});
}
