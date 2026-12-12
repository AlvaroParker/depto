import { z } from "zod";
import { foldText } from "@/lib/db/text-fold";
import type { ExpenseShareAllocation } from "@/lib/types/expense";
import type { Participant } from "@/lib/types/participant";
import { formatMoney } from "@/lib/util/format";
import { participantNames } from "@/lib/util/participant-names";

export const splitMethods = {
	equal: "Partes iguales",
	percentage: "Porcentajes",
	weight: "Pesos relativos",
	fixed: "Montos fijos y resto",
};

export const MAX_PRESET_MEMBERS = 90;
const id = z.string().trim().min(1).max(150);
export const SplitPresetInputSchema = z
	.strictObject({
		name: z.string().trim().min(1, "Escribe un nombre.").max(80),
		method: z.enum(["equal", "percentage", "weight", "fixed"]),
		// Integer basis points, integer weights or CLP. Null means an equal share of the remainder.
		members: z
			.array(
				z.strictObject({
					participantId: id,
					value: z.int().nonnegative().nullable(),
				}),
			)
			.min(1, "Selecciona al menos una persona.")
			.max(MAX_PRESET_MEMBERS),
		defaults: z.strictObject({
			household: z.boolean().optional(),
			kindId: id.optional(),
			merchantName: id.optional(),
			ruleKey: id.optional(),
		}),
	})
	.superRefine(({ method, members }, ctx) => {
		const invalid = (message: string) =>
			ctx.addIssue({ code: "custom", path: ["members"], message });
		if (new Set(members.map((m) => m.participantId)).size !== members.length)
			invalid("No repitas personas.");
		if (method === "equal" && members.some((m) => m.value !== null))
			invalid("Las partes iguales no admiten montos.");
		if (method === "weight" && members.some((m) => !m.value))
			invalid("Usa pesos enteros mayores que cero.");
		if (
			method === "percentage" &&
			(members.some((m) => m.value === null) ||
				members.reduce((sum, m) => sum + (m.value ?? 0), 0) !== 10000)
		)
			invalid("Los porcentajes deben sumar exactamente 100 %.");
		if (method === "fixed") {
			if (!members.some((m) => m.value === null) || !members.some((m) => m.value !== null))
				invalid("Indica al menos un monto fijo y deja en blanco a quien recibe el resto.");
			if (!Number.isSafeInteger(members.reduce((sum, m) => sum + (m.value ?? 0), 0)))
				invalid("Los montos fijos superan el máximo permitido.");
		}
	});

export type SplitPresetInput = z.infer<typeof SplitPresetInputSchema>;
export type SplitPreset = SplitPresetInput & { id: string; version: number };
export interface PresetMember extends Participant {
	active: boolean;
}
export interface PresetRule {
	ruleKey: string;
	label: string;
	startMonth: string;
	endMonth: string | null;
	intervalMonths: number;
	kindId: string | null;
	merchantName: string | null;
	expenseName: string | null;
	payerId: string | null;
}
export interface PresetCatalog {
	presets: SplitPreset[];
	/** Ordered by household participant order, including inactive people referenced by a preset. */
	people: PresetMember[];
	rules: PresetRule[];
}

/** Former members in other divisions must not renumber the people available today. */
export function presetMemberNames(people: PresetMember[]) {
	return new Map([
		...participantNames(people.filter((person) => person.active)),
		...participantNames(people.filter((person) => !person.active)),
	]);
}

export function presetRuleLabel(rules: PresetRule[], key: string) {
	const rule = rules.find((r) => r.ruleKey === key);
	if (!rule) return "Regla inactiva";
	if (!rules.some((r) => r.ruleKey !== key && foldText(r.label) === foldText(rule.label)))
		return rule.label;
	return [rule.label, rule.merchantName ?? rule.expenseName, key].filter(Boolean).join(" · ");
}

export function unavailableMembers(
	preset: SplitPresetInput,
	people: PresetMember[],
	names = presetMemberNames(people),
) {
	return preset.members.flatMap(({ participantId }) => {
		const person = people.find((p) => p.id === participantId);
		return person?.active ? [] : [names.get(participantId) ?? "Persona no encontrada"];
	});
}

const thousands = new Intl.NumberFormat("es-CL");
const percentages = new Intl.NumberFormat("es-CL", { maximumFractionDigits: 2 });

export function formatBasisPoints(basisPoints: number): string {
	return `${percentages.format(basisPoints / 100)} %`;
}

/** The rule behind one person's amount, so the calculated figure can be checked against it. */
export function describeMemberRule(
	{ method, members }: Pick<SplitPresetInput, "members" | "method">,
	value: number | null,
): string {
	if (method === "equal") return "Parte igual";
	if (method === "percentage") return formatBasisPoints(value ?? 0);
	if (method === "weight") {
		const total = members.reduce((sum, m) => sum + BigInt(m.value ?? 0), 0n);
		return `Peso ${thousands.format(value ?? 0)} de ${thousands.format(total)}`;
	}
	if (value !== null) return `Monto fijo de ${formatMoney(value)}`;
	return members.filter((m) => m.value === null).length === 1
		? "Recibe el resto"
		: "Parte igual del resto";
}

export interface PresetAllocation {
	participantIds: string[];
	shareAllocations: ExpenseShareAllocation[];
	splitMode: "custom";
}

/** Materialize ordinary CLP shares. A saved expense never resolves a live preset. */
export function allocateSplitPreset(
	input: SplitPresetInput,
	amountMinor: number,
	people: PresetMember[],
): PresetAllocation {
	const { name, method, members, defaults } = input;
	const preset = SplitPresetInputSchema.parse({ name, method, members, defaults });
	const missing = unavailableMembers(preset, people);
	if (missing.length)
		throw new Error(
			`Sin acceso a la casa: ${missing.join(", ")}. Pide a quien administra la casa que corrija la división y luego actualiza la lista.`,
		);
	if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
		throw new Error("Ingresa el monto del gasto en pesos enteros.");
	const order = new Map(people.map((person, index) => [person.id, index]));
	const ordered = preset.members.sort(
		(a, b) => order.get(a.participantId)! - order.get(b.participantId)!,
	);
	const fixed = preset.method === "fixed";
	const pool =
		BigInt(amountMinor) - (fixed ? ordered.reduce((sum, m) => sum + BigInt(m.value ?? 0), 0n) : 0n);
	if (pool < 0n)
		throw new Error(
			`Los montos fijos suman ${formatMoney(BigInt(amountMinor) - pool)} y el gasto es de ${formatMoney(amountMinor)}. Si el gasto es correcto, elige otra división o pide a quien administra la casa que ajuste los montos fijos.`,
		);
	const weights = ordered.map((m) => (fixed && m.value !== null ? 0n : BigInt(m.value ?? 1)));
	const denominator = weights.reduce((sum, w) => sum + w, 0n);
	const shares = ordered.map(({ participantId, value }, index) => ({
		participantId,
		shareAmountMinor:
			fixed && value !== null ? value : Number((pool * weights[index]) / denominator),
	}));
	// Largest fractional remainder wins. Stable sorting breaks ties in household order.
	const fractions = weights.map((weight, index) => ({
		index,
		remainder: (pool * weight) % denominator,
	}));
	fractions.sort((a, b) => (a.remainder === b.remainder ? 0 : a.remainder > b.remainder ? -1 : 1));
	const leftover = amountMinor - shares.reduce((sum, s) => sum + s.shareAmountMinor, 0);
	for (const { index } of fractions.slice(0, leftover)) shares[index].shareAmountMinor++;
	return {
		participantIds: shares.map((s) => s.participantId),
		shareAllocations: shares,
		splitMode: "custom",
	};
}

export interface PresetContext {
	kindId: string;
	merchantName?: string | null;
	expenseDate: string;
	name: string;
	paidByParticipantId: string;
	ruleKey?: string;
}

function monthIndex(month: string) {
	return Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));
}

function matchesRule(rule: PresetRule, expense: PresetContext) {
	const month = expense.expenseDate.slice(0, 7);
	return (
		month >= rule.startMonth &&
		(!rule.endMonth || month <= rule.endMonth) &&
		(monthIndex(month) - monthIndex(rule.startMonth)) % rule.intervalMonths === 0 &&
		(!rule.kindId || rule.kindId === expense.kindId) &&
		(!rule.payerId || rule.payerId === expense.paidByParticipantId) &&
		(!rule.expenseName || foldText(rule.expenseName) === foldText(expense.name.trim())) &&
		(!rule.merchantName ||
			foldText(rule.merchantName) === foldText(expense.merchantName?.trim() ?? ""))
	);
}

/** Suggestions only. If several recurring rules match, the lowest stable rule key wins. */
export function suggestSplitPreset({ presets, rules }: PresetCatalog, expense: PresetContext) {
	const matching = rules
		.filter((rule) =>
			expense.ruleKey ? rule.ruleKey === expense.ruleKey : matchesRule(rule, expense),
		)
		.sort((a, b) => (a.ruleKey < b.ruleKey ? -1 : a.ruleKey > b.ruleKey ? 1 : 0));
	for (const rule of matching) {
		const preset = presets.find((p) => p.defaults.ruleKey === rule.ruleKey);
		if (preset)
			return { preset, reason: `Regla recurrente · ${presetRuleLabel(rules, rule.ruleKey)}` };
	}
	const merchant = foldText(expense.merchantName?.trim() ?? "");
	const byMerchant =
		merchant && presets.find((p) => foldText(p.defaults.merchantName ?? "") === merchant);
	if (byMerchant) return { preset: byMerchant, reason: "Comercio" };
	const byKind = presets.find((p) => p.defaults.kindId === expense.kindId);
	if (byKind) return { preset: byKind, reason: "Categoría" };
	const household = presets.find((p) => p.defaults.household);
	return household ? { preset: household, reason: "Casa" } : null;
}
