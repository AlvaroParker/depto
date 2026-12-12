// @vitest-environment jsdom

import { Err, Ok } from "ts-results";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	fetchBulkPaymentPreview: vi.fn(),
	payAllDebt: vi.fn(),
	refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/lib/api/bulk-payments", () => ({
	fetchBulkPaymentPreview: mocks.fetchBulkPaymentPreview,
	payAllDebt: mocks.payAllDebt,
}));

import { PersonalDebtOverview } from "@/components/dashboard/personal-debt-overview";

const debt = {
	amountDueToMeExpenseCount: 1,
	amountDueToMeMinor: 30_000,
	amountOwedExpenseCount: 6,
	amountOwedMinor: 100_000,
	participant: { id: "participant_camila", name: "Camila", slug: "camila", sortOrder: 2 },
};

const bankTransferDetails = {
	accountNumber: "001234567",
	accountType: "Cuenta Vista" as const,
	bankName: "Banco Estado",
	email: "camila@example.com",
	name: "Camila",
	participantId: "participant_camila",
	rut: "18.972.631-7",
};

const obligation = (name: string, remainingMinor: number, expenseVersion = 2) => ({
	expenseDate: "2026-07-10",
	expenseId: `expense-${name}`,
	expenseVersion,
	name,
	remainingMinor,
	shareId: `share-${name}-${expenseVersion}`,
});

const review = {
	confirmationToken: "reviewed",
	expenseCount: 6,
	obligations: [
		obligation("Arriendo", 70_000),
		obligation("Internet", 10_000),
		obligation("Agua", 8_000),
		obligation("Luz", 7_000),
		obligation("Gas", 3_000),
		obligation("Comida", 2_000),
	],
	paidToParticipant: debt.participant,
	totalAmountMinor: 100_000,
};

describe("bulk payment dashboard", () => {
	beforeEach(() => {
		mocks.fetchBulkPaymentPreview.mockReset().mockResolvedValue(Ok(review));
		mocks.payAllDebt.mockReset();
		mocks.refresh.mockReset();
		vi.restoreAllMocks();
	});

	it("copies the selected payment recipient's bank details", async () => {
		const user = userEvent.setup();
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		render(
			<PersonalDebtOverview
				bankTransferDetailsByParticipantId={{ participant_camila: bankTransferDetails }}
				debts={[debt]}
			/>,
		);

		await user.click(screen.getByRole("button", { name: /Pagar todo lo que debes/ }));
		await user.click(screen.getByRole("button", { name: "Copiar datos bancarios" }));

		expect(writeText).toHaveBeenCalledWith(
			"Camila\n18.972.631-7\nCuenta Vista\n001234567\nBanco Estado\ncamila@example.com",
		);
	});
	afterEach(cleanup);

	it("explains the directional aggregate before confirming", async () => {
		const user = userEvent.setup();
		render(<PersonalDebtOverview debts={[debt]} />);

		await user.click(
			screen.getByRole("button", { name: "Pagar todo lo que debes a Camila: $100.000" }),
		);
		expect(screen.getByRole("dialog", { name: "Registrar pago a Camila" })).toBeVisible();
		expect(screen.getByText(/6 gastos por un total de \$100\.000/)).toBeVisible();
		expect(screen.getByText(/Camila todavía te deberá/)).toHaveTextContent("$30.000");
		expect(screen.getByText(/este pago no compensa esa deuda/)).toBeVisible();
	});

	it("announces the server aggregate and refreshes after success", async () => {
		mocks.payAllDebt.mockResolvedValue(
			Ok({
				amountPaidMinor: 100_000,
				paidAt: "2026-07-12T15:00:00.000Z",
				paidExpenseCount: 6,
				paidToParticipant: debt.participant,
				proofAttached: false,
				replayed: false,
			}),
		);
		const user = userEvent.setup();
		render(<PersonalDebtOverview debts={[debt]} />);

		await user.click(screen.getByRole("button", { name: /Pagar todo lo que debes/ }));
		expect(await screen.findByText("Arriendo")).toBeVisible();
		await user.click(screen.getByRole("button", { name: "Registrar pago de $100.000" }));

		expect(await screen.findByRole("status")).toHaveTextContent(
			"Pago registrado: 6 gastos por $100.000 a Camila.",
		);
		expect(mocks.payAllDebt).toHaveBeenCalledWith(
			"participant_camila",
			"reviewed",
			null,
			expect.any(Function),
		);
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it("shows what changed and waits for a new confirmation before paying again", async () => {
		mocks.payAllDebt.mockResolvedValue(
			Err({
				message: "No registramos el pago.",
				preview: {
					...review,
					confirmationToken: "refreshed",
					// Same total: one amount moved to another expense, one was replaced, one was renamed.
					obligations: [
						obligation("Arriendo", 68_000, 4),
						obligation("Internet", 12_000, 4),
						obligation("Agua", 8_000),
						obligation("Luz", 7_000, 3),
						obligation("Gas", 3_000),
						obligation("Farmacia", 2_000),
					],
				},
			}),
		);
		const user = userEvent.setup();
		render(<PersonalDebtOverview debts={[debt]} />);
		await user.click(screen.getByRole("button", { name: /Pagar todo lo que debes/ }));
		await screen.findByText("Arriendo");
		await user.click(screen.getByRole("button", { name: "Registrar pago de $100.000" }));

		const notice = await screen.findByRole("alert");
		expect(notice).toHaveFocus();
		expect(notice).toHaveTextContent("El total sigue siendo $100.000.");
		const rows = within(screen.getByRole("list", { name: "Gastos incluidos" }))
			.getAllByRole("listitem")
			.map((row) => row.textContent);
		expect(rows).toEqual([
			expect.stringContaining("Antes $70.000"),
			expect.stringContaining("Antes $10.000"),
			expect.stringContaining("Editado"),
			expect.stringContaining("Nuevo"),
			expect.not.stringMatching(/Antes|Editado|Nuevo/),
			expect.not.stringMatching(/Antes|Editado|Nuevo/),
		]);
		expect(screen.getByText("Ya no está pendiente: Comida ($2.000).")).toBeVisible();

		const pay = screen.getByRole("button", { name: "Registrar pago de $100.000" });
		expect(pay).toBeDisabled();
		await user.click(screen.getByRole("checkbox", { name: /Revisé los cambios/ }));
		await user.click(pay);
		expect(mocks.payAllDebt.mock.calls.map(([, confirmation]) => confirmation)).toEqual([
			"reviewed",
			"refreshed",
		]);
	});
});
