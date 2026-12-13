// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Fragment, type ReactNode } from "react";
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
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import type { TransferLine } from "@/lib/types/transfer";
import { allocateTransfer } from "@/lib/util/allocate-transfer";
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

/** Two purchases with the same name and day, oldest first, and one from another day. */
const almacen = expense("Almacén", 5_000, "2026-07-02");
const repeated = [
	almacen,
	{ ...almacen, expenseId: "second", shareId: "second-share" },
	{ ...almacen, expenseDate: "2026-07-05", expenseId: "later", shareId: "later-share" },
];
const repeatedLabel = (number: number) =>
	`Almacén, ${formatExpenseDate(almacen.expenseDate)}, compra ${number}`;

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
/** What the page renders once there is a debt in another currency: no expenses and no name. */
const blockedForm = (
	<TransferForm
		bankTransferDetails={null}
		expenses={[]}
		recipient={{ id: "camila", name: "" }}
		today="2026-07-10"
		unapplied={null}
		unsupportedCurrency
	/>
);

const review = (amountMinor: number, lines: TransferLine[] = []) => ({
	amountDueToMeMinor: 0,
	amountMinor,
	confirmationToken: "reviewed",
	kind: "preview",
	lines,
	paidToParticipant: { id: "camila", name: "Camila" },
	remainingDebtMinor: 33_903 - amountMinor,
	similar: [],
	unapplied: null,
});

/** Navigation keeps the signed-in layout. Switching either identity replaces it in one render. */
function signedInPage(page: ReactNode, account = "alvaro", household = "casa") {
	return (
		<Fragment key={account}>
			<meta name="depto-account" content={account} />
			<Fragment key={household}>
				<meta name="depto-household" content={household} />
				<TransferDraftScope>{page}</TransferDraftScope>
			</Fragment>
		</Fragment>
	);
}

function renderPage(page: ReactNode) {
	const view = render(signedInPage(page));
	return {
		refresh(next: ReactNode) {
			view.rerender(signedInPage(next));
		},
		navigate(next: ReactNode) {
			view.rerender(signedInPage(null));
			view.rerender(signedInPage(next));
		},
	};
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

const allocate = (owed: typeof expenses, amountMinor: number) =>
	allocateTransfer(owed, amountMinor)!;

async function reviewApplication(user: ReturnType<typeof userEvent.setup>, owed = expenses) {
	mocks.previewApplication.mockResolvedValueOnce(
		Ok({
			amountMinor: 3_000,
			confirmationToken: "apply",
			lines: allocate(owed, 3_000),
			unappliedAfterMinor: 0,
		}),
	);
	const page = render(
		<TransferApplicationForm
			expenses={owed}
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
	afterEach(cleanup);

	it("keeps the message about the chosen expenses in step with the amount and the selection", async () => {
		const user = userEvent.setup();
		renderPage(form);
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
		const [first, second, later] = repeated;
		mocks.previewTransfer.mockResolvedValueOnce(
			Ok(review(7_000, allocate([second, first, later], 7_000))),
		);
		renderPage(transferForm(repeated));
		await fill(user, "7000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(screen.getByRole("radio", { name: /Elegir los gastos/ }));
		await user.click(screen.getByRole("checkbox", { name: /compra 1/ }));
		await user.click(screen.getByRole("checkbox", { name: /compra 2/ }));
		await user.click(screen.getByRole("checkbox", { name: /5 jul/ }));

		const order = within(screen.getByRole("list", { name: "Orden en que se pagan" }));
		const label = repeatedLabel(2);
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
		const paid = within(await screen.findByRole("region", { name: /Paga estos gastos/ }));
		const [line, next] = paid.getAllByRole("listitem");
		expect(line).toHaveTextContent(/compra 2 .*\$5\.000.*queda al día/);
		expect(next).toHaveTextContent(/compra 1 .*\$2\.000.*quedan \$3\.000/);
		expect(
			paid.getByText(`El monto no alcanza para: Almacén, ${formatExpenseDate(later.expenseDate)}.`),
		).toBeVisible();
	});

	it("keeps the number of a repeated purchase when the one before it leaves the review and the list", async () => {
		const user = userEvent.setup();
		const left = repeated.slice(1);
		mocks.previewTransfer.mockResolvedValueOnce(Ok(review(7_000, allocate(repeated, 7_000))));
		mocks.recordTransfer
			.mockResolvedValueOnce(Err({ message: "Sin respuesta." }))
			.mockResolvedValueOnce(
				Err({ message: "Cambió la deuda.", review: review(7_000, allocate(left, 7_000)) }),
			);
		const page = renderPage(transferForm(repeated));
		await fill(user, "7000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(submit());
		await confirmWithKeyboard(user, "Registrar $7.000");
		expect(await screen.findByText("Sin respuesta.")).toBeVisible();
		// The page already lists only what is still owed.
		page.navigate(transferForm(left));
		await user.click(screen.getByRole("button", { name: "Reintentar registro" }));
		const paid = within(await screen.findByRole("region", { name: /Paga estos gastos/ }));
		expect(paid.getAllByRole("listitem")[0]).toHaveTextContent(/compra 2 .*Antes \$2\.000/);
		expect(paid.getByText(`Ya no paga: ${repeatedLabel(1)}.`)).toBeVisible();

		await user.click(screen.getByRole("button", { name: "Volver a editar" }));
		await user.click(screen.getByRole("radio", { name: /Elegir los gastos/ }));
		expect(screen.getByRole("checkbox", { name: /compra 2/ })).toBeVisible();
		expect(screen.queryByRole("checkbox", { name: /compra 1/ })).not.toBeInTheDocument();
	});

	it("says that an amount above the whole debt cannot be covered, instead of asking for more expenses", async () => {
		const user = userEvent.setup();
		renderPage(form);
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
		const page = renderPage(form);
		await fill(user, "15000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(submit());
		// A second click at the same position as the review button must not record money.
		await user.click(await screen.findByRole("button", { name: "Registrar $15.000" }));
		expect(mocks.recordTransfer).not.toHaveBeenCalled();
		await confirmWithKeyboard(user);
		expect(await screen.findByText("Se cortó la conexión.")).toBeVisible();
		page.navigate(form);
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
		page.navigate(form);
		expect(amountField()).toHaveValue("");
	});

	it.each([false, true])(
		"keeps only a genuinely unanswered transfer after a proof refusal (earlier attempt: %s)",
		async (earlier) => {
			const user = userEvent.setup();
			const view = renderPage(form);
			await fill(user, earlier ? "10000" : "15000");
			await user.click(screen.getByRole("button", { name: "Hoy" }));
			if (earlier) {
				mocks.recordTransfer.mockResolvedValueOnce(Err({ message: "Sin respuesta." }));
				await user.click(submit());
				await confirmWithKeyboard(user, "Registrar $10.000");
				expect(await screen.findByText("Sin respuesta.")).toBeVisible();
				view.navigate(form);
				await fill(user, "15000");
			}
			const file = new File(["damaged"], "pago.png", { type: "image/png" });
			await user.upload(screen.getByLabelText("Comprobante (opcional)"), file);
			await user.click(submit());
			const message = "El archivo no es una imagen válida.";
			mocks.recordTransfer.mockResolvedValueOnce(
				Err({ httpStatus: 400, errors: { proof: [message] }, message }),
			);
			await confirmWithKeyboard(user);
			expect(await screen.findByRole("alert")).toHaveTextContent(message);
			expect(amountField()).toHaveValue("15000");
			view.navigate(form);
			expect(amountField()).toHaveValue("15000");
			expect(screen.queryByText("pago.png")).not.toBeInTheDocument();
			if (earlier) {
				expect(screen.getByText(/No supimos si tu último intento/)).toHaveTextContent("$10.000");
			} else {
				expect(
					screen.queryByRole("button", { name: "Reintentar registro" }),
				).not.toBeInTheDocument();
			}
		},
	);

	it.each([6_000, 0])(
		"can retry the exact confirmed request when only %i remains",
		async (remaining) => {
			const user = userEvent.setup();
			const proof = new File([PNG_BYTES], "pago.png", { type: "image/png" });
			const gas = expense("Gas", 5_000, "2026-06-25");
			const water = expense("Agua", remaining + 2_000, "2026-07-05");
			const page = renderPage(transferForm([water, gas]));
			await fill(user, "7.000");
			await user.type(screen.getByLabelText("Fecha de la transferencia"), "2026-07-10");
			await user.click(screen.getByRole("radio", { name: /Elegir los gastos/ }));
			for (const name of [/Gas/, /Agua/]) await user.click(screen.getByRole("checkbox", { name }));
			await user.upload(screen.getByLabelText("Comprobante (opcional)"), proof);
			await user.click(submit());
			mocks.recordTransfer.mockResolvedValueOnce(Err({ message: "Sin respuesta." }));
			await confirmWithKeyboard(user, "Registrar $7.000");
			expect(await screen.findByText("Sin respuesta.")).toBeVisible();
			page.navigate(<UnansweredTransfers />);
			expect(screen.getByRole("link", { name: /Revisar \$7.000 a Camila/ })).toHaveAttribute(
				"href",
				"/transfers/new?to=camila",
			);
			page.navigate(transferForm(remaining ? [{ ...water, remainingMinor: remaining }] : []));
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
			page.navigate(transferForm([]));
			expect(screen.getByText("No le debes nada a Camila")).toBeVisible();
		},
	);

	it.each(["recorded", "not recorded"])(
		"finds out that an attempt was %s after a debt in another currency appeared",
		async (outcome) => {
			const user = userEvent.setup();
			const page = renderPage(form);
			await fill(user, "15000");
			await user.click(screen.getByRole("button", { name: "Hoy" }));
			await user.click(submit());
			mocks.recordTransfer.mockResolvedValueOnce(Err({ message: "Sin respuesta." }));
			await confirmWithKeyboard(user);
			expect(await screen.findByText("Sin respuesta.")).toBeVisible();
			page.navigate(blockedForm);
			expect(screen.getByRole("alert")).toHaveTextContent("Hay gastos en otra moneda");
			expect(screen.getByRole("status")).toHaveTextContent("Transferiste $15.000 a Camila");
			// Nothing here can change the request or start another one.
			expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
			expect(
				screen.queryByRole("button", { name: "Revisar transferencia" }),
			).not.toBeInTheDocument();

			const retry = screen.getByRole("button", { name: "Reintentar registro" });
			mocks.recordTransfer.mockResolvedValueOnce(Err({ message: "Sigue sin respuesta." }));
			await user.click(retry);
			expect(await screen.findByText("Sigue sin respuesta.")).toBeVisible();
			mocks.recordTransfer.mockResolvedValueOnce(
				outcome === "recorded"
					? Ok({ payment: { id: "paid" }, replayed: true })
					: Err(UNSUPPORTED_PAYMENT_CURRENCY),
			);
			await user.click(retry);
			const [[input], ...retries] = mocks.recordTransfer.mock.calls;
			expect(retries.map(([retried]) => retried)).toEqual([input, input]);
			if (outcome === "recorded") {
				expect(mocks.router.replace).toHaveBeenCalledWith("/transfers/paid?aviso=ya-registrada");
				return;
			}
			expect(await screen.findByRole("alert")).toHaveTextContent(
				"No registramos esta transferencia.",
			);
			expect(retry).not.toBeInTheDocument();
			// Once the other currency is gone, what the person wrote is there to review again.
			page.navigate(form);
			expect(amountField()).toHaveValue("15000");
			expect(screen.getByText(/Todavía no está registrado/)).toBeVisible();
		},
	);

	it("withdraws an open review when the page finds a debt in another currency", async () => {
		const user = userEvent.setup();
		const page = renderPage(form);
		await fill(user, "15000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(submit());
		expect(await screen.findByRole("button", { name: "Registrar $15.000" })).toBeVisible();
		page.refresh(blockedForm);
		expect(screen.getByRole("alert")).toHaveTextContent("Hay gastos en otra moneda");
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});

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
		renderPage(form);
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
			const page = renderPage(form);
			await fill(user, "15000");
			await user.click(screen.getByRole("button", { name: "Hoy" }));
			await user.click(submit());
			await confirmWithKeyboard(user);
			page.navigate(form);
			await user.click(screen.getByRole("button", { name: "Empezar de nuevo" }));
			await fill(user, "9000");
			await act(async () =>
				reply.resolve(
					answer === "recorded"
						? Ok({ payment: { id: "transfer-1" }, replayed: false })
						: Err({ message: "Cambió la deuda.", code: "INSUFFICIENT_BALANCE" }),
				),
			);
			page.navigate(form);
			expect(amountField()).toHaveValue("9000");
			expect(mocks.router.replace).not.toHaveBeenCalled();
		},
	);

	it("waits for a pasted proof before reviewing a transfer", async () => {
		const user = userEvent.setup();
		renderPage(form);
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
		renderPage(form);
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
		await reviewApplication(user, repeated);
		mocks.applyTransfer.mockResolvedValueOnce(Err({ code: "TRANSFER_CHANGED" }));
		mocks.previewApplication.mockResolvedValueOnce(
			Ok({
				amountMinor: 2_000,
				confirmationToken: "new",
				lines: allocate(repeated.slice(1), 2_000),
				unappliedAfterMinor: 1_000,
			}),
		);
		await confirmWithKeyboard(user, "Aplicar $3.000");
		expect(await screen.findByRole("alert")).toHaveTextContent("Cambió el reparto");
		expect(screen.getByRole("listitem")).toHaveTextContent(/compra 2 /);
		expect(screen.getByText(`Ya no paga: ${repeatedLabel(1)}.`)).toBeVisible();
		expect(mocks.router.refresh).not.toHaveBeenCalled();
		expect(mocks.applyTransfer).toHaveBeenCalledTimes(1);
		mocks.applyTransfer.mockResolvedValueOnce(Ok({ transfer: { id: "paid" } }));
		await confirmWithKeyboard(user, "Aplicar $2.000");
		expect(mocks.applyTransfer).toHaveBeenLastCalledWith("paid", { confirmationToken: "new" });
		expect(mocks.router.replace).toHaveBeenCalledWith("/transfers/paid?aviso=aplicada");
	});

	it("does not announce a new application when a retry finds an earlier one", async () => {
		const user = userEvent.setup();
		await reviewApplication(user);
		mocks.applyTransfer.mockResolvedValueOnce(Err({ message: "Sin respuesta." }));
		await confirmWithKeyboard(user, "Aplicar $3.000");
		expect(await screen.findByText(/Sin respuesta\./)).toBeVisible();
		mocks.applyTransfer.mockResolvedValueOnce(Ok({ replayed: true, transfer: { id: "paid" } }));
		await confirmWithKeyboard(user, "Aplicar $3.000");
		expect(mocks.router.replace.mock.calls).toEqual([["/transfers/paid?aviso=ya-aplicada"]]);
	});

	it("replaces a pending attempt with a link when registration finishes on the recipient picker", async () => {
		const user = userEvent.setup();
		const reply = Promise.withResolvers<unknown>();
		mocks.recordTransfer.mockReturnValueOnce(reply.promise);
		const page = renderPage(form);
		await fill(user, "15000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		await user.click(submit());
		await confirmWithKeyboard(user);
		page.navigate(<UnansweredTransfers />);
		expect(screen.getByRole("link", { name: /Revisar/ })).toBeVisible();
		await act(async () => reply.resolve(Ok({ payment: { id: "late" }, replayed: false })));
		expect(screen.queryByText(/registros sin confirmar/)).not.toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent("$15.000");
		expect(screen.getByRole("link", { name: /Camila/ })).toHaveAttribute("href", "/transfers/late");
		expect(mocks.router.replace).not.toHaveBeenCalled();
	});

	it.each(["in the form", "on the picker"])(
		"explains a conflict received %s until a distinct transfer is started",
		async (location) => {
			const user = userEvent.setup();
			const page = renderPage(form);
			await fill(user, "10000");
			await user.click(screen.getByRole("button", { name: "Hoy" }));
			mocks.recordTransfer.mockResolvedValueOnce(Err({ message: "Sin respuesta." }));
			await user.click(submit());
			await confirmWithKeyboard(user, "Registrar $10.000");
			expect(await screen.findByText("Sin respuesta.")).toBeVisible();
			page.navigate(form);
			await fill(user, "15000");
			const reply = Promise.withResolvers<unknown>();
			mocks.recordTransfer.mockReturnValueOnce(reply.promise);
			await user.click(submit());
			await confirmWithKeyboard(user);
			if (location === "on the picker") page.navigate(<UnansweredTransfers />);
			const message = "La transferencia se registró con otros datos.";
			await act(async () =>
				reply.resolve(Err({ code: "TRANSFER_CONFLICT", message, transferId: "original" })),
			);
			const link = { name: "Ver la transferencia registrada" };
			if (location === "in the form") {
				expect(screen.getByRole("link", link)).toHaveAttribute("href", "/transfers/original");
				page.navigate(<UnansweredTransfers />);
			}
			expect(screen.getByRole("status")).toHaveTextContent(message);
			expect(screen.getByRole("link", { name: /Camila/ })).toHaveAttribute(
				"href",
				"/transfers/original",
			);
			expect(screen.queryByText(/registros sin confirmar/)).not.toBeInTheDocument();
			page.navigate(form);
			expect(screen.getByRole("alert")).toHaveTextContent(message);
			expect(screen.getByRole("link", link)).toHaveAttribute("href", "/transfers/original");
			expect(screen.queryByRole("button", { name: "Reintentar registro" })).not.toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: "Registrar otra distinta" }));
			expect(amountField()).toHaveValue("");
			expect(mocks.recordTransfer).toHaveBeenCalledTimes(2);
			expect(mocks.recordTransfer.mock.calls[1][0].idempotencyKey).toBe(
				mocks.recordTransfer.mock.calls[0][0].idempotencyKey,
			);
		},
	);

	it.each([
		["alvaro", "playa"],
		["sofia", "casa"],
	])("does not expose another session’s draft to %s in %s", async (account, household) => {
		const user = userEvent.setup();
		const page = render(signedInPage(form));
		await fill(user, "15000");
		await user.click(screen.getByRole("button", { name: "Hoy" }));
		const proof = new File([PNG_BYTES], "privado.png", { type: "image/png" });
		await user.upload(screen.getByLabelText("Comprobante (opcional)"), proof);
		await user.click(submit());
		mocks.recordTransfer.mockResolvedValueOnce(Err({ message: "Sin respuesta." }));
		await confirmWithKeyboard(user);
		expect(await screen.findByText("Sin respuesta.")).toBeVisible();

		page.rerender(
			signedInPage(household === "playa" ? <UnansweredTransfers /> : form, account, household),
		);
		expect(screen.queryByRole("link", { name: /Camila/ })).not.toBeInTheDocument();
		page.rerender(signedInPage(form, account, household));
		expect(amountField()).toHaveValue("");
		expect(screen.getByLabelText("Fecha de la transferencia")).toHaveValue("");
		expect(screen.queryByText(/privado.png/)).not.toBeInTheDocument();
		page.rerender(signedInPage(form));
		expect(amountField()).toHaveValue("");
	});
});
