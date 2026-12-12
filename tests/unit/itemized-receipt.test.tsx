// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ItemizedReceipt } from "@/components/expenses/itemized-receipt";
import type { ExpenseShare } from "@/lib/types/expense";
import { allocateReceipt, type ItemizationInput } from "@/lib/types/itemization";
import { buildReceiptBreakdown } from "@/lib/util/receipt-breakdown";
import { participantLabels } from "@/lib/util/participant-names";

const names: Record<string, string> = { p_ana: "Ana", p_beto: "Beto" };

// jsdom has no layout. The browser test checks that opened products stay in view.
HTMLDetailsElement.prototype.scrollIntoView = vi.fn();

function receipt(
	items: ItemizationInput["itemization"]["items"],
	{ discountMinor = 0, viewer = "p_ana", omit = "" } = {},
) {
	const amountMinor = items.reduce((sum, item) => sum + item.netAmountMinor, 0) - discountMinor;
	const { itemization, shareAllocations } = allocateReceipt({
		amountMinor,
		itemization: { discountMinor, items },
		participantIds: ["p_ana", "p_beto"],
	});
	const shares = shareAllocations.map(
		({ participantId: id, shareAmountMinor }, sortOrder): ExpenseShare => ({
			id,
			markedByUserId: null,
			paidAt: null,
			paidToParticipantId: null,
			participant: { id, name: names[id], slug: id, sortOrder },
			paymentProof: null,
			shareAmountMinor,
			status: "pending",
		}),
	);
	const breakdown = buildReceiptBreakdown({
		roster: participantLabels(
			shares.map(({ participant }, index) => ({ ...participant, active: index === 0 })),
		),
		expense: {
			amountMinor,
			payer: shares[0].participant,
			shares: shares.filter((share) => share.id !== omit),
		},
		itemization,
		viewerParticipantId: viewer,
	});
	return <ItemizedReceipt breakdown={breakdown} currency="CLP" source={null} />;
}

afterEach(cleanup);

describe("ItemizedReceipt", () => {
	it("switches by keyboard to only the products and amounts of the current person", async () => {
		const user = userEvent.setup();
		const items = [
			{ label: "Pan", netAmountMinor: 2_000 },
			{ label: "Café", netAmountMinor: 8_000, participantIds: ["p_beto"] },
		];
		const { rerender } = render(receipt(items, { discountMinor: 1_000 }));

		await user.click(screen.getByRole("tab", { name: /Toda la compra/ }));
		await user.keyboard("{Alt>}{ArrowRight}{/Alt}");
		expect(screen.getByRole("tab", { name: /Toda la compra/ })).toHaveFocus();
		await user.keyboard("{ArrowRight}");

		expect(screen.getByRole("tab", { name: /Tu parte/ })).toHaveFocus();
		const own = screen.getByRole("tabpanel", { name: /Tu parte/ });
		expect(within(own).getAllByRole("listitem")).toHaveLength(1);
		expect(own).toHaveTextContent("Pan$1.800 entre 2 personas$900");
		expect(own).not.toHaveTextContent("Café");
		rerender(receipt([items[1]]));
		expect(screen.queryByRole("tab")).not.toBeInTheDocument();
		expect(screen.getByText("Café")).toBeVisible();
	});

	it("does not present a discount or a previous price when none was recorded", () => {
		render(receipt([{ label: "Pan", netAmountMinor: 2_000 }]));

		expect(screen.getByText(/Sin descuento global/)).toBeVisible();
		expect(screen.queryByText(/antes/i)).not.toBeInTheDocument();
		expect(screen.queryByText("Descuento global")).not.toBeInTheDocument();
	});

	it("shows the whole purchase to someone who shares none of its products", () => {
		render(receipt([{ label: "Café", netAmountMinor: 8_000 }], { viewer: "p_otra" }));

		expect(screen.queryByRole("tab")).not.toBeInTheDocument();
		expect(screen.getByText("Ningún producto de esta compra se dividió contigo.")).toBeVisible();
		expect(screen.getByText("Café")).toBeVisible();
	});

	it("explains an unmatched allocation without inventing a rounding amount", async () => {
		const user = userEvent.setup();
		render(
			receipt([{ label: "Té", netAmountMinor: 2_001, participantIds: ["p_beto"] }], {
				omit: "p_beto",
				viewer: "p_beto",
			}),
		);
		await user.click(screen.getByText("Té"));
		expect(screen.getByText(/Faltan asignaciones/)).toBeVisible();
		expect(screen.queryByText(/Ningún producto/)).not.toBeInTheDocument();
		expect(screen.queryByText(/no se divide exacto/)).not.toBeInTheDocument();
	});

	it("explains who pays what of the shared products in someone's own part", async () => {
		const user = userEvent.setup();
		render(
			receipt([
				{ label: "Pan", netAmountMinor: 2_001 },
				{ label: "Té", netAmountMinor: 3_000 },
				{ label: "Café", netAmountMinor: 8_000, participantIds: ["p_ana"] },
			]),
		);

		await user.click(screen.getByRole("tab", { name: /Tu parte/ }));
		const own = screen.getByRole("tabpanel", { name: /Tu parte/ });
		const [bread, tea, coffee] = within(own).getAllByRole("listitem");
		await user.click(within(bread).getByText("Pan"));
		await user.click(within(tea).getByText("Té"));
		expect(within(bread).getByText("Ana (tú)")).toBeVisible();
		expect(bread).toHaveTextContent("Ana (tú)$1.001Beto (ya no está en la casa)$1.000");
		expect(bread).toHaveTextContent("$2.001 no se divide exacto: una persona lleva $1 más.");
		expect(tea).toHaveTextContent("Ana (tú)$1.500Beto (ya no está en la casa)$1.500");
		expect(tea).not.toHaveTextContent("no se divide exacto");
		expect(coffee).toHaveTextContent("CaféSolo tú$8.000");
		expect(coffee.querySelector("summary")).toBeNull();
	});
});
