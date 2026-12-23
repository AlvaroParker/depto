import {
	allocateSplitPreset,
	type PresetMember,
	type SplitPresetInput,
	unavailableMembers,
} from "@/lib/split-presets";
import type { BillDeparture, BillProposal, MonthlyBill } from "@/lib/types/household-bills";
import { formatExpenseDate } from "@/lib/util/format";

function firstDay(month: string, step = 0): string {
	const [year, index] = month.split("-").map(Number);
	return new Date(Date.UTC(year, index - 1 + step, 1)).toISOString().slice(0, 10);
}

/**
 * The days to suggest for prorating a bill: its month, or from the month of the departure when it
 * came before. The boleta says the real ones.
 */
export function billPeriod(month: string, departureOn: string) {
	const start = firstDay(month);
	const left = firstDay(departureOn.slice(0, 7));
	return { periodEnd: lastDay(month), periodStart: left < start ? left : start };
}

export function lastDay(month: string): string {
	const [year, index] = month.split("-").map(Number);
	return new Date(Date.UTC(year, index, 0)).toISOString().slice(0, 10);
}

/**
 * Departures that the bill may have to prorate. A provider rarely bills from the 1st to the last day,
 * so it looks back one more cycle of the rule. People confirm the real period in the proposal.
 */
export function billDepartures(
	departures: BillDeparture[],
	month: string,
	intervalMonths: number,
): BillDeparture[] {
	const start = firstDay(month, -intervalMonths);
	const end = lastDay(month);
	return departures.filter(({ departureOn }) => departureOn >= start && departureOn <= end);
}

/**
 * Divides a bill with the copy of the saved division it keeps, or in equal parts. It only proposes
 * amounts it can stand behind: when someone left or the amount does not fit, people divide by hand.
 */
export function proposeBillSplit(
	bill: Pick<
		MonthlyBill,
		"actualAmountMinor" | "allocation" | "division" | "expectedAmountMinor" | "month"
	>,
	/** Everyone in the household, in its order. */
	people: PresetMember[],
	/** Last days of people who have not come back. */
	departures: Pick<BillDeparture, "departureOn" | "participantId">[],
): BillProposal {
	const { actualAmountMinor, division, expectedAmountMinor } = bill;
	const input: SplitPresetInput = division
		? { defaults: {}, members: division.members, method: division.method, name: division.name }
		: {
				defaults: {},
				members: bill.allocation.participantIds.map((participantId) => ({
					participantId,
					value: null,
				})),
				method: "equal",
				name: "Partes iguales",
			};
	const participantIds = input.members.map(({ participantId }) => participantId);
	const amountMinor = actualAmountMinor ?? expectedAmountMinor;
	const proposal: BillProposal = {
		amountMinor,
		basis: actualAmountMinor !== null ? "actual" : amountMinor !== null ? "expected" : null,
		participantIds,
		problem: null,
		shares: [],
	};
	const nameOf = (id: string) => people.find((person) => person.id === id)?.name ?? "Alguien";

	const end = lastDay(bill.month);
	const leaver = departures.find(
		({ departureOn, participantId }) => departureOn < end && participantIds.includes(participantId),
	);
	if (leaver) {
		const day = formatExpenseDate(leaver.departureOn);
		return {
			...proposal,
			problem: {
				kind: "departure",
				message: `La división incluye a ${nameOf(leaver.participantId)}, que solo estuvo hasta el ${day}.`,
			},
		};
	}
	const gone = unavailableMembers(input, people);
	if (gone.length)
		return {
			...proposal,
			problem: {
				kind: "members",
				message: `Ya no ${gone.length === 1 ? "tiene" : "tienen"} acceso a la casa: ${gone.join(", ")}.`,
			},
		};
	if (!amountMinor) return proposal;
	// A saved copy keeps its own order, so the pesos left over never move to someone else.
	const order = division
		? participantIds.map((id) => people.find((person) => person.id === id)!)
		: people;
	try {
		return {
			...proposal,
			shares: allocateSplitPreset(input, amountMinor, order).shareAllocations,
		};
	} catch {
		return {
			...proposal,
			problem: {
				kind: "amount",
				message: division
					? "Los montos fijos de la división superan el total."
					: "No pudimos dividir este monto en partes iguales.",
			},
		};
	}
}
