// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BillNotices } from "@/components/household/bill-notices";
import { BillObservationReview } from "@/lib/types/bill-observations";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it("focuses a failed review once and requires fresh confirmation when switching targets", async () => {
	const user = userEvent.setup();
	const previous = { month: "2026-12", ruleId: "norte", label: "Agua norte" };
	const notice = {
		id: crypto.randomUUID(),
		version: 2,
		providerName: "Agua",
		amountMinor: 4500,
		clientName: "Avisos",
		submitter: "Ana",
		submitterId: "a2",
		receivedAt: "2027-01-02T12:00:00Z",
		reference: null,
		dueDate: null,
		month: previous.month,
		previous,
	};
	const results = (month: string) =>
		Response.json({
			month,
			bills: ["norte", "sur"].map((ruleId) => ({
				month,
				ruleId,
				label: "Agua " + ruleId,
				revision: month + ruleId,
				actualAmountMinor: month === previous.month || ruleId === "sur" ? 4000 : null,
				expectedAmountMinor: null,
			})),
		});
	const fetcher = vi
		.fn()
		.mockResolvedValueOnce(results(previous.month))
		.mockResolvedValueOnce(Response.json({ message: "Inténtalo de nuevo" }, { status: 503 }))
		.mockResolvedValueOnce(results("2027-01"))
		.mockResolvedValueOnce(new Response(null, { status: 204 }));
	vi.stubGlobal("fetch", fetcher);
	const saved = vi.fn();
	render(
		<BillNotices
			names={
				new Map([
					["a1", "Ana (1)"],
					["a2", "Ana (2)"],
				])
			}
			inbox={{ month: "2026-11", bills: [], rules: [], participants: [], divisions: {} }}
			observations={{ items: [notice], more: false, applied: [] }}
			pending={false}
			saved={saved}
		/>,
	);
	await user.click(screen.getByRole("button", { name: /Corrección/ }));
	expect(screen.getByText("Ana (2)")).toBeVisible();
	await user.click(await screen.findByRole("radio", { name: /norte/ }));
	await user.click(screen.getByRole("checkbox", { name: /Reemplazar/ }));
	const save = screen.getByRole("button", { name: "Guardar boleta" });
	await user.click(save);
	expect(await screen.findByRole("alert")).toHaveFocus();
	const month = screen.getByLabelText("Mes de facturación");
	month.focus();
	fireEvent.change(month, { target: { value: "2027-01" } });
	const north = await screen.findByRole("radio", { name: /norte/ });
	expect(month).toHaveFocus();
	expect(screen.getByText(/Última versión aplicada/)).toHaveTextContent(
		/Agua norte.*diciembre.*2026/,
	);
	await user.click(north);
	const confirm = () => screen.getByRole("checkbox", { name: /Podría quedar duplicada/ });
	await user.click(confirm());
	north.focus();
	await user.keyboard("{ArrowDown}");
	expect(screen.getByRole("radio", { name: /sur/ })).toHaveFocus();
	expect(confirm()).not.toBeChecked();
	await user.click(screen.getByRole("checkbox", { name: /Reemplazar/ }));
	await user.click(save);
	expect(fetcher).toHaveBeenCalledTimes(3);
	await user.click(confirm());
	await user.click(save);
	expect(BillObservationReview.parse(JSON.parse(fetcher.mock.lastCall![1].body))).toMatchObject({
		month: "2027-01",
		ruleId: "sur",
		replaceInvoice: true,
		acknowledgePrevious: { month: previous.month, ruleId: previous.ruleId },
	});
	expect(saved).toHaveBeenCalledOnce();
	expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
