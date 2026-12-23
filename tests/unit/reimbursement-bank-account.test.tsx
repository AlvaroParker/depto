// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { ReimbursementList } from "@/components/expenses/reimbursement-list";
import type { ExpenseShare } from "@/lib/types/expense";

function reimbursement(share: Partial<ExpenseShare> = {}, unappliedMinor = 0) {
	return (
		<ReimbursementList
			amountMinor={10_000}
			currency="CLP"
			currentUser={{ participantId: "participant_camila" }}
			expenseId="expense"
			previousProofs={[]}
			initialShares={[
				{
					id: "share_camila",
					markedByUserId: null,
					paidAt: null,
					paidToParticipantId: "participant_alvaro",
					participant: {
						id: "participant_camila",
						name: "Camila",
						slug: "camila",
						sortOrder: 2,
					},
					paymentProof: null,
					shareAmountMinor: 5_000,
					status: "pending",
					...share,
				},
			]}
			payeeBankTransferDetails={{
				accountNumber: "998877",
				accountType: "Cuenta Corriente",
				bankName: "Banco de Chile",
				email: "alvaro@example.com",
				name: "Alvaro",
				participantId: "participant_alvaro",
				rut: "18.972.631-7",
			}}
			payeeName="Alvaro"
			splitMode="equal"
			unapplied={unappliedMinor ? { amountMinor: unappliedMinor, transferIds: ["transfer"] } : null}
		/>
	);
}

describe("reimbursement actions", () => {
	beforeEach(() => vi.restoreAllMocks());
	afterEach(cleanup);

	it("closes a payment review if the amount still owed changes", async () => {
		const user = userEvent.setup();
		const { rerender } = render(reimbursement({ remainingMinor: 5_000 }));
		await user.click(screen.getByRole("button", { name: "Marcar pagado: Camila" }));
		expect(screen.getByRole("dialog")).toBeVisible();
		rerender(reimbursement({ reimbursedMinor: 1_000, remainingMinor: 4_000 }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("Cambió la división");
	});

	it("stops a new payment if a background refresh finds money that could pay the share", async () => {
		const user = userEvent.setup();
		const share = {
			remainingMinor: 5_000,
			paymentEffect: {
				kind: "record" as const,
				amountMinor: 5_000,
				revision: 0,
				requiresReview: false,
			},
		};
		const { rerender } = render(reimbursement(share));
		await user.click(screen.getByRole("button", { name: "Marcar pagado: Camila" }));
		rerender(reimbursement(share));
		expect(screen.getByRole("dialog")).toBeVisible();
		rerender(reimbursement(share, 3_000));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("pagos anteriores");
	});

	it("keeps the proof dialog only while it still refers to the same payment", async () => {
		const user = userEvent.setup();
		const payment = (paidAt: string) =>
			reimbursement({ status: "paid", remainingMinor: 0, settledMinor: 3_000, paidAt });
		const { rerender } = render(payment("2026-12-01T10:00:00Z"));
		await user.click(screen.getByRole("button", { name: "Agregar comprobante: Camila" }));
		expect(screen.getByRole("dialog")).toHaveTextContent(
			"$2.000 pagados a Alvaro y $3.000 por acuerdo",
		);
		rerender(payment("2026-12-01T10:00:00Z"));
		expect(screen.getByRole("dialog")).toBeVisible();
		rerender(payment("2026-12-01T10:03:00Z"));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("Cambió el pago");
	});

	it("does not let a reopening confirmation carry over to a replacement proof with the same name", async () => {
		const user = userEvent.setup();
		const payment = (uploadedAt: string) =>
			reimbursement({
				status: "paid",
				paidAt: "2026-12-01T10:00:00Z",
				paymentProof: {
					contentType: "image/png",
					filename: "transferencia.png",
					sizeBytes: 500,
					uploadedAt,
					uploadedByUserId: "camila",
				},
			});
		const { rerender } = render(payment("2026-12-01T10:00:00Z"));
		await user.click(screen.getByRole("button", { name: "Marcar pendiente: Camila" }));
		const dialog = screen.getByRole("dialog", { name: "Marcar como pendiente" });
		vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("offline"));
		within(dialog).getByRole("button", { name: "Dejar pendiente" }).focus();
		await user.keyboard("{Enter}");
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Revisa tu conexión");
		rerender(payment("2026-12-01T10:03:00Z"));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("Cambió el comprobante");
	});

	it("copies the expense payer rather than the participant whose share is marked", async () => {
		const user = userEvent.setup();
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
		render(reimbursement());

		await user.click(screen.getByRole("button", { name: "Marcar pagado: Camila" }));
		await user.click(screen.getByRole("button", { name: "Copiar datos bancarios" }));

		expect(writeText).toHaveBeenCalledWith(
			"Alvaro\n18.972.631-7\nCuenta Corriente\n998877\nBanco de Chile\nalvaro@example.com",
		);
	});
});
