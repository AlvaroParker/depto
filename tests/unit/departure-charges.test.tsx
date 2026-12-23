// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Charges } from "@/components/departures/charges";
import type { AccountPerson, DepartureCharge } from "@/lib/types/departure";
import type { DepartureBill } from "@/lib/types/household-bills";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const everyone: AccountPerson[] = [
	{ canAgree: true, id: "alvaro", name: "Alvaro" },
	{ canAgree: true, id: "camila", name: "Camila" },
	{ canAgree: true, id: "trini", name: "Trinidad" },
];

const proposal: DepartureCharge = {
	creditorId: "camila",
	daysPresent: 18,
	daysTotal: 31,
	departingId: "trini",
	departureId: "salida",
	departureOn: "2026-12-18",
	expenseId: null,
	expenseOn: "2026-12-31",
	id: "luz",
	kind: "bill",
	label: "Luz",
	otherParts: { amountMinor: 0, count: 0, pending: 0 },
	parts: [
		{ agreedAt: null, amountMinor: 6_000, participantId: "trini" },
		{ agreedAt: "2026-12-12T12:00:00Z", amountMinor: 12_500, participantId: "alvaro" },
		{ agreedAt: null, amountMinor: 12_500, participantId: "camila" },
	],
	peopleCount: 3,
	periodEnd: "2026-12-31",
	periodStart: "2026-12-01",
	proposedAt: "2026-12-12T12:00:00Z",
	proposedBy: "alvaro",
	state: "proposed",
	totalMinor: 31_000,
};
const expected: DepartureCharge = {
	...proposal,
	daysPresent: null,
	daysTotal: null,
	departureOn: null,
	expenseOn: null,
	parts: [],
	peopleCount: null,
	state: "expected",
	totalMinor: null,
};

const answer = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		headers: { "content-type": "application/json" },
		status,
	});
const fetcher = vi.fn();
const sent = () => JSON.parse(fetcher.mock.lastCall![1].body);

describe("bills and adjustments of a departure", () => {
	beforeEach(() => {
		refresh.mockReset();
		fetcher.mockReset().mockImplementation(async () => answer(200, { chargeId: "nueva" }));
		vi.stubGlobal("fetch", fetcher);
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	const page = (charges: DepartureCharge[] = [], people = everyone, bill?: DepartureBill) => (
		<Charges
			bill={bill}
			charges={charges}
			defaultOthers={["alvaro", "camila"]}
			departure={{ departureOn: "2026-12-18", id: "salida" }}
			kinds={[]}
			names={{ people, subjectId: "trini", viewerId: "alvaro" }}
			people={people}
			scope={{ departureId: "salida", kind: "member" }}
		/>
	);
	const field = (name: string) => screen.getByLabelText(name);
	const button = (name: string) => screen.getByRole("button", { name });
	async function write(user: ReturnType<typeof userEvent.setup>, name: string, text: string) {
		await user.clear(field(name));
		if (text) await user.type(field(name), text);
	}
	async function openBill() {
		const user = userEvent.setup();
		render(page());
		await user.click(button("Agregar una cuenta"));
		await write(user, "¿Qué cuenta es?", "Luz");
		await write(user, "Total de la cuenta", "31.000");
		return user;
	}

	it("lets a member dismiss an outdated placeholder without accepting outdated amounts", async () => {
		const user = userEvent.setup();
		render(
			page([
				{ ...expected, id: "esperada", state: "outdated", proposedBy: "camila" },
				{ ...proposal, state: "outdated" },
			]),
		);
		expect(screen.queryByRole("button", { name: /^Acepto/ })).toBeNull();
		await user.click(button("Descartar"));
		await waitFor(() => expect(sent()).toEqual({ answer: "decline" }));
	});

	it("keeps an edited bill attached to the reviewed month and stops when the link changes", async () => {
		const bill: DepartureBill = {
			actualAmountMinor: 31_000,
			chargeId: null,
			creditorId: "camila",
			divisionName: null,
			expenseOn: "2026-12-31",
			kindId: "kind-other",
			label: "Luz",
			others: everyone.slice(0, 2),
			periodEnd: "2026-12-31",
			periodStart: "2026-12-01",
			target: { ruleId: "electricidad", month: "2026-12", revision: "r1" },
		};
		const user = userEvent.setup();
		const { rerender } = render(page([], everyone, bill));
		await user.selectOptions(field("¿Quién la pagó?"), "alvaro");
		fetcher.mockImplementationOnce(async () =>
			answer(409, { code: "DEPARTURE_CHANGED", message: "Revisa la cuenta." }),
		);
		await user.click(button("Enviar propuesta"));
		await waitFor(() => expect(refresh).toHaveBeenCalled());
		expect(fetcher.mock.lastCall![0]).toBe("/api/household-bills/departure");
		expect(sent()).toMatchObject({
			...bill.target,
			departureId: "salida",
			charge: { creditorId: "alvaro", kind: "bill", totalMinor: 31_000 },
		});
		for (const current of [
			{ ...bill, target: { ...bill.target, revision: "r2" }, actualAmountMinor: 41_000 },
			{ ...bill, chargeId: "otra" },
			undefined,
		]) {
			rerender(page([], everyone, current));
			expect(screen.getByRole("dialog")).toHaveTextContent("La cuenta cambió");
			expect(field("¿Quién la pagó?")).toHaveValue("alvaro");
			expect(field("Total de la cuenta")).toHaveValue("31.000");
			expect(button("Enviar propuesta")).toBeDisabled();
		}
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("notes a bill that has not arrived without the amounts or the payer written before", async () => {
		const user = await openBill();
		await user.selectOptions(field("¿Quién la pagó?"), "camila");
		await user.click(screen.getByRole("radio", { name: "Todavía no" }));
		expect(screen.getByText(/Nadie acepta ni debe nada/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Enviar propuesta" })).not.toBeInTheDocument();
		await user.click(button("Anotar cuenta"));
		await waitFor(() => expect(fetcher).toHaveBeenCalled());
		expect(sent()).toEqual({
			kind: "expected",
			label: "Luz",
			periodEnd: "2026-12-31",
			periodStart: "2026-12-01",
			requestKey: expect.any(String),
		});
	});

	it("does not say that a bill without a total was paid", () => {
		render(page([expected]));
		const noted = screen.getByRole("listitem", { name: "Luz" });
		expect(noted).toHaveTextContent("La pagará Camila. Aún no tiene total.");
		expect(noted).not.toHaveTextContent("pagó");
	});

	it("tells what each person used apart from what they would owe whoever paid", async () => {
		const user = await openBill();
		await user.selectOptions(field("¿Quién la pagó?"), "alvaro");
		const dialog = screen.getByRole("dialog");
		expect(dialog).toHaveTextContent("Trinidad$6.000Tú$12.500Camila$12.500");
		expect(dialog).toHaveTextContent("Pagaste $31.000 y te tocan $12.500. Te deberán:");
		expect(dialog).toHaveTextContent(
			"Al enviar, aceptas recibir $18.500. Faltará que acepten Camila y Trinidad.",
		);

		// Whoever paid is owed everything when they did not use the service.
		await user.selectOptions(field("¿Quién la pagó?"), "camila");
		await user.click(screen.getByRole("checkbox", { name: "Camila" }));
		expect(dialog).toHaveTextContent(
			"Pagó $31.000 y no usó el servicio. Le deberán:Trinidad$9.000Tú$22.000",
		);
		expect(dialog).toHaveTextContent(
			"Al enviar, aceptas deber $22.000. Faltará que acepten Camila y Trinidad.",
		);
	});

	it.each([
		["a decimal total", "Total de la cuenta", "31.000,50", "Usa pesos enteros"],
		["no total", "Total de la cuenta", "", "Escribe el monto en pesos."],
		["a reversed period", "Hasta", "2026-11-30", "no puede terminar antes de empezar"],
		["a period of more than a year", "Hasta", "2028-01-31", "Son 427 días."],
		["a period after the departure", "Cobra desde", "2026-12-19", "Empieza después de la salida"],
	])("does not prorate or send %s", async (_case, name, value, message) => {
		const user = await openBill();
		await user.selectOptions(field("¿Quién la pagó?"), "camila");
		await write(user, name, value);
		await user.click(button("Enviar propuesta"));
		expect(field(name)).toHaveFocus();
		expect(field(name)).toHaveAccessibleDescription(expect.stringContaining(message));
		expect(screen.getByRole("dialog")).not.toHaveTextContent("Reembolso");
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("says who would owe whom in an adjustment, also after reversing it", async () => {
		const user = userEvent.setup();
		render(page());
		await user.click(button("Proponer un ajuste"));
		await write(user, "¿Por qué es el ajuste?", "Garantía");
		await user.selectOptions(field("¿Quién recibe?"), "camila");
		await write(user, "Monto", "15.000");
		const dialog = screen.getByRole("dialog");
		expect(dialog).toHaveTextContent("Trinidad le deberá a Camila $15.000.");
		await user.click(screen.getByRole("radio", { name: "Trinidad recibe" }));
		expect(dialog).toHaveTextContent("Camila le deberá a Trinidad $15.000.");
		// Whoever proposes it for others does not agree to anything.
		expect(dialog).toHaveTextContent("al enviar no aceptas nada");
		await user.click(button("Enviar propuesta"));
		await waitFor(() => expect(fetcher).toHaveBeenCalled());
		expect(sent()).toMatchObject({ creditorId: "trini", debtorId: "camila" });
	});

	it("asks before losing what was written, and never closes while it is being sent", async () => {
		const user = await openBill();
		await user.keyboard("{Escape}");
		await waitFor(() => expect(button("Seguir editando")).toHaveFocus());
		await user.keyboard("{Enter}");
		await waitFor(() => expect(field("Total de la cuenta")).toHaveFocus());
		await user.selectOptions(field("¿Quién la pagó?"), "camila");

		let respond!: (response: Response) => void;
		fetcher.mockImplementationOnce(
			() =>
				new Promise<Response>((resolve) => {
					respond = resolve;
				}),
		);
		await user.click(button("Enviar propuesta"));
		await user.click(button("Cerrar"));
		expect(button("Enviando…")).toBeDisabled();
		respond(answer(500, { message: "No pudimos guardar." }));
		// The same request can be repeated, so a lost answer does not propose the bill twice.
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("No pudimos guardar."));
		expect(field("Total de la cuenta")).toHaveValue("31.000");
		const first = sent();
		await user.click(button("Enviar propuesta"));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(sent()).toEqual(first);
		// Once a response was received, deliberately sending the same terms again is a new proposal.
		await user.click(button("Agregar una cuenta"));
		await write(user, "¿Qué cuenta es?", "Luz");
		await write(user, "Total de la cuenta", "31.000");
		await user.selectOptions(field("¿Quién la pagó?"), "camila");
		await user.click(button("Enviar propuesta"));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(sent()).toEqual({ ...first, requestKey: expect.any(String) });
		expect(sent().requestKey).not.toBe(first.requestKey);
	});

	it.each([
		["applied", "ya es un gasto", true],
		["replaced", "alguien envió otra corrección", true],
		["withdrawn", "se enviará como una propuesta nueva", false],
	] as const)(
		"keeps a correction when its proposal was %s meanwhile",
		async (state, message, blocked) => {
			const user = userEvent.setup();
			const { rerender } = render(page([proposal]));
			await user.click(button("Corregir"));
			await write(user, "Total de la cuenta", "62.000");
			fetcher.mockImplementationOnce(async () =>
				answer(409, { code: "DEPARTURE_CHANGED", message: "Algo cambió." }),
			);
			await user.click(button("Enviar propuesta"));
			await waitFor(() => expect(refresh).toHaveBeenCalled());
			expect(sent().replacesId).toBe("luz");
			rerender(page([{ ...proposal, state }]));
			const dialog = screen.getByRole("dialog");
			expect(dialog).toHaveTextContent(message);
			expect(field("Total de la cuenta")).toHaveValue("62.000");
			const send = within(dialog).getByRole("button", { name: "Enviar propuesta" });
			if (blocked) {
				expect(send).toBeDisabled();
				return;
			}
			await user.click(send);
			await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
			expect(sent()).not.toHaveProperty("replacesId");
		},
	);

	it("does not send someone whose account closed after the first proposal", async () => {
		const user = userEvent.setup();
		const closed = everyone.map((person) => ({ ...person, canAgree: person.id !== "camila" }));
		render(page([proposal], closed));
		await user.click(button("Corregir"));
		expect(screen.getByText(/Camila ya no puede responder en Depto/)).toBeInTheDocument();
		await user.click(button("Enviar propuesta"));
		expect(field("¿Quién la pagó?")).toHaveFocus();
		expect(fetcher).not.toHaveBeenCalled();
	});
});
