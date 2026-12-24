// @vitest-environment jsdom

import { Err, Ok } from "ts-results";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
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
import type { UnappliedMoney } from "@/lib/types/transfer";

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
	amountDueToMeMinor: 30_000,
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
	unapplied: null as UnappliedMoney | null,
};

describe("bulk payment dashboard", () => {
	beforeEach(() => {
		mocks.fetchBulkPaymentPreview.mockReset().mockResolvedValue(Ok(review));
		mocks.payAllDebt.mockReset();
		mocks.refresh.mockReset();
		vi.restoreAllMocks();
	});

	it("only enables the payment review when the button can open it", () => {
		const container = document.createElement("div");
		const overview = <PersonalDebtOverview debts={[debt]} />;
		container.innerHTML = renderToString(overview);
		const payment = within(container).getByRole("button", {
			name: /^Registrar pago total a Camila/,
		});
		expect(payment).toBeDisabled();
		document.body.appendChild(container);
		render(overview, { container, hydrate: true });
		expect(payment).toBeEnabled();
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

		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));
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
			screen.getByRole("button", { name: "Registrar pago total a Camila: $100.000" }),
		);
		expect(screen.getByRole("dialog", { name: "Registrar pago a Camila" })).toBeVisible();
		expect(screen.getByText(/6 gastos por un total de \$100\.000/)).toBeVisible();
		expect(screen.getByText(/Camila todavía te deberá/)).toHaveTextContent("$30.000");
		expect(screen.getByText(/Este pago no compensa esa deuda/)).toBeVisible();
	});

	it("waits for the requested payment proof before enabling confirmation", async () => {
		const user = userEvent.setup();
		const image = Promise.withResolvers<Blob>();
		vi.spyOn(navigator.clipboard, "read").mockResolvedValueOnce([
			{
				types: ["image/png"],
				getType: () => image.promise,
			} as unknown as ClipboardItem,
		]);
		render(<PersonalDebtOverview debts={[debt]} />);
		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));
		await user.click(await screen.findByRole("button", { name: "Pegar imagen" }));
		const confirm = screen.getByRole("button", { name: "Registrar pago de $100.000" });
		expect(confirm).toBeDisabled();
		image.resolve(new Blob(["image"], { type: "image/png" }));
		expect(await screen.findByText(/Archivo seleccionado: imagen-pegada.png/)).toBeVisible();
		expect(confirm).toBeEnabled();
		expect(mocks.payAllDebt).not.toHaveBeenCalled();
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

		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));
		expect(await screen.findByText("Arriendo")).toBeVisible();
		screen.getByRole("button", { name: "Registrar pago de $100.000" }).focus();
		await user.keyboard("{Enter}");

		expect(await screen.findByRole("status")).toHaveTextContent(
			"Pago registrado: 6 gastos por $100.000 a Camila.",
		);
		expect(mocks.payAllDebt).toHaveBeenCalledWith(
			"participant_camila",
			"reviewed",
			null,
			expect.any(Function),
			false,
		);
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it("says when part of an earlier payment is no longer on record", async () => {
		mocks.payAllDebt.mockResolvedValue(
			Ok({
				amountPaidMinor: 100_000,
				appliedMinor: 40_000,
				evidence: "reconstructed_unverified",
				heldMinor: 20_000,
				paidAt: "2026-07-12T15:00:00.000Z",
				paidExpenseCount: 6,
				paidToParticipant: debt.participant,
				proofAttached: false,
				recordedMinor: 60_000,
				replayed: true,
				unappliedMinor: 0,
				voidedAt: null,
			}),
		);
		const user = userEvent.setup();
		render(<PersonalDebtOverview debts={[debt]} />);

		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));
		(await screen.findByRole("button", { name: "Registrar pago de $100.000" })).focus();
		await user.keyboard("{Enter}");

		expect(await screen.findByRole("status")).toHaveTextContent(
			"6 gastos por $100.000 a Camila. Solo conservamos el registro de $60.000. No sabemos qué pasó con el resto.",
		);
	});

	it("does not show an older payment in two currencies as pesos", async () => {
		mocks.payAllDebt.mockResolvedValue(
			Ok({
				amountPaidMinor: 250,
				appliedMinor: 50,
				evidence: "reconstructed_unverified",
				heldMinor: 0,
				paidAt: "2026-07-12T15:00:00.000Z",
				paidExpenseCount: 2,
				paidToParticipant: debt.participant,
				proofAttached: false,
				recordedMinor: 250,
				replayed: true,
				unappliedMinor: 200,
				unsupportedCurrency: true,
				voidedAt: null,
			}),
		);
		const user = userEvent.setup();
		render(<PersonalDebtOverview debts={[debt]} />);

		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));
		(await screen.findByRole("button", { name: "Registrar pago de $100.000" })).focus();
		await user.keyboard("{Enter}");

		const status = await screen.findByRole("status");
		expect(status).toHaveTextContent("2 gastos a Camila. Puede incluir gastos en otra moneda");
		expect(status).not.toHaveTextContent("$");
	});

	it("asks about the unapplied money in each review, not the amount the page loaded with", async () => {
		mocks.fetchBulkPaymentPreview.mockResolvedValue(
			Ok({ ...review, unapplied: { amountMinor: 3_000, transferIds: ["first"] } }),
		);
		mocks.payAllDebt.mockResolvedValue(
			Err({
				message: "No registramos el pago.",
				preview: {
					...review,
					confirmationToken: "refreshed",
					unapplied: { amountMinor: 5_000, transferIds: ["first", "second"] },
				},
			}),
		);
		const user = userEvent.setup();
		render(<PersonalDebtOverview debts={[debt]} />);
		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));

		const pay = await screen.findByRole("button", { name: "Registrar pago de $100.000" });
		expect(pay).toBeDisabled();
		await user.click(screen.getByRole("checkbox", { name: /distinta de los \$3\.000/ }));
		pay.focus();
		await user.keyboard("{Enter}");

		expect(await screen.findByRole("alert")).toHaveTextContent("pasó de $3.000 a $5.000");
		expect(screen.getByText(/Ya registraste/)).toHaveTextContent("$5.000");
		const separate = screen.getByRole("checkbox", { name: /distinta de los \$5\.000/ });
		expect(separate).not.toBeChecked();
		await user.click(screen.getByRole("checkbox", { name: /Revisé los cambios/ }));
		expect(pay).toBeDisabled();
		await user.click(separate);
		expect(pay).toBeEnabled();
		await user.click(pay);
		expect(
			mocks.payAllDebt.mock.calls.map(([, token, , , confirmed]) => [token, confirmed]),
		).toEqual([
			["reviewed", true],
			["refreshed", true],
		]);
	});

	it("waits for the ledger when a rollback omits the available balance from a fresh review", async () => {
		const previousVersion = { ...review, unapplied: undefined };
		mocks.payAllDebt.mockResolvedValueOnce(
			Err({ code: "BULK_PAYMENT_CHANGED", message: "Revisa de nuevo.", preview: previousVersion }),
		);
		const user = userEvent.setup();
		render(<PersonalDebtOverview debts={[debt]} />);
		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));
		(await screen.findByRole("button", { name: "Registrar pago de $100.000" })).focus();
		await user.keyboard("{Enter}");
		expect(await screen.findByRole("alert")).toHaveTextContent(/pagos anteriores/);
		mocks.fetchBulkPaymentPreview.mockResolvedValueOnce(Ok(previousVersion));
		await user.click(screen.getByRole("button", { name: "Reintentar" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(/pagos anteriores/);
		expect(screen.getByRole("button", { name: "Registrar pago" })).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Reintentar" }));
		expect(await screen.findByRole("button", { name: "Registrar pago de $100.000" })).toBeEnabled();
	});

	it("withdraws the reviewed total when the server detects a currency change", async () => {
		mocks.payAllDebt.mockResolvedValue(
			Err({ code: "UNSUPPORTED_CURRENCY", message: "Hay gastos en otra moneda." }),
		);
		const user = userEvent.setup();
		render(<PersonalDebtOverview debts={[debt]} />);
		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));
		const input = await screen.findByLabelText("Comprobante de pago (opcional)");
		await user.upload(input, new File(["proof"], "original.png", { type: "image/png" }));
		screen.getByRole("button", { name: "Registrar $100.000 con comprobante" }).focus();
		await user.keyboard("{Enter}");
		expect(await screen.findByRole("alert")).toHaveTextContent("Hay gastos en otra moneda.");
		expect(screen.getByRole("alert")).toHaveFocus();
		expect(screen.queryByText("Arriendo")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Registrar pago" })).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Reintentar" }));
		expect(await screen.findByRole("button", { name: "Registrar pago de $100.000" })).toBeEnabled();
		expect(screen.queryByText("original.png")).not.toBeInTheDocument();
	});

	it("requires the user to match the actual transfer and its proof to a changed amount", async () => {
		mocks.payAllDebt.mockResolvedValueOnce(
			Err({
				message: "No registramos el pago.",
				preview: {
					...review,
					amountDueToMeMinor: 12_000,
					confirmationToken: "refreshed",
					expenseCount: 7,
					obligations: [...review.obligations, obligation("Despacho", 5_000)],
					totalAmountMinor: 105_000,
				},
			}),
		);
		const user = userEvent.setup();
		render(<PersonalDebtOverview debts={[debt]} />);
		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));
		await screen.findByText("Arriendo");
		const input = screen.getByLabelText("Comprobante de pago (opcional)");
		await user.upload(input, new File(["proof"], "primero.png", { type: "image/png" }));
		screen.getByRole("button", { name: "Registrar $100.000 con comprobante" }).focus();
		await user.keyboard("{Enter}");
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"El total pasó de $100.000 a $105.000",
		);
		expect(screen.getByText(/Camila todavía te deberá/)).toHaveTextContent("$12.000");
		const confirm = screen.getByRole("checkbox", { name: /pagué \$105\.000 y que el comprobante/ });
		const pay = screen.getByRole("button", { name: "Registrar $105.000 con comprobante" });
		expect(pay).toBeDisabled();
		await user.click(confirm);
		expect(pay).toBeEnabled();
		await user.upload(input, new File(["second proof"], "segundo.png", { type: "image/png" }));
		expect(confirm).not.toBeChecked();
		expect(pay).toBeDisabled();
		mocks.payAllDebt.mockResolvedValueOnce(
			Ok({
				amountPaidMinor: 105_000,
				paidExpenseCount: 7,
				paidToParticipant: debt.participant,
				proofAttached: true,
				replayed: true,
			}),
		);
		await user.click(confirm);
		pay.focus();
		await user.keyboard("{Enter}");
		expect(await screen.findByRole("status")).toHaveTextContent(
			"El reintento no modificó los comprobantes.",
		);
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
		await user.click(screen.getByRole("button", { name: /Registrar pago total/ }));
		await screen.findByText("Arriendo");
		screen.getByRole("button", { name: "Registrar pago de $100.000" }).focus();
		await user.keyboard("{Enter}");

		const notice = await screen.findByRole("alert");
		expect(notice).toHaveFocus();
		expect(notice).toHaveTextContent("El total sigue siendo $100.000.");
		const rows = within(screen.getByRole("list", { name: "Gastos incluidos" }))
			.getAllByRole("listitem")
			.map((row) => row.textContent);
		expect(rows).toEqual([
			expect.stringContaining("Antes $70.000"),
			expect.stringContaining("Antes $10.000"),
			expect.stringContaining("Actualizado"),
			expect.stringContaining("Nuevo"),
			expect.not.stringMatching(/Antes|Actualizado|Nuevo/),
			expect.not.stringMatching(/Antes|Actualizado|Nuevo/),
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
