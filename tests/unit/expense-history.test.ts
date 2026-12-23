import { expect, it } from "vitest";
import { buildHistoryEntries } from "@/lib/util/expense-history";

const names = {
	actors: new Map(),
	kinds: new Map(),
	participants: new Map([
		["ana", "Ana"],
		["beto", "Beto"],
	]),
	shares: new Map(),
	transfers: new Map([["payment", { debtorId: "ana", creditorId: "beto" }]]),
};

it("shows the exact debt change for an offset and its reversal, apart from a simultaneous payment", () => {
	const event = (
		eventId: number,
		action: string,
		before: Record<string, unknown> | null,
		after: Record<string, unknown>,
	) => ({
		eventId,
		action,
		before,
		after,
		at: "2026-12-01T12:00:00Z",
		actorName: "Ana",
		actorUserId: "ana",
	});
	const share = {
		shareId: "gas",
		participantId: "ana",
		paidToParticipantId: "beto",
		shareAmountMinor: 5000,
	};
	const pending = { ...share, status: "pending", remainingMinor: 3000, reimbursedMinor: 2000 };
	const covered = { ...share, status: "paid", remainingMinor: 0, reimbursedMinor: 5000 };
	const line = {
		settlementId: "offset",
		shareId: "gas",
		debtorId: "ana",
		creditorId: "beto",
		amountMinor: 3000,
	};
	const entries = buildHistoryEntries(
		[
			event(6, "settlement_reversed", null, { ...line, shareEventId: 5, reversalId: "undo" }),
			event(5, "share_updated", covered, { ...pending, settlementId: "offset", reversed: true }),
			event(4, "settlement_applied", null, { ...line, shareEventId: 3, owedMinor: 3000 }),
			event(3, "share_updated", pending, { ...covered, settlementId: "offset" }),
			event(2, "share_updated", { ...pending, remainingMinor: 5000, reimbursedMinor: 0 }, pending),
			event(1, "reimbursement_recorded", null, {
				reimbursementId: "payment",
				shareId: "gas",
				amountMinor: 2000,
			}),
		],
		names,
		"CLP",
	);
	expect(entries).toMatchObject([
		{ title: "Compensación deshecha", note: "La deuda aumentó en $3.000. No hubo transferencia." },
		{ title: "Compensación aplicada", note: "La deuda bajó en $3.000. No hubo transferencia." },
		{ title: "Pago aplicado" },
	]);
	const label = "Deuda de Ana con Beto";
	expect(entries[0].changes).toEqual([{ label, before: "$0", after: "$3.000" }]);
	expect(entries[1].changes).toEqual([{ label, before: "$3.000", after: "$0" }]);
	expect(entries[2].changes).toContainEqual({
		label: "Pago de Ana a Beto",
		before: null,
		after: "$2.000",
	});
});

it("describes added and removed receipt lines without inventing missing historical prices", () => {
	const event = {
		action: "item_updated",
		at: "2026-12-01T12:00:00.000Z",
		actorName: null,
		actorUserId: null,
	};
	const [entry] = buildHistoryEntries(
		[
			{
				...event,
				eventId: 2,
				before: null,
				after: {
					label: "Despacho",
					type: "charge",
					originalAmountMinor: 1200,
					lineDiscountMinor: 200,
					netAmountMinor: 1000,
					discountMinor: 0,
					finalAmountMinor: 1000,
					participantIds: ["ana"],
					shareAllocations: [{ participantId: "ana", shareAmountMinor: 1000 }],
				},
			},
			{
				...event,
				eventId: 1,
				after: null,
				before: {
					label: "Pan",
					netAmountMinor: 1100,
					discountMinor: 100,
					finalAmountMinor: 1000,
					shareAllocations: [{ participantId: "beto", shareAmountMinor: 1000 }],
				},
			},
		],
		names,
		"CLP",
	);
	const [removed, added] = entry.items;
	expect(removed.after).toBe("Quitada");
	expect(removed.before).toMatch(/Descuento de la boleta \$100.*Beto \$1\.000/s);
	expect(removed.before).not.toMatch(/Precio impreso|Oferta/);
	expect(added.before).toBe("No estaba");
	expect(added.after).toMatch(/Cargo.*Precio impreso \$1\.200.*Oferta del producto \$200/s);
	expect(added.after).toMatch(/Personas Ana.*Total \$1\.000 \(Ana \$1\.000\)/s);
});
