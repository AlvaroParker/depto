// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BillsInbox } from "@/components/household/bills-inbox";
import type { BillCandidates, BillInbox, MonthlyBill } from "@/lib/types/household-bills";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const bill: MonthlyBill = {
	month: "2026-12",
	ruleId: "agua",
	revision: "r1",
	label: "Agua",
	responsibleId: "camila-2",
	allocation: { splitMode: "equal", participantIds: ["camila-1", "camila-2"] },
	expectedAmountMinor: 20_000,
	criteria: { expenseName: "Agua" },
	dueDate: "2026-12-20",
	actualAmountMinor: 18_000,
	invoice: null,
	paidOn: null,
	proposal: { basis: null, amountMinor: null, participantIds: [], shares: [], problem: null },
	departures: [],
	draft: null,
	charge: null,
	expense: null,
	deletedExpenseId: null,
};

function inbox(bills = [bill]): BillInbox {
	return {
		month: "2026-12",
		bills,
		rules: [
			{
				id: "agua",
				label: "Agua",
				updatedAt: "2026-12-01T00:00:00Z",
				startMonth: "2026-01",
				intervalMonths: 1,
				enabled: true,
				participantIds: ["camila-1", "camila-2"],
				responsibleId: "camila-2",
				expenseName: "Agua",
			},
		],
		divisions: {},
		participants: [
			{ id: "camila-1", name: "Camila", active: true },
			{ id: "camila-2", name: "camila", active: true },
			{ id: "bea", name: "Bea", active: false },
		],
	};
}

const props = { today: "2026-12-23", viewerId: "camila-1", settings: null, observations: null };

function json(status: number, body: unknown) {
	return new Response(status === 204 ? null : JSON.stringify(body), {
		headers: { "content-type": "application/json" },
		status,
	});
}

function candidates(page: number, more: boolean): BillCandidates {
	return {
		more,
		expenses: [
			{
				id: "gasto-" + page,
				name: "Agua página " + page,
				expenseDate: "2026-12-05",
				amountMinor: 18_000,
				currency: "CLP",
				payer: "Camila",
				payerId: "camila-1",
				version: 1,
				suggested: false,
				linked: false,
			},
		],
	};
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
	fetchMock.mockReset();
	router.refresh.mockReset();
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

async function openBill() {
	await userEvent.click(screen.getByRole("button", { name: /Agua/ }));
	return screen.getByRole("dialog", { name: "Detalle de la cuenta" });
}

describe("bills inbox", () => {
	it("tells namesakes apart in the list and the detail", async () => {
		render(<BillsInbox inbox={inbox()} {...props} />);
		expect(screen.getByRole("button", { name: /Agua/ })).toHaveTextContent("camila (2)");
		const dialog = await openBill();
		expect(within(dialog).getByText("Responsable · camila (2)")).toBeInTheDocument();
	});

	it("keeps an open bill on its revision when the page refreshes", async () => {
		const { rerender } = render(<BillsInbox inbox={inbox()} {...props} />);
		const dialog = await openBill();
		await userEvent.click(within(dialog).getByText("Corregir boleta"));
		const amount = within(dialog).getByLabelText("Monto de la boleta en CLP");
		await userEvent.clear(amount);
		await userEvent.type(amount, "17000");

		rerender(
			<BillsInbox
				inbox={inbox([{ ...bill, revision: "r2", actualAmountMinor: 24_000 }])}
				{...props}
			/>,
		);
		expect(await within(dialog).findByText(/Alguien cambió esta cuenta/)).toBeInTheDocument();
		await userEvent.click(within(dialog).getByRole("button", { name: "Guardar boleta" }));
		expect(fetchMock).not.toHaveBeenCalled();
		const recover = within(dialog).getByRole("button", { name: "Ver la versión actual" });
		expect(recover).toHaveFocus();

		await userEvent.click(recover);
		expect(within(dialog).getByRole("heading", { name: "Agua" })).toHaveFocus();
		expect(within(dialog).getByText("Boleta recibida · $24.000")).toBeInTheDocument();
		await userEvent.click(within(dialog).getByText("Corregir boleta"));
		expect(within(dialog).getByLabelText("Monto de la boleta en CLP")).toHaveValue(24_000);

		fetchMock.mockResolvedValueOnce(json(204, null));
		await userEvent.click(within(dialog).getByRole("button", { name: "Guardar boleta" }));
		const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
		expect(body).toMatchObject({ revision: "r2", actualAmountMinor: 24_000 });
	});

	it("asks for the current version after a conflicting save", async () => {
		render(<BillsInbox inbox={inbox()} {...props} />);
		const dialog = await openBill();
		fetchMock.mockResolvedValueOnce(json(409, { message: "Los datos cambiaron." }));
		await userEvent.click(within(dialog).getByText("Marcar pago al proveedor"));
		await userEvent.click(within(dialog).getByRole("button", { name: "Guardar pago" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Los datos cambiaron.");
		expect(router.refresh).toHaveBeenCalledOnce();
	});

	it("keeps candidate pages navigable by keyboard while loading and after a failure", async () => {
		render(<BillsInbox inbox={inbox()} {...props} />);
		const dialog = await openBill();
		let resolveSecond!: (response: Response) => void;
		fetchMock
			.mockResolvedValueOnce(json(200, candidates(1, true)))
			.mockReturnValueOnce(new Promise((resolve) => (resolveSecond = resolve)))
			.mockResolvedValueOnce(json(500, { message: "No pudimos buscar gastos." }))
			.mockResolvedValueOnce(json(200, candidates(3, false)));
		await userEvent.click(within(dialog).getByText("Buscar gasto ya registrado"));
		await within(dialog).findByText("Agua página 1 · $18.000");

		const next = within(dialog).getByRole("button", { name: "Siguiente" });
		next.focus();
		await userEvent.keyboard("{Enter}");
		expect(within(dialog).getByText("Buscando gastos…")).toBeInTheDocument();
		expect(next).toHaveFocus();
		expect(within(dialog).getByRole("button", { name: "Anterior" })).toBeInTheDocument();
		expect(within(dialog).queryByRole("button", { name: "Vincular gasto" })).toBeNull();

		resolveSecond(json(200, candidates(2, true)));
		await within(dialog).findByText("Agua página 2 · $18.000");
		expect(next).toHaveFocus();

		await userEvent.keyboard("{Enter}");
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("No pudimos buscar gastos.");
		expect(next).toHaveFocus();
		expect(next).toHaveAttribute("aria-disabled", "true");
		expect(within(dialog).getByRole("button", { name: "Anterior" })).toHaveAttribute(
			"aria-disabled",
			"false",
		);

		within(dialog).getByRole("button", { name: "Reintentar" }).focus();
		await userEvent.keyboard("{Enter}");
		await within(dialog).findByText("Agua página 3 · $18.000");
		expect(within(dialog).getByText("Página 3")).toHaveFocus();
		expect(next).toHaveAttribute("aria-disabled", "true");
		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
		expect(String(fetchMock.mock.calls[3][0])).toContain("page=3");
	});

	it.each([true, false])("keeps focus returning from the last page (empty: %s)", async (empty) => {
		render(<BillsInbox inbox={inbox()} {...props} />);
		const dialog = await openBill();
		let finish!: (response: Response) => void;
		fetchMock
			.mockResolvedValueOnce(json(200, candidates(1, true)))
			.mockResolvedValueOnce(
				json(200, empty ? { expenses: [], more: false } : candidates(2, false)),
			)
			.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
		await userEvent.click(within(dialog).getByText("Buscar gasto ya registrado"));
		await userEvent.click(await within(dialog).findByRole("button", { name: "Siguiente" }));
		await within(dialog).findByText(empty ? "No quedan gastos en esta página." : "Página 2");
		const back = within(dialog).getByRole("button", { name: "Anterior" });
		back.focus();
		await userEvent.keyboard("{Enter}");
		expect(within(dialog).getByText("Buscando gastos…")).toBeInTheDocument();
		expect(back).toHaveFocus();
		// Even if the list has shrunk, the pressed button keeps focus.
		finish(json(200, candidates(1, !empty)));
		await within(dialog).findByText("Agua página 1 · $18.000");
		expect(back).toHaveFocus();
		expect(back).toHaveAttribute("aria-disabled", "true");
	});

	it("keeps a rule edit on its version and names namesakes", async () => {
		const settings = { providers: [], kinds: [] };
		const { rerender } = render(<BillsInbox inbox={inbox()} {...props} settings={settings} />);
		await userEvent.click(screen.getByRole("button", { name: "Reglas" }));
		await userEvent.click(screen.getByRole("button", { name: "Editar Agua" }));
		const dialog = screen.getByRole("dialog", { name: "Editar regla" });
		const responsible = within(dialog).getByLabelText("Responsable");
		expect(
			within(responsible)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual(["Sin asignar", "Camila (1)", "camila (2)"]);
		await userEvent.type(within(dialog).getByLabelText("Nombre de la cuenta"), " potable");

		const next = inbox();
		next.rules[0] = { ...next.rules[0], label: "Agua Andina", updatedAt: "2026-12-02T00:00:00Z" };
		rerender(<BillsInbox inbox={next} {...props} settings={settings} />);
		expect(within(dialog).getByText(/Alguien cambió esta regla/)).toBeInTheDocument();
		await userEvent.click(within(dialog).getByRole("button", { name: "Guardar regla" }));
		expect(fetchMock).not.toHaveBeenCalled();
		const recover = within(dialog).getByRole("button", { name: "Ver la versión actual" });
		expect(recover).toHaveFocus();
		await userEvent.click(recover);
		const label = within(dialog).getByLabelText("Nombre de la cuenta");
		expect(label).toHaveValue("Agua Andina");
		expect(label).toHaveFocus();

		fetchMock.mockResolvedValueOnce(json(204, null));
		await userEvent.click(within(dialog).getByRole("button", { name: "Guardar regla" }));
		const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
		expect(body).toMatchObject({ label: "Agua Andina", updatedAt: "2026-12-02T00:00:00Z" });
	});
});
