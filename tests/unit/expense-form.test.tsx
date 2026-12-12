// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpenseForm } from "@/components/expenses/expense-form";
import type { ExpenseDetail } from "@/lib/types/expense";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { Participant } from "@/lib/types/participant";

vi.mock("next/navigation", () => ({
	useRouter: () => ({ back: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
}));

const participants: Participant[] = [
	{ id: "participant_alvaro", name: "Alvaro", slug: "alvaro", sortOrder: 1 },
	{ id: "participant_camila", name: "Camila", slug: "camila", sortOrder: 2 },
	{ id: "participant_trinidad", name: "Trinidad", slug: "trinidad", sortOrder: 3 },
];
const expenseKinds: ExpenseKind[] = [
	{ iconKey: "other", id: "kind-other", name: "Otro", sortOrder: 1 },
];

function renderForm(
	expense?: ExpenseDetail,
	payers?: Participant[],
	availableParticipants = participants,
) {
	return render(
		<ExpenseForm
			defaultDate="2026-08-31"
			expense={expense}
			expenseKinds={expenseKinds}
			participants={availableParticipants}
			payers={payers}
		/>,
	);
}

function share(participant: Participant, amount: number) {
	return {
		id: `share-${participant.id}`,
		markedByUserId: null,
		paidAt: null,
		paidToParticipantId: "participant_alvaro",
		participant,
		paymentProof: null,
		shareAmountMinor: amount,
		status: "pending" as const,
	};
}

describe("expense form amounts", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	const total = () => screen.getByLabelText("Monto (CLP)");
	const part = (name: string) => screen.getByLabelText(`Monto de ${name}`);

	/** Alvaro paid and shares with Camila. */
	async function startSplit() {
		const user = userEvent.setup();
		renderForm();
		await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), "participant_alvaro");
		const recipients = screen.getByRole("group", { name: "¿Entre quiénes se divide?" });
		await user.click(within(recipients).getByRole("checkbox", { name: "Trinidad" }));
		return user;
	}

	// The total is unreadable after each of these prefixes until the last digit arrives.
	it.each([
		["before the total", "", "30.000"],
		["halfway through the total", "30.", "000"],
		["over a pasted total that needs correcting", "30.000,00", "{Backspace>3/}"],
	])("splits the whole total when the mode is chosen %s", async (_moment, before, after) => {
		for (const mode of [/Cuenta abierta/, /Montos específicos/]) {
			const user = await startSplit();
			if (before) await user.type(total(), before);
			await user.click(screen.getByRole("radio", { name: mode }));
			await user.type(total(), after);
			expect(total()).toHaveValue("30.000");
			expect(part("Camila")).toHaveValue("15000");
			expect(part("Alvaro")).toHaveValue("15000");
			cleanup();
		}
	});

	it("never replaces an amount someone wrote, even an unreadable one", async () => {
		const user = await startSplit();
		await user.type(total(), "10.000");
		await user.click(screen.getByRole("radio", { name: /Cuenta abierta/ }));
		// The same amount the split had already worked out.
		await user.clear(part("Camila"));
		await user.type(part("Camila"), "5.000");
		await user.clear(total());
		await user.type(total(), "30.000");
		expect(part("Camila")).toHaveValue("5.000");
		expect(part("Alvaro")).toHaveValue("25000");

		await user.type(part("Camila"), ",5");
		await user.type(total(), "0");
		expect(part("Camila")).toHaveValue("5.000,5");
	});

	it("asks to fix a paid mark that a lower total leaves at $0", async () => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		const user = await startSplit();
		await user.type(screen.getByLabelText("Nombre del gasto"), "Pan");
		await user.type(total(), "2");
		const paid = screen.getByRole("group", { name: "¿Quién ya pagó su parte?" });
		await user.click(within(paid).getByRole("checkbox", { name: /Camila/ }));
		await user.clear(total());
		await user.type(total(), "1");
		expect(screen.getByText(/^Camila tiene \$0 en esta división/)).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		expect(within(paid).getByRole("checkbox", { name: /Camila/ })).toHaveFocus();
		expect(fetcher).not.toHaveBeenCalled();
	});
});

describe("expense form payer and share recipients", () => {
	afterEach(cleanup);

	it("keeps an equal-split payer outside the recipients and auto-adds them for an open split", () => {
		renderForm();
		const payer = screen.getByLabelText("¿Quién pagó?");
		const recipients = screen.getByRole("group", { name: "¿Entre quiénes se divide?" });
		const alvaroRecipient = within(recipients).getByRole("checkbox", { name: "Alvaro" });

		fireEvent.change(payer, { target: { value: "participant_alvaro" } });
		fireEvent.click(alvaroRecipient);
		expect(alvaroRecipient).not.toBeChecked();
		expect(payer).toHaveValue("participant_alvaro");

		fireEvent.click(screen.getByRole("radio", { name: /Cuenta abierta/ }));
		expect(alvaroRecipient).toBeChecked();
		expect(alvaroRecipient).toBeDisabled();
	});

	it("preserves an inactive current external payer without offering inactive former recipients", () => {
		const expense: ExpenseDetail = {
			amountMinor: 10_000,
			createdAt: "2026-08-31T12:00:00.000Z",
			createdByUserId: "user_admin",
			currency: "CLP",
			description: null,
			expenseDate: "2026-08-31",
			hasReceipt: false,
			id: "expense-external-payer",
			kind: expenseKinds[0],
			name: "Compra histórica",
			payer: participants[0],
			receiptContentType: null,
			receiptFilename: null,
			receiptSizeBytes: null,
			shares: [share(participants[1], 5_000), share(participants[2], 5_000)],
			splitMode: "equal",
			updatedAt: "2026-08-31T12:00:00.000Z",
		};
		renderForm(expense, [participants[0], participants[2]], participants.slice(1));

		const payer = screen.getByLabelText("¿Quién pagó?");
		expect(payer).toHaveValue("participant_alvaro");
		expect(within(payer).getByRole("option", { name: "Alvaro" })).toBeInTheDocument();
		expect(within(payer).queryByRole("option", { name: "Camila" })).not.toBeInTheDocument();
		expect(screen.getByRole("radio", { name: /Cuenta abierta/ })).toBeDisabled();
		expect(screen.getByText(/elige primero a una persona activa/)).toBeInTheDocument();
		const recipients = screen.getByRole("group", { name: "¿Entre quiénes se divide?" });
		expect(within(recipients).queryByRole("checkbox", { name: "Alvaro" })).not.toBeInTheDocument();
		expect(within(recipients).getByRole("checkbox", { name: "Camila" })).toBeChecked();
	});
});
