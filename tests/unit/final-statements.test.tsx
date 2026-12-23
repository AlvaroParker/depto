// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FinalStatements } from "@/components/departures/final-statements";
import type {
	DepartureCharge,
	FinalStatement,
	FinalStatementSnapshot,
} from "@/lib/types/departure";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const month = {
	appliedMinor: 0,
	closing: { amountMinor: 0, beforeUndatedMinor: 0, minimumMinor: 0 },
	incurredMinor: 0,
	offsetMinor: 0,
	opening: { amountMinor: 0, beforeUndatedMinor: 0, minimumMinor: 0 },
	redirectedMinor: 0,
} as unknown as FinalStatementSnapshot["month"]["owed"];

const bill: DepartureCharge = {
	creditorId: "alvaro",
	daysPresent: 10,
	daysTotal: 31,
	departingId: "camila",
	departureId: "salida",
	departureOn: "2026-12-10",
	expenseId: null,
	expenseOn: "2027-01-01",
	id: "agua",
	kind: "bill",
	label: "Agua de diciembre",
	otherParts: { amountMinor: 13_833, count: 1, pending: 1 },
	parts: [
		{ agreedAt: "2026-12-12T12:00:00Z", amountMinor: 3_333, participantId: "camila" },
		{ agreedAt: null, amountMinor: 13_834, participantId: "alvaro" },
	],
	peopleCount: 3,
	periodEnd: "2026-12-31",
	periodStart: "2026-12-01",
	proposedAt: "2026-12-12T12:00:00Z",
	proposedBy: "alvaro",
	state: "proposed",
	totalMinor: 31_000,
};

/** Saved copies carry how each transfer was documented. */
const transfers: FinalStatementSnapshot["transfers"] = [
	{
		amountMinor: 300_000,
		creditMinor: 120_000,
		creditorId: "alvaro",
		currency: "CLP",
		debtorId: "camila",
		evidence: "recorded",
		heldMinor: 0,
		id: "transfer-unused",
		paidOn: "2026-12-16",
		recordedAt: "2026-12-23T12:00:00Z",
		retiredMinor: 0,
		settledMinor: 0,
		settlementId: null,
		unappliedMinor: 300_000,
		uses: [],
		voidedAt: null,
	},
	{
		amountMinor: 500,
		creditMinor: 0,
		creditorId: "alvaro",
		currency: "CLP",
		debtorId: "camila",
		evidence: "reconstructed_unverified",
		heldMinor: 200,
		id: "transfer-old",
		originalAmountMinor: 900,
		paidOn: null,
		recordedAt: "2026-01-05T12:00:00Z",
		retiredMinor: 0,
		settledMinor: 0,
		settlementId: null,
		unappliedMinor: 0,
		uses: [
			{
				allocationId: 1,
				amountMinor: 300,
				expenseId: "e1",
				expenseName: "Pan",
				held: false,
				reimbursedMinor: 300,
				remainingMinor: 0,
				shareId: "s1",
			},
			{
				allocationId: 2,
				amountMinor: 200,
				expenseId: "e2",
				expenseName: "Gas",
				held: true,
				reimbursedMinor: 200,
				remainingMinor: 0,
				shareId: "s2",
			},
		],
		voidedAt: null,
	},
];

const snapshot = {
	agreements: [],
	charges: [
		bill,
		{
			...bill,
			id: "gas",
			label: "Gas del mes",
			creditorId: "camila",
			state: "applied",
			expenseId: "settled",
			parts: [
				...bill.parts,
				{ participantId: "beto", amountMinor: 13833, agreedAt: bill.proposedAt },
			].map((p) => ({ ...p, agreedAt: bill.proposedAt })),
			counterparties: [{ id: "beto", name: "Beto" }],
			otherParts: { count: 0, amountMinor: 0, pending: 0 },
		},
		{
			...bill,
			id: "luz",
			label: "Luz de diciembre",
			otherParts: { amountMinor: 0, count: 0, pending: 0 },
			parts: [],
			state: "expected",
			totalMinor: null,
		},
	],
	departureOn: "2026-12-10",
	dueMinor: 0,
	format: 1,
	lines: [],
	month: { due: month, month: "2026-12", owed: month },
	owedMinor: 0,
	participantId: "camila",
	people: [
		{ id: "camila", name: "Camila" },
		{ id: "alvaro", name: "Alvaro" },
	],
	transfers,
} as FinalStatementSnapshot;

const statement: FinalStatement = {
	departureId: "salida",
	id: "statement-1",
	issuedAt: "2026-12-23T12:00:00Z",
	issuedByName: "Camila",
	number: 1,
	reviewToken: "f1.token",
	snapshot,
};

afterEach(cleanup);

describe("a saved final statement", () => {
	it("keeps an intermediary's two reductions separate without assuming no transfer happened", () => {
		const amount = { amountMinor: 10000, expenseDate: "2026-12-08" };
		const entry: FinalStatementSnapshot["agreements"][number] = {
			id: "acuerdo",
			status: "applied",
			currency: "CLP",
			payment: null,
			undoRequested: false,
			proposedAt: statement.issuedAt,
			appliedAt: statement.issuedAt,
			reversedAt: null,
			otherDebts: 0,
			people: [...snapshot.people, { id: "paz", name: "Paz" }].map((p) => ({
				...p,
				agreedAt: statement.issuedAt,
			})),
			lines: [
				{
					...amount,
					shareId: "s1",
					expenseName: "Luz",
					debtorId: "alvaro",
					creditorId: "camila",
				},
				{
					...amount,
					shareId: "s2",
					expenseName: "Gas",
					debtorId: "camila",
					creditorId: "paz",
				},
			],
		};
		const { container } = render(
			<FinalStatements
				accounts={{
					agreements: [],
					charges: [],
					lines: [],
					participantId: "camila",
					people: [],
					transfers: [],
				}}
				names={{ people: [], subjectId: "camila", viewerId: "camila" }}
				review={null}
				scope={{ kind: "former", participantId: "camila" }}
				statements={[
					{
						...statement,
						snapshot: { ...snapshot, transfers: [], charges: [], agreements: [entry] },
					},
				]}
			/>,
		);
		expect(screen.getByText("Rebaja de lo que debías").nextSibling?.textContent).toBe("$10.000");
		expect(screen.getByText("Rebaja de lo que te debían").nextSibling?.textContent).toBe("$10.000");
		expect(container.textContent).not.toMatch(/sin transferencias|\$20\.000/i);
	});
	it("keeps its money and its proposals apart from debts, as they were saved", () => {
		const { container } = render(
			<FinalStatements
				accounts={{
					agreements: [],
					charges: [],
					lines: [],
					participantId: "camila",
					people: [],
					transfers: [],
				}}
				names={{ people: [], subjectId: "camila", viewerId: "camila" }}
				review={null}
				scope={{ kind: "former", participantId: "camila" }}
				statements={[statement]}
			/>,
		);

		expect(screen.queryByText(/nada pendiente/i)).toBeNull();
		expect(screen.getByText("Ninguna deuda pendiente.")).toBeTruthy();
		expect(screen.getByText(/Transferencias relacionadas \(2\)/).textContent).toContain(
			"$300.000 sin usar",
		);

		const unused = screen.getByText("De eso, a tu favor").closest("li")!;
		expect(within(unused).getByText("Sin usar").nextSibling?.textContent).toBe("$300.000");
		expect(within(unused).getByText("De eso, a tu favor").nextSibling?.textContent).toBe(
			"$120.000",
		);

		const old = screen.getByText("Pagaba Pan").closest("li")!;
		expect(old.textContent).toContain("$900");
		expect(within(old).getByText(/Solo hay registro de \$500/)).toBeTruthy();
		expect(within(old).getByText("Reservado para Gas, gasto eliminado")).toBeTruthy();

		const water = screen.getByText("Agua de diciembre").closest("li")!;
		expect(within(water).getByText("Por acordar")).toBeTruthy();
		expect(within(water).getByText("Tu parte").nextSibling?.textContent).toBe("$3.333");
		expect(water.textContent).toContain("1 ene 2027");
		expect(within(water).getByText("A Alvaro").nextSibling?.textContent).toBe("$3.333");
		const gas = screen.getByText("Gas del mes").closest("li")!;
		expect(within(gas).getByText("Reembolso acordado").nextSibling?.textContent).toBe("$27.667");
		expect(within(gas).getByText("De Beto").nextSibling?.textContent).toBe("$13.833");
		expect(within(gas).getByText("De Alvaro").nextSibling?.textContent).toBe("$13.834");
		expect(within(gas).getByText("Pendiente al guardar").nextSibling?.textContent).toBe("$0");
		expect(within(gas).queryByText("Por recibir")).toBeNull();
		const light = screen.getByText("Luz de diciembre").closest("li")!;
		expect(within(light).getByText("Por llegar")).toBeTruthy();
		expect(within(light).getByText("Tu parte").nextSibling?.textContent).toBe("Sin definir");

		for (const hidden of ["transfer-old", "statement-1", "alvaro", "s1", "e2", "f1.token"])
			expect(container.innerHTML).not.toContain(hidden);
	});
});
