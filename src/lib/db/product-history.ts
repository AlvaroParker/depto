import "server-only";
import {
	type ProductHistory,
	type ProductHistoryQuery,
	ProductLine,
	type ProductSummary,
} from "@/lib/types/product-history";
import { gtinProblem } from "@/lib/util/gtin";
import {
	contentOf,
	pricePerUnit,
	productMeasures,
	referenceUnit,
} from "@/lib/util/product-measure";
import { getDatabase } from "./bindings";
import { safeDbCall } from "./safe-db-call";
import { foldSql, foldText } from "./text-fold";

// Bound Worker memory independently of the number of expenses or people in the household.
const LINE_LIMIT = 1000;

export function getProductHistory(
	householdId: string,
	query: ProductHistoryQuery,
	database = getDatabase(),
) {
	return safeDbCall(async () => {
		const filters = [
			"e.household_id = ?",
			"e.deleted_at IS NULL",
			"e.currency = 'CLP'",
			"coalesce(i.value ->> '$.type', 'product') = 'product'",
		];
		const params = [householdId];
		if (query.dateFrom) {
			filters.push("e.expense_date >= ?");
			params.push(query.dateFrom);
		}
		if (query.dateTo) {
			filters.push("e.expense_date <= ?");
			params.push(query.dateTo);
		}
		if (query.q) {
			const text = [
				"label",
				"product.name",
				"product.brand",
				"product.merchantCode",
				"product.gtin",
			]
				.map((field) => `coalesce(i.value ->> '$.${field}', '')`)
				.join(" || char(31) || ");
			const digits = query.q.replaceAll(/[\s-]/g, "");
			filters.push(`(instr(${foldSql(text)}, ?) > 0 OR
				substr('000000' || (i.value ->> '$.product.gtin'), -14) = ?)`);
			params.push(foldText(query.q), gtinProblem(digits) ? "" : digits.padStart(14, "0"));
		}
		const rows = await database
			.prepare(
				`
			SELECT e.id AS expenseId, e.name AS expenseName, e.expense_date AS expenseDate,
				e.merchant_name AS merchantName, e.merchant_rut AS merchantRut,
				json_remove(i.value, '$.shareAllocations', '$.participantIds') AS item
			FROM expenses e JOIN json_each(e.itemization, '$.items') i
			WHERE ${filters.join(" AND ")}
			ORDER BY e.expense_date DESC, e.created_at DESC, e.id DESC, CAST(i.key AS INTEGER)
			LIMIT ?`,
			)
			.bind(...params, LINE_LIMIT + 1)
			.all<{ item: string; expenseId: string }>();
		// Never calculate a purchase from half of its matching lines.
		const partial = rows.results[LINE_LIMIT]?.expenseId;
		const lines = rows.results
			.filter((row) => row.expenseId !== partial)
			.map(({ item, ...purchase }) => ProductLine.parse({ ...JSON.parse(item), ...purchase }));
		return summarizeProducts(lines, query, partial !== undefined);
	});
}

function merchantKey(line: Pick<ProductLine, "merchantRut" | "merchantName">, matchNames: boolean) {
	if (line.merchantRut) return "rut:" + line.merchantRut;
	return matchNames && line.merchantName ? "name:" + foldText(line.merchantName) : null;
}

function identity(line: ProductLine, matchNames: boolean) {
	const p = line.product;
	const individual = {
		key: JSON.stringify(["individual", line.expenseId, line.id]),
		match: "individual" as const,
	};
	if (!p) return individual;
	const merchant = merchantKey(line, matchNames);
	let match: ProductSummary["match"];
	let code: string | string[];
	if (p.gtin) {
		if (gtinProblem(p.gtin)) return individual;
		match = "gtin";
		code = p.gtin.padStart(14, "0");
	} else if (p.merchantCode && merchant) {
		match = line.merchantRut ? "merchant_code" : "suggested_code";
		code = [merchant, p.merchantCode];
	} else if (matchNames && p.name && !p.merchantCode) {
		match = "suggested_name";
		code = foldText(p.name);
	} else return individual;

	// A pack of six is distinct from a single large package, even with the same total content.
	// The *bought* quantity can vary. Its dimension and the content per package cannot.
	const size =
		p.packageSizeMilli && p.packageSizeUnit
			? contentOf(p.packageSizeMilli, p.packageSizeUnit)
			: null;
	const key = JSON.stringify([
		match,
		code,
		p.name && foldText(p.name),
		p.brand && foldText(p.brand),
		p.quantityUnit && referenceUnit(p.quantityUnit),
		p.packageCount ?? 1,
		size?.unit,
		size?.nano.toString(),
	]);
	return { key, match };
}

function measure(line: ProductLine) {
	const { content, each } = productMeasures(line.product);
	return content ?? each;
}

function observe(lines: ProductLine[]) {
	const { expenseId, expenseName, expenseDate, merchantName, merchantRut } = lines[0];
	const unit = measure(lines[0])?.unit;
	let nano = 0n;
	let net = 0n;
	for (const line of lines) {
		const quantity = measure(line);
		if (!quantity || !line.netAmountMinor) {
			nano = 0n;
			break;
		}
		nano += quantity.nano;
		net += BigInt(line.netAmountMinor);
	}
	const price = unit && nano ? pricePerUnit(net, { nano, unit }) : null;
	const value = {
		expenseId,
		expenseName,
		expenseDate,
		merchantName,
		merchantRut,
		lineCount: lines.length,
		price: price && Number.isSafeInteger(price.minor) ? price : null,
	};
	return { value, nano, net };
}

type Observation = ReturnType<typeof observe>;

function changeBetween(
	latest: Observation,
	previous: Observation | undefined,
): ProductSummary["change"] {
	if (!previous?.value.price || !latest.value.price) return null;
	const current = latest.net * previous.nano;
	const base = previous.net * latest.nano;
	const difference = current >= base ? current - base : base - current;
	return {
		direction: current === base ? "same" : current > base ? "up" : "down",
		percentMagnitude: Number((difference * 2000n + base) / (2n * base)) / 10,
	};
}

function summarizeGroup(lines: ProductLine[], matchNames: boolean) {
	const first = lines[0];
	const byExpense = new Map<string, ProductLine[]>();
	for (const line of lines) {
		const purchase = byExpense.get(line.expenseId) ?? [];
		purchase.push(line);
		byExpense.set(line.expenseId, purchase);
	}
	const purchases = [...byExpense.values()].map(observe);
	const latest = purchases[0];
	const previous = purchases.find((p) => p.value.expenseDate !== first.expenseDate);
	const summary: ProductSummary = {
		source: { expenseId: first.expenseId, itemId: first.id },
		label: first.label,
		product: first.product,
		match: identity(first, matchNames).match,
		purchaseCount: purchases.length,
		purchaseDays: new Set(purchases.map((p) => p.value.expenseDate)).size,
		firstDate: lines[lines.length - 1].expenseDate,
		latest: latest.value,
		previousDayPurchase: previous?.value ?? null,
		change: changeBetween(latest, previous),
	};
	return { summary, purchases };
}

/** Input follows receipt order, newest first. Only matching lines contribute to a purchase. */
export function summarizeProducts(
	lines: ProductLine[],
	query: ProductHistoryQuery,
	truncated = false,
): ProductHistory {
	const { source, matchNames, page } = query;
	const groups = new Map<string, ProductLine[]>();
	for (const line of lines) {
		const { key } = identity(line, matchNames);
		const group = groups.get(key) ?? [];
		group.push(line);
		groups.set(key, group);
	}
	const pageSize = source ? 20 : 12;
	const start = (page - 1) * pageSize;
	const report: ProductHistory = {
		currency: "CLP",
		priceBasis: "netAmountMinor",
		matchNames,
		truncated,
		lineCount: lines.length,
		page,
		pageSize,
		total: 0,
		results: [],
		lines: [],
		merchants: [],
		merchantCount: 0,
		unassignedPurchases: 0,
	};
	if (!source) {
		report.total = groups.size;
		report.results = [...groups.values()]
			.slice(start, start + pageSize)
			.map((group) => summarizeGroup(group, matchNames).summary);
		return report;
	}
	const selected = lines.find(
		(line) => line.expenseId === source.expenseId && line.id === source.itemId,
	);
	if (!selected) return report;
	const group = groups.get(identity(selected, matchNames).key)!;
	const { summary, purchases } = summarizeGroup(group, matchNames);
	report.results = [summary];
	report.total = group.length;
	report.lines = group
		.slice(start, start + pageSize)
		.map((line) => ({ ...line, price: observe([line]).value.price }));
	const merchants = new Map<string, ProductHistory["merchants"][number]>();
	for (const { value } of purchases) {
		const key = merchantKey(value, matchNames);
		if (!key || !value.price) {
			report.unassignedPurchases++;
			continue;
		}
		const merchant = merchants.get(key);
		if (merchant) merchant.purchaseCount++;
		else
			merchants.set(key, {
				match: value.merchantRut ? "rut" : "suggested_name",
				latest: value,
				purchaseCount: 1,
			});
	}
	report.merchantCount = merchants.size;
	report.merchants = [...merchants.values()].slice(0, 10);
	return report;
}
