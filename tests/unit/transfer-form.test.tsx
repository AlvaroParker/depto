// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Err, Ok } from "ts-results";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	applyTransfer: vi.fn(),
	previewApplication: vi.fn(),
	previewTransfer: vi.fn(),
	recordTransfer: vi.fn(),
	router: { refresh: vi.fn(), replace: vi.fn() },
}));

vi.mock("next/navigation", () => ({ useRouter: () => mocks.router }));
vi.mock("@/lib/api/transfers", () => ({
	applyTransfer: mocks.applyTransfer,
	previewApplication: mocks.previewApplication,
	previewTransfer: mocks.previewTransfer,
	recordTransfer: mocks.recordTransfer,
}));

import { TransferApplicationForm } from "@/components/transfers/transfer-application-form";
import { TransferDraftScope } from "@/components/transfers/transfer-draft";
import { TransferForm, UnansweredTransfers } from "@/components/transfers/transfer-form";
import { formatExpenseDate } from "@/lib/util/format";
import { PNG_BYTES } from "../fixtures/files";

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

const transferForm = (owed = expenses) => (
	<TransferForm
		bankTransferDetails={null}
		expenses={owed}
		recipient={{ id: "camila", name: "Camila" }}
		today="2026-07-10"
		unapplied={null}
	/>
);
const form = transferForm();

const review = (amountMinor: number) => ({
	amountDueToMeMinor: 0,
	amountMinor,
	confirmationToken: "reviewed",
	kind: "preview",
	lines: [],
	paidToParticipant: { id: "camila", name: "Camila" },
	remainingDebtMinor: 33_903 - amountMinor,
	similar: [],
	unapplied: null,
});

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

async function confirmWithKeyboard(
	user: ReturnType<typeof userEvent.setup>,
	name = "Registrar $15.000",
) {
	(await screen.findByRole("button", { name })).focus();
	await user.keyboard("{Enter}");
}

async function reviewApplication(user: ReturnType<typeof userEvent.setup>) {
	mocks.previewApplication.mockResolvedValueOnce(
		Ok({ amountMinor: 3_000, confirmationToken: "apply", lines: [], unappliedAfterMinor: 0 }),
	);
	const page = render(
		<TransferApplicationForm
			expenses={expenses}
			recipientName="Camila"
			transferId="paid"
			unappliedMinor={3_000}
		/>,
	);
	await user.click(screen.getByRole("button", { name: "Revisar" }));
	return page;
}

describe("transfer form", () => {
	beforeEach(() => {
		signedInAs("alvaro", "casa");
		Element.prototype.scrollIntoView = vi.fn();
		mocks.previewTransfer
			.mockReset()
			.mockImplementation(async ({ amountMinor }) => Ok(review(amountMinor)));
		mocks.recordTransfer.mockReset();
		mocks.previewApplication.mockReset();
		mocks.applyTransfer.mockReset();
		mocks.router.refresh.mockReset();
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

	it("keeps repeated purchases identifiable when changing their payment order by keyboard", async () => {
		const user = userEvent.setup();
		const first = expense("Almacén", 5000, "2026-07-02");
		const second = { ...first, expenseId: "second", shareId: "second-share" };
		const later = {
			...first,
			expenseDate: "2026-07-05",
			expenseId: "later",
			shareId: "later-share",
		};
		render(transferForm([first, second, later]));
		await fill(user, "7000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(screen.getByRole("radio", { name: /Elegir los gastos/ }));
		await user.click(screen.getByRole("checkbox", { name: /compra 1/ }));
		await user.click(screen.getByRole("checkbox", { name: /compra 2/ }));
		await user.click(screen.getByRole("checkbox", { name: /5 jul/ }));

		const order = within(screen.getByRole("list", { name: "Orden en que se pagan" }));
		const label = `Almacén, ${formatExpenseDate(second.expenseDate)}, compra 2`;
		const raise = order.getByRole("button", { name: `Subir ${label}` });
		raise.focus();
		await user.keyboard("{Enter}");
		expect(raise).toHaveFocus();
		expect(order.getAllByRole("listitem")[0]).toHaveTextContent(label);
		expect(screen.getByText(`${label}, ahora 1 de 3.`)).toBeInTheDocument();
		await user.click(submit());
		expect(mocks.previewTransfer).toHaveBeenCalledWith(
			expect.objectContaining({
				expenseIds: [second.expenseId, first.expenseId, later.expenseId],
			}),
		);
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

	it.each([6_000, 0])(
		"can retry the exact confirmed request when only %i remains",
		async (remaining) => {
			const user = userEvent.setup();
			const proof = new File([PNG_BYTES], "pago.png", { type: "image/png" });
			const gas = expense("Gas", 5_000, "2026-06-25");
			const water = expense("Agua", remaining + 2_000, "2026-07-05");
			const first = render(transferForm([water, gas]));
			await fill(user, "7.000");
			await user.type(screen.getByLabelText("Fecha de la transferencia"), "2026-07-10");
			await user.click(screen.getByRole("radio", { name: /Elegir los gastos/ }));
			for (const name of [/Gas/, /Agua/]) await user.click(screen.getByRole("checkbox", { name }));
			await user.upload(screen.getByLabelText("Comprobante (opcional)"), proof);
			await user.click(submit());
			mocks.recordTransfer.mockResolvedValueOnce(Err({ message: "Sin respuesta." }));
			await confirmWithKeyboard(user, "Registrar $7.000");
			expect(await screen.findByText("Sin respuesta.")).toBeVisible();
			first.unmount();

			const picker = render(<UnansweredTransfers />);
			expect(screen.getByRole("link", { name: /Revisar \$7.000 a Camila/ })).toHaveAttribute(
				"href",
				"/transfers/new?to=camila",
			);
			picker.unmount();
			const second = render(
				transferForm(remaining ? [{ ...water, remainingMinor: remaining }] : []),
			);
			if (remaining) {
				await fill(user, "5000");
				await user.click(screen.getByRole("button", { name: "Quitar archivo seleccionado" }));
			}
			expect(mocks.recordTransfer).toHaveBeenCalledTimes(1);
			mocks.recordTransfer.mockResolvedValueOnce(Ok({ payment: { id: "paid" }, replayed: true }));
			await user.click(screen.getByRole("button", { name: "Reintentar registro" }));
			const [[input], [retried, file]] = mocks.recordTransfer.mock.calls;
			expect(input).toEqual({
				amountMinor: 7_000,
				confirmationToken: "reviewed",
				expenseIds: ["expense-Gas", "expense-Agua"],
				idempotencyKey: expect.any(String),
				paidOn: "2026-07-10",
				paidToParticipantId: "camila",
			});
			expect(retried).toEqual(input);
			expect(file).toBe(proof);
			expect(mocks.previewTransfer).toHaveBeenCalledTimes(1);
			expect(mocks.router.replace).toHaveBeenCalledWith("/transfers/paid?aviso=ya-registrada");
			second.unmount();
			render(transferForm([]));
			expect(screen.getByText("No le debes nada a Camila")).toBeVisible();
		},
	);

	it("requires a fresh acknowledgement when only the duplicate and unapplied warnings change", async () => {
		const user = userEvent.setup();
		const duplicate = { id: "before", paidOn: "2026-06-15" };
		mocks.previewTransfer.mockResolvedValueOnce(Ok({ ...review(15_000), similar: [duplicate] }));
		mocks.recordTransfer.mockResolvedValueOnce(
			Err({
				message: "Revisa los cambios.",
				review: {
					...review(15_000),
					similar: [{ ...duplicate, id: "after" }],
					unapplied: { amountMinor: 5_000, transferIds: ["credit"] },
				},
			}),
		);
		render(form);
		await fill(user, "15000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(submit());
		await user.click(await screen.findByRole("checkbox", { name: /Es otra transferencia/ }));
		await confirmWithKeyboard(user);
		expect(await screen.findByRole("alert")).toHaveFocus();
		expect(screen.getByRole("link", { name: /Ver la del/ })).toHaveAttribute(
			"href",
			"/transfers/after",
		);
		expect(screen.getByRole("link", { name: "Aplicar ese dinero" })).toHaveAttribute(
			"href",
			"/transfers/credit/apply",
		);
		expect(screen.getByRole("checkbox", { name: /Es otra transferencia/ })).not.toBeChecked();
		expect(screen.getByRole("button", { name: "Registrar $15.000" })).toBeDisabled();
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

	it.each(["application", "changed preview"])("ignores a late %s after Back", async (stage) => {
		const user = userEvent.setup();
		const reply = Promise.withResolvers<unknown>();
		const page = await reviewApplication(user);
		if (stage === "application") mocks.applyTransfer.mockReturnValueOnce(reply.promise);
		else {
			mocks.applyTransfer.mockResolvedValueOnce(Err({ code: "TRANSFER_CHANGED" }));
			mocks.previewApplication.mockReturnValueOnce(reply.promise);
		}
		await confirmWithKeyboard(user, "Aplicar $3.000");
		expect(mocks.previewApplication).toHaveBeenCalledTimes(stage === "application" ? 1 : 2);
		page.unmount();
		render(form);
		await fill(user, "4000");
		await act(async () =>
			reply.resolve(
				Ok(
					stage === "application"
						? { transfer: { id: "paid" } }
						: { amountMinor: 0, confirmationToken: null, lines: [], unappliedAfterMinor: 3_000 },
				),
			),
		);
		expect(amountField()).toHaveValue("4000");
		expect(mocks.router.replace).not.toHaveBeenCalled();
		expect(mocks.router.refresh).not.toHaveBeenCalled();
	});

	it("lets the person review and confirm a changed application without leaving the form", async () => {
		const user = userEvent.setup();
		await reviewApplication(user);
		mocks.applyTransfer.mockResolvedValueOnce(Err({ code: "TRANSFER_CHANGED" }));
		mocks.previewApplication.mockResolvedValueOnce(
			Ok({ amountMinor: 2_000, confirmationToken: "new", lines: [], unappliedAfterMinor: 1_000 }),
		);
		await confirmWithKeyboard(user, "Aplicar $3.000");
		expect(await screen.findByRole("alert")).toHaveTextContent("Cambió el reparto");
		expect(mocks.router.refresh).not.toHaveBeenCalled();
		expect(mocks.applyTransfer).toHaveBeenCalledTimes(1);
		mocks.applyTransfer.mockResolvedValueOnce(Ok({ transfer: { id: "paid" } }));
		await confirmWithKeyboard(user, "Aplicar $2.000");
		expect(mocks.applyTransfer).toHaveBeenLastCalledWith("paid", { confirmationToken: "new" });
		expect(mocks.router.replace).toHaveBeenCalledWith("/transfers/paid?aviso=aplicada");
	});

	it("does not carry entries to another account or household, or past an explicit restart", async () => {
		const user = userEvent.setup();
		const written = render(form);
		await fill(user, "15000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(submit());
		mocks.recordTransfer.mockResolvedValueOnce(Err({ message: "Sin respuesta." }));
		await confirmWithKeyboard(user);
		expect(await screen.findByText("Sin respuesta.")).toBeVisible();
		written.unmount();

		for (const [account, household] of [
			["alvaro", "playa"],
			["camila", "casa"],
		]) {
			signedInAs(account, household);
			const picker = render(<UnansweredTransfers />);
			expect(screen.queryByRole("link", { name: /Camila/ })).not.toBeInTheDocument();
			picker.unmount();
			const other = render(form);
			expect(amountField()).toHaveValue("");
			other.unmount();
		}
		signedInAs("alvaro", "casa");
		const back = render(form);
		expect(amountField()).toHaveValue("15000");
		expect(screen.getByRole("button", { name: "Reintentar registro" })).toBeVisible();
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
