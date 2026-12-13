// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Err, Ok } from "ts-results";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	previewTransfer: vi.fn(),
	recordTransfer: vi.fn(),
	router: { refresh: vi.fn(), replace: vi.fn() },
}));

vi.mock("next/navigation", () => ({ useRouter: () => mocks.router }));
vi.mock("@/lib/api/transfers", () => ({
	previewTransfer: mocks.previewTransfer,
	recordTransfer: mocks.recordTransfer,
}));

import { TransferDraftScope } from "@/components/transfers/transfer-draft";
import { TransferForm } from "@/components/transfers/transfer-form";

const expense = (name: string, remainingMinor: number, expenseDate: string) => ({
	expenseDate,
	expenseId: `expense-${name}`,
	expenseVersion: 1,
	name,
	remainingMinor,
	shareId: `share-${name}`,
});
const expenses = [
	expense("Gas", 12_701, "2026-06-25"),
	expense("Almacén", 12_101, "2026-07-02"),
	expense("Agua", 9_101, "2026-07-05"),
];

const form = (
	<TransferForm
		bankTransferDetails={null}
		expenses={expenses}
		recipient={{ id: "camila", name: "Camila" }}
		today="2026-07-10"
		unapplied={null}
	/>
);

/** What identifies the session, as the signed-in layout writes it. */
function signedInAs(account: string, household: string) {
	document.head.innerHTML = `<meta name="depto-account" content="${account}"><meta name="depto-household" content="${household}">`;
}

const amountField = () => screen.getByLabelText("Monto transferido");
const submit = () => screen.getByRole("button", { name: "Revisar transferencia" });

async function fill(user: ReturnType<typeof userEvent.setup>, amount: string) {
	await user.clear(amountField());
	await user.type(amountField(), amount);
}

async function confirmWithKeyboard(user: ReturnType<typeof userEvent.setup>) {
	(await screen.findByRole("button", { name: "Registrar $15.000" })).focus();
	await user.keyboard("{Enter}");
}

describe("transfer form", () => {
	beforeEach(() => {
		signedInAs("alvaro", "casa");
		Element.prototype.scrollIntoView = vi.fn();
		mocks.previewTransfer.mockReset().mockImplementation(async ({ amountMinor }) =>
			Ok({
				amountDueToMeMinor: 0,
				amountMinor,
				confirmationToken: "reviewed",
				kind: "preview",
				lines: [],
				paidToParticipant: { id: "camila", name: "Camila" },
				remainingDebtMinor: 33_903 - amountMinor,
				similar: [],
				unapplied: null,
			}),
		);
		mocks.recordTransfer.mockReset();
		mocks.router.replace.mockReset();
	});
	afterEach(() => {
		cleanup();
		// What leaving the signed-in layout does.
		render(<TransferDraftScope />).unmount();
	});

	it("keeps the message about the chosen expenses in step with the amount and the selection", async () => {
		const user = userEvent.setup();
		render(form);
		await fill(user, "15000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(screen.getByRole("radio", { name: /Elegir los gastos/ }));
		const list = screen.getByRole("list", { name: "Gastos pendientes" });
		await user.click(within(list).getByRole("checkbox", { name: /Gas/ }));
		await user.click(submit());
		expect(await screen.findByRole("alert")).toHaveTextContent("faltan $2.299 por asignar");

		await fill(user, "14000");
		expect(screen.getByRole("alert")).toHaveTextContent("faltan $1.299 por asignar");
		await user.click(screen.getByRole("button", { name: "Usar $12.701" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(mocks.previewTransfer).not.toHaveBeenCalled();
	});

	it("says that an amount above the whole debt cannot be covered, instead of asking for more expenses", async () => {
		const user = userEvent.setup();
		render(form);
		await fill(user, "34000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(screen.getByRole("radio", { name: /Elegir los gastos/ }));
		const list = screen.getByRole("list", { name: "Gastos pendientes" });
		await user.click(within(list).getByRole("checkbox", { name: /Gas/ }));
		await user.click(submit());

		expect(amountField()).toHaveFocus();
		expect(amountField()).toHaveAccessibleDescription(/\$33\.903.*\$97.*Revisa en tu banco/);
		expect(screen.queryByText(/Elige otro gasto/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Usar/ })).toBeDisabled();
	});

	it("retries with the same key after leaving without an answer, and forgets it once recorded", async () => {
		mocks.recordTransfer.mockResolvedValueOnce(Err({ message: "Se cortó la conexión." }));
		const user = userEvent.setup();
		const first = render(form);
		await fill(user, "15000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(submit());
		// A second click at the same position as the review button must not record money.
		await user.click(await screen.findByRole("button", { name: "Registrar $15.000" }));
		expect(mocks.recordTransfer).not.toHaveBeenCalled();
		await confirmWithKeyboard(user);
		expect(await screen.findByText("Se cortó la conexión.")).toBeVisible();
		first.unmount();

		const second = render(form);
		expect(amountField()).toHaveValue("15000");
		expect(screen.getByText(/No supimos si tu último intento quedó registrado/)).toBeVisible();
		// The review is not restored: the debt may be different now.
		expect(screen.queryByRole("button", { name: /^Registrar \$/ })).not.toBeInTheDocument();
		mocks.recordTransfer.mockResolvedValueOnce(
			Ok({ payment: { id: "transfer-1" }, replayed: true }),
		);
		await user.click(submit());
		await confirmWithKeyboard(user);
		const [firstKey, secondKey] = mocks.recordTransfer.mock.calls.map(
			([input]) => input.idempotencyKey,
		);
		expect(firstKey).toEqual(expect.any(String));
		expect(secondKey).toBe(firstKey);
		expect(mocks.router.replace).toHaveBeenCalledWith("/transfers/transfer-1?aviso=ya-registrada");
		second.unmount();

		render(form);
		expect(amountField()).toHaveValue("");
	});

	it.each(["recorded", "rejected"])(
		"protects a newer form when a previous attempt is %s after leaving",
		async (answer) => {
			const reply = Promise.withResolvers<unknown>();
			mocks.recordTransfer.mockReturnValueOnce(reply.promise);
			const user = userEvent.setup();
			const first = render(form);
			await fill(user, "15000");
			await user.click(screen.getByRole("button", { name: "Hoy" }));
			await user.click(submit());
			await confirmWithKeyboard(user);
			first.unmount();

			const second = render(form);
			await user.click(screen.getByRole("button", { name: "Empezar de nuevo" }));
			await fill(user, "9000");
			await act(async () =>
				reply.resolve(
					answer === "recorded"
						? Ok({ payment: { id: "transfer-1" }, replayed: false })
						: Err({ message: "Cambió la deuda.", code: "INSUFFICIENT_BALANCE" }),
				),
			);
			second.unmount();
			render(form);
			expect(amountField()).toHaveValue("9000");
			expect(mocks.router.replace).not.toHaveBeenCalled();
		},
	);

	it("waits for a pasted proof before reviewing a transfer", async () => {
		const user = userEvent.setup();
		render(form);
		await fill(user, "15000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		const image = Promise.withResolvers<Blob>();
		vi.spyOn(navigator.clipboard, "read").mockResolvedValueOnce([
			{ types: ["image/png"], getType: () => image.promise } as unknown as ClipboardItem,
		]);
		await user.click(screen.getByRole("button", { name: "Pegar imagen" }));
		expect(submit()).toBeDisabled();
		await act(async () => image.resolve(new Blob(["image"], { type: "image/png" })));
		await user.click(submit());
		expect(await screen.findByText(/\.png/)).toBeVisible();
	});

	it("does not carry entries to another account or household, or past an explicit restart", async () => {
		const user = userEvent.setup();
		const written = render(form);
		await fill(user, "15000");
		written.unmount();

		for (const [account, household] of [
			["alvaro", "playa"],
			["camila", "casa"],
		]) {
			signedInAs(account, household);
			const other = render(form);
			expect(amountField()).toHaveValue("");
			other.unmount();
		}
		signedInAs("alvaro", "casa");
		const back = render(form);
		expect(amountField()).toHaveValue("15000");
		await user.click(screen.getByRole("button", { name: "Empezar de nuevo" }));
		expect(amountField()).toHaveValue("");
		await fill(user, "9000");
		back.unmount();

		// Switching household or signing out replaces the layout.
		render(<TransferDraftScope />).unmount();
		render(form);
		expect(amountField()).toHaveValue("");
	});
});
