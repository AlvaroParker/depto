import { expect, it } from "vitest";
import { buildHistoryEntries } from "@/lib/util/expense-history";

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
		{
			actors: new Map(),
			kinds: new Map(),
			participants: new Map([
				["ana", "Ana"],
				["beto", "Beto"],
			]),
			shares: new Map(),
			transfers: new Map(),
		},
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
