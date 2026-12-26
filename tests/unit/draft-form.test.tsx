// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftActions } from "@/components/expenses/draft-actions";
import { DraftEditor } from "@/components/expenses/draft-form";
import { DraftSummary } from "@/components/expenses/draft-summary";
import { forgetUnsaved, keepUnsaved } from "@/components/expenses/draft-unsaved";
import { allocateSplitPreset, type SplitPreset } from "@/lib/split-presets";
import { ExpenseCreateInputSchema } from "@/lib/types/expense";
import {
	draftToExpenseInput,
	type DraftItem,
	EMPTY_DRAFT_CONTENT,
	type ExpenseDraft,
	type ExpenseDraftContent,
	type ExpenseDraftPatch,
	ExpenseDraftPatchSchema,
} from "@/lib/types/expense-draft";
import type { Participant } from "@/lib/types/participant";
import { participantNames } from "@/lib/util/participant-names";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

const ALVARO = "participant_alvaro";
const CAMILA = "participant_camila";
const participants: Participant[] = [
	{ id: ALVARO, name: "Alvaro", slug: "alvaro", sortOrder: 1 },
	{ id: CAMILA, name: "Camila", slug: "camila", sortOrder: 2 },
];

/** A draft split equally between both, paid by Alvaro. */
function draftWith(version: number, content: Partial<ExpenseDraftContent> = {}): ExpenseDraft {
	return {
		content: {
			...EMPTY_DRAFT_CONTENT,
			amountMinor: 20_000,
			name: "Feria",
			paidByParticipantId: ALVARO,
			participantIds: [ALVARO, CAMILA],
			...content,
		},
		id: "draft-1",
		participants: participants.map((person) => ({ ...person, active: true })),
		receipt: null,
		status: "open",
		updatedByName: "Alvaro",
		version,
		visibility: "private",
	} as ExpenseDraft;
}

type Save = { content: ExpenseDraftPatch; version: number; editId?: string };

/** Answers each save in turn. `null` drops the connection after the request was sent. */
function serve(
	...answers: Array<
		ExpenseDraft | { conflict: ExpenseDraft; ours?: boolean } | Promise<Response> | null
	>
): Save[] {
	const saves: Save[] = [];
	vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
		saves.push(JSON.parse(String(init.body)) as Save);
		const answer = answers.shift();
		if (!answer) throw new TypeError("offline");
		if (answer instanceof Promise) return answer;
		return "conflict" in answer
			? Response.json(
					{
						code: "DRAFT_VERSION_CONFLICT",
						draft: answer.ours
							? { ...answer.conflict, lastEditId: saves.at(-2)?.editId }
							: answer.conflict,
						message: "",
					},
					{ status: 409 },
				)
			: Response.json({ draft: answer });
	});
	return saves;
}

function edit(draft: ExpenseDraft, active = participants) {
	render(<DraftEditor draft={draft} expenseKinds={[]} participants={active} />);
	return userEvent.setup();
}

const save = () => screen.getByRole("button", { name: /^Guardar(Guardando…)?$/ });
const name = () => screen.getByLabelText("Nombre del gasto");
const total = () => screen.getByLabelText("Monto (CLP)");
const description = () => screen.getByLabelText("Descripción (opcional)");

describe("editing a stored draft", () => {
	afterEach(() => {
		cleanup();
		forgetUnsaved("draft-1");
		vi.unstubAllGlobals();
	});

	it("never carries discard or duplicate confirmation to a newly rendered version", async () => {
		const actions = (version: number) => (
			<DraftActions
				draft={{ ...draftWith(version), canDiscard: true, visibility: "household" }}
				householdName="Casa"
				ready
				sendEmail={false}
			/>
		);
		const user = userEvent.setup();
		const view = render(actions(1));
		const possibleDuplicate = () =>
			Response.json(
				{
					code: "POSSIBLE_DUPLICATE",
					message: "Otra compra",
					duplicates: [
						{
							expenseId: "earlier",
							version: 1,
							confidence: "low",
							reason: "date_total",
							matched: ["amount", "date"],
							different: [],
							expenseDate: "2026-02-01",
							name: "Feria",
							payerName: "Camila",
							amountMinor: 20000,
							currency: "CLP",
						},
					],
				},
				{ status: 409 },
			);
		const request = vi.fn(async () => possibleDuplicate());
		vi.stubGlobal("fetch", request);
		await user.click(screen.getByRole("button", { name: "Descartar borrador" }));
		expect(screen.getByRole("dialog", { name: /Descartar este borrador/ })).toBeVisible();
		view.rerender(actions(2));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(request).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Publicar gasto" }));
		await screen.findByRole("dialog", { name: /Es la misma compra/ });
		view.rerender(actions(3));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(request).toHaveBeenCalledTimes(1);

		const delayed = Promise.withResolvers<Response>();
		request.mockReturnValueOnce(delayed.promise);
		await user.click(screen.getByRole("button", { name: "Publicar gasto" }));
		view.rerender(actions(4));
		await act(async () => delayed.resolve(possibleDuplicate()));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent(/borrador cambió/i);
	});

	it("keeps an open removal decision when an earlier image paste finally returns", async () => {
		const user = edit({
			...draftWith(1),
			receipt: { contentType: "image/png", filename: "pan.png", sizeBytes: 25 },
		});
		const image = Promise.withResolvers<Blob>();
		vi.spyOn(navigator.clipboard, "read").mockResolvedValueOnce([
			{
				types: ["image/png"],
				getType: () => image.promise,
			} as unknown as ClipboardItem,
		]);
		await user.click(screen.getByRole("button", { name: "Pegar imagen" }));
		await user.click(screen.getByRole("button", { name: "Quitar comprobante" }));
		const removal = () => screen.getByRole("dialog", { name: "¿Quitar el comprobante?" });
		expect(removal()).toBeVisible();
		await act(async () => image.resolve(new Blob(["image"], { type: "image/png" })));
		expect(removal()).toBeVisible();
		await user.click(within(removal()).getByRole("button", { name: "Conservar comprobante" }));
		expect(screen.getByRole("button", { name: "Pegar imagen" })).toBeEnabled();
	});

	it("picks up what another tab saved along with the same edit", async () => {
		const other = draftWith(2, { amountMinor: 45_000, name: "Feria libre" });
		const saves = serve(
			{ conflict: other },
			draftWith(3, { ...other.content, description: "Con frutas" }),
		);
		const user = edit(draftWith(1));
		await user.type(name(), " libre");
		await user.click(save());

		await waitFor(() => expect(total()).toHaveValue("45000"));
		await user.type(description(), "Con frutas");
		await user.click(save());
		await screen.findByText("Borrador guardado.");
		// The amount this tab started with is never sent back.
		expect(saves).toMatchObject([
			{ content: { name: "Feria libre" }, version: 1 },
			{ content: { description: "Con frutas" }, version: 2 },
		]);
	});

	it("keeps another editor's receipt details when choosing my merchant", async () => {
		const other = draftWith(2, {
			merchantName: "Feria norte",
			merchantRut: "12345678-5",
			folio: "321",
			receiptType: "Factura",
		});
		const saves = serve(
			{ conflict: other },
			draftWith(3, { ...other.content, merchantName: "Sur" }),
		);
		const user = edit(draftWith(1));
		await user.type(screen.getByLabelText("Comercio (opcional)"), "Sur");
		await user.click(save());
		const choice = within(await screen.findByRole("group", { name: "Comercio" }));
		expect(choice.getByRole("radio", { name: /Feria norte/ })).toBeVisible();
		const panel = screen.getByRole("region", { name: /guardó cambios/ });
		expect(panel).toHaveTextContent("Folio: 321");
		expect(panel).toHaveTextContent("RUT del comercio: 12345678-5");
		expect(panel).toHaveTextContent("Tipo de documento: Factura");
		await user.click(choice.getByRole("radio", { name: /Tu cambio.*Sur/ }));
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		await waitFor(() => expect(saves[1]?.content).toEqual({ merchantName: "Sur" }));
	});

	it.each(["lost", "unreadable", "wrong revision"])(
		"keeps later edits when the save response is %s",
		async (reply) => {
			const saves = serve(
				reply === "lost"
					? null
					: reply === "unreadable"
						? Promise.resolve(new Response("OK"))
						: draftWith(1),
				{ conflict: draftWith(2, { description: "Clavos" }), ours: true },
				draftWith(3, { description: "Clavos y pintura" }),
			);
			const user = edit(draftWith(1));
			await user.type(description(), "Clavos");
			await user.click(save());
			const warning = await screen.findByRole("alert");
			if (reply !== "lost") expect(warning).toHaveTextContent(/No pudimos confirmar/);
			await user.type(description(), " y pintura");
			await user.click(save());

			await screen.findByText("Borrador guardado.");
			expect(screen.queryByRole("region", { name: /guardó cambios/ })).not.toBeInTheDocument();
			expect(description()).toHaveValue("Clavos y pintura");
			expect(saves.at(-1)).toMatchObject({
				content: { description: "Clavos y pintura" },
				version: 2,
			});
		},
	);

	it.each(["conflict", "return", "own revision"] as const)(
		"compares a follow-up save with the confirmed payment on %s",
		async (outcome) => {
			const paid = draftWith(2, { initialPaidParticipantIds: [CAMILA] });
			const reversed = { ...draftWith(3), updatedByName: "Camila" };
			const saves = serve(
				null,
				{ conflict: paid, ours: true },
				outcome === "conflict" ? { conflict: reversed } : null,
				draftWith(outcome === "own revision" ? 3 : 4, {
					...(outcome === "own revision" ? paid.content : reversed.content),
					description: "Fruta",
				}),
			);
			const user = edit(draftWith(1));
			await user.click(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ }));
			await user.click(save());
			await screen.findByRole("alert");
			await user.type(description(), "Fruta");
			await user.click(save());
			if (outcome !== "conflict") {
				await screen.findByRole("alert");
				cleanup();
				edit(outcome === "return" ? reversed : paid);
			}
			if (outcome === "own revision") {
				expect(screen.queryByRole("region", { name: /guardó cambios/ })).not.toBeInTheDocument();
				await user.click(save());
			} else {
				const choice = await screen.findByRole("group", { name: "Quién ya pagó su parte" });
				await user.click(within(choice).getByRole("radio", { name: /Guardado por.*Nadie/ }));
				await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
			}
			await screen.findByText(/Borrador guardado\./);
			expect(saves.at(-1)?.content).toEqual({ description: "Fruta" });
			expect(saves.at(-1)?.version).toBe(outcome === "own revision" ? 2 : 3);
		},
	);

	it("can undo an unconfirmed payment even though the form matches its starting values", async () => {
		const paid = { initialPaidParticipantIds: [CAMILA] };
		const saves = serve(null, { conflict: draftWith(2, paid), ours: true }, draftWith(3));
		const user = edit(draftWith(1));
		const mark = screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ });
		await user.click(mark);
		await user.click(save());
		await screen.findByRole("alert");
		await user.click(mark);
		expect(save()).toBeEnabled();
		await user.click(save());
		await screen.findByText("Borrador guardado.");
		expect(saves.at(-1)).toMatchObject({ content: { initialPaidParticipantIds: [] }, version: 2 });
		expect(mark).not.toBeChecked();
	});

	it.each(["retry", "return"])(
		"asks about a reversed payment after another revision on %s",
		async (action) => {
			const paid = { initialPaidParticipantIds: [CAMILA] };
			const other: ExpenseDraft = {
				...draftWith(action === "retry" ? 3 : 4, paid),
				visibility: "household",
				receipt:
					action === "return"
						? { filename: "boleta.pdf", sizeBytes: 100, contentType: "application/pdf" }
						: null,
			};
			const saved = { ...other, version: other.version + 1, content: draftWith(1).content };
			const saves =
				action === "retry" ? serve(null, { conflict: other }, saved) : serve(null, saved);
			const user = edit({ ...draftWith(2), visibility: "household" });
			const mark = screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ });
			await user.click(mark);
			await user.click(save());
			await screen.findByRole("alert");
			await user.click(mark);
			if (action === "retry") await user.click(save());
			else {
				cleanup();
				edit(other);
			}
			const choice = await screen.findByRole("group", { name: "Quién ya pagó su parte" });
			await user.click(within(choice).getByRole("radio", { name: /Tu cambio.*Nadie/ }));
			await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
			await waitFor(() =>
				expect(saves.at(-1)).toMatchObject({
					content: { initialPaidParticipantIds: [] },
					version: other.version,
				}),
			);
		},
	);

	it.each(["latest", "superseded", "interrupted twice"])(
		"checks a lost merge before discarding it when %s",
		async (revision) => {
			const other = draftWith(2, { description: "Con fruta" });
			const merged = draftWith(3, { ...other.content, initialPaidParticipantIds: [CAMILA] });
			const saves = serve(
				{ conflict: other },
				null,
				...(revision === "interrupted twice" ? [{ conflict: merged, ours: true }, null] : []),
				revision === "latest"
					? { conflict: merged, ours: true }
					: { conflict: draftWith(4, merged.content) },
				draftWith(revision === "latest" ? 4 : 5, other.content),
			);
			const user = edit(draftWith(1));
			await user.click(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ }));
			await user.click(save());
			await user.click(await screen.findByRole("button", { name: /Guardar mis cambios/ }));
			await screen.findByRole("alert");
			if (revision === "interrupted twice") {
				await user.type(name(), " semanal");
				await user.click(save());
				await screen.findByRole("alert");
			}
			const discard = screen.getByRole("button", { name: "Descartar cambios" });
			await waitFor(() => expect(discard).toBeEnabled());
			await user.click(discard);
			if (revision !== "latest") {
				const choice = await screen.findByRole("group", { name: "Quién ya pagó su parte" });
				await user.click(within(choice).getByRole("radio", { name: /Tu cambio.*Nadie/ }));
				await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
				await screen.findByText(/Borrador guardado\. También/);
			} else {
				await screen.findByText("Estás viendo la última versión guardada.");
			}
			expect(saves.at(-1)).toMatchObject({
				content: { initialPaidParticipantIds: [] },
				version: revision === "latest" ? 3 : 4,
			});
			expect(description()).toHaveValue("Con fruta");
			expect(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ })).not.toBeChecked();
		},
	);

	it("retires the confirmed payment even if another person was reconfirmed meanwhile", async () => {
		const third = { id: "trinidad", name: "Trinidad", slug: "trinidad", sortOrder: 3 };
		const people = [...participants, third];
		const split = (version: number, ids: string[]) =>
			draftWith(version, {
				amountMinor: 9_000,
				participantIds: people.map(({ id }) => id),
				initialPaidParticipantIds: ids,
			});
		const reply = Promise.withResolvers<Response>();
		serve(reply.promise, { conflict: split(3, [third.id]) });
		const user = edit(split(1, [third.id]), people);
		await user.click(screen.getByRole("checkbox", { name: /Camila\s*\$3\.000/ }));
		await user.click(save());
		const trinidad = screen.getByRole("checkbox", { name: /Trinidad\s*\$3\.000/ });
		await user.click(trinidad);
		await user.click(trinidad);
		await user.type(description(), "Con fruta");
		await act(async () => reply.resolve(Response.json({ draft: split(2, [third.id, CAMILA]) })));
		await user.click(save());
		const comparison = await screen.findByRole("region", { name: /guardó cambios/ });
		expect(within(comparison).queryAllByRole("radio")).toHaveLength(0);
		expect(within(comparison).getByRole("button", { name: /Guardar mis cambios/ })).toBeVisible();
	});

	it("keeps a later payment choice when the refused save only meets another description", async () => {
		const reply = Promise.withResolvers<Response>();
		const saved = draftWith(2, { description: "Con fruta", initialPaidParticipantIds: [CAMILA] });
		const saves = serve(reply.promise, { conflict: draftWith(3, { description: "Con fruta" }) });
		const user = edit(draftWith(1, { initialPaidParticipantIds: [CAMILA] }));
		await user.type(description(), "Con fruta");
		await user.click(save());
		const mark = screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ });
		await user.click(mark);
		await user.click(mark);
		await act(async () =>
			reply.resolve(
				Response.json(
					{ code: "DRAFT_VERSION_CONFLICT", draft: saved, message: "" },
					{ status: 409 },
				),
			),
		);
		await user.click(screen.getByRole("button", { name: /Guardar mis cambios/ }));
		expect(saves[1]).toMatchObject({ version: 2, content: {} });
		expect(await screen.findByRole("radio", { name: /Tu cambio.*Camila/ })).toBeVisible();
	});

	it("asks again when an open payment question changes debtors", async () => {
		const third = { id: "trinidad", name: "Trinidad", slug: "trinidad", sortOrder: 3 };
		const people = [...participants, third];
		const split = (version: number, ids: string[]) =>
			draftWith(version, {
				amountMinor: 9_000,
				participantIds: people.map(({ id }) => id),
				initialPaidParticipantIds: ids,
			});
		const saves = serve({ conflict: split(2, [CAMILA]) }, split(3, [CAMILA, third.id]));
		const user = edit(split(1, []), people);
		const camila = screen.getByRole("checkbox", { name: /Camila\s*\$3\.000/ });
		await user.click(camila);
		await user.click(camila);
		await user.click(save());
		const saved = await screen.findByRole("radio", { name: /Guardado por.*Camila/ });
		await user.click(saved);
		await user.type(description(), "Del sábado");
		expect(saved).toBeChecked();
		await user.click(camila);
		expect(screen.queryByRole("radio", { name: /Guardado por/ })).not.toBeInTheDocument();
		await user.click(screen.getByRole("checkbox", { name: /Trinidad\s*\$3\.000/ }));
		expect(screen.getByRole("radio", { name: /Guardado por/ })).not.toBeChecked();
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		expect(saves).toHaveLength(1);
		await user.click(screen.getByRole("radio", { name: /Tu cambio.*Trinidad/ }));
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		expect(saves[1]).toMatchObject({
			version: 2,
			content: { description: "Del sábado", initialPaidParticipantIds: [CAMILA, third.id] },
		});
	});

	it("only acknowledges the payment decisions in the retry that actually reached storage", async () => {
		const third = { id: "trinidad", name: "Trinidad", slug: "trinidad", sortOrder: 3 };
		const people = [...participants, third];
		const split = (version: number, ids: string[]) =>
			draftWith(version, {
				amountMinor: 9_000,
				participantIds: people.map(({ id }) => id),
				initialPaidParticipantIds: ids,
			});
		const reply = Promise.withResolvers<Response>();
		const saves = serve(null, reply.promise);
		const user = edit(split(1, []), people);
		await user.click(screen.getByRole("checkbox", { name: /Camila\s*\$3\.000/ }));
		await user.click(save());
		await screen.findByRole("alert");
		const trinidad = screen.getByRole("checkbox", { name: /Trinidad\s*\$3\.000/ });
		await user.click(trinidad);
		await user.click(trinidad);
		await user.type(description(), "Con fruta");
		await user.click(save());
		cleanup();
		// Back sees the first save. The pending choice for Trinidad only went with the second.
		const first = { ...split(2, [CAMILA]), lastEditId: saves[0].editId };
		edit(first, people);
		await act(async () =>
			reply.resolve(
				Response.json(
					{ code: "DRAFT_VERSION_CONFLICT", draft: first, message: "" },
					{ status: 409 },
				),
			),
		);
		serve({ conflict: split(3, [CAMILA, third.id]) });
		await user.click(save());
		expect(description()).toHaveValue("Con fruta");
		expect(await screen.findByRole("radio", { name: /Guardado por.*Trinidad/ })).toBeVisible();
		expect(screen.getByRole("radio", { name: /Tu cambio.*Camila/ })).toBeVisible();
	});

	it("retires an interrupted payment choice once a later receipt request confirms it", async () => {
		const receipt = { contentType: "image/png", filename: "pan.png", sizeBytes: 25 };
		const other = { ...draftWith(2, { amountMinor: 30_000 }), receipt };
		const saves = serve({ conflict: other }, null);
		const user = edit({ ...draftWith(1), receipt });
		await user.click(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ }));
		await user.click(save());
		await user.click(await screen.findByRole("radio", { name: /Tu cambio.*Camila/ }));
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		await screen.findByRole("alert");
		cleanup();
		edit(other);
		const saved = {
			...draftWith(3, { initialPaidParticipantIds: [CAMILA] }),
			receipt,
			lastEditId: saves[1].editId,
		};
		vi.stubGlobal("fetch", async () =>
			Response.json({ code: "DRAFT_VERSION_CONFLICT", draft: saved, message: "" }, { status: 409 }),
		);
		await user.click(screen.getByRole("button", { name: "Quitar comprobante" }));
		screen.getByRole("button", { name: "Quitar" }).focus();
		await user.keyboard("{Enter}");
		await screen.findByText(/Se guardó la edición anterior/);

		// Another person now changes the payment. Only the description is still ours.
		serve({ conflict: { ...draftWith(4), receipt } });
		await user.type(description(), "Con fruta");
		await user.click(save());
		const comparison = await screen.findByRole("region", { name: /guardó cambios/ });
		expect(within(comparison).queryAllByRole("radio")).toHaveLength(0);
		expect(within(comparison).getByRole("button", { name: /Guardar mis cambios/ })).toBeVisible();
	});

	it.each(["another revision", "a later amount edit"])(
		"keeps a rejected payment off after an interrupted merge and %s",
		async (change) => {
			const other = draftWith(2, { amountMinor: 30_000 });
			const delayed = Promise.withResolvers<Response>();
			const saves = serve({ conflict: other }, delayed.promise);
			const user = edit(draftWith(1));
			await user.click(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ }));
			await user.type(description(), "Con fruta");
			await user.click(save());
			await user.click(await screen.findByRole("radio", { name: /Guardado por/ }));
			await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
			// The disabled panel must keep showing the decision being submitted.
			try {
				const selected = screen.getByRole("radio", { name: /Guardado por.*Nadie/ });
				expect(selected).toBeChecked();
				expect(selected).toBeDisabled();
			} finally {
				await act(async () => delayed.reject(new TypeError("offline")));
			}
			await screen.findByRole("alert");
			expect(total()).toHaveValue("30000");
			if (change === "a later amount edit") {
				await user.clear(total());
				await user.type(total(), "40000");
			} else await user.type(name(), " semanal");
			cleanup();
			if (change === "a later amount edit") {
				edit({
					...draftWith(3, { amountMinor: 30_000, description: "Con fruta" }),
					lastEditId: saves.at(-1)?.editId,
				});
				expect(total()).toHaveValue("40000");
				expect(screen.getByRole("checkbox", { name: /Camila\s*\$20\.000/ })).not.toBeChecked();
			} else {
				edit(draftWith(4, { description: "Con fruta" }));
				// Both versions leave Camila pending, but the latest one changes
				// the amount we had chosen. Keep her pending at the newer amount.
				expect(
					screen.getByRole("radio", { name: /Tu cambio.*Pendiente.*Camila \$15\.000/ }),
				).toBeVisible();
				await user.click(
					screen.getByRole("radio", { name: /Guardado por.*Pendiente.*Camila \$10\.000/ }),
				);
				const confirmed = serve(draftWith(5, { name: "Feria semanal", description: "Con fruta" }));
				await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
				expect(confirmed[0]).toMatchObject({ version: 4, content: { name: "Feria semanal" } });
				expect(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ })).not.toBeChecked();
				expect(name()).toHaveValue("Feria semanal");
			}
			expect(description()).toHaveValue("Con fruta");
		},
	);

	it("keeps an explicit save after an unanswered discard", async () => {
		const draft = draftWith(1);
		const saves = serve(null, null, null);
		const user = edit(draft);
		const mark = () => screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ });
		await user.click(mark());
		await user.click(save());
		await screen.findByRole("alert");
		cleanup();
		edit(draft);
		await user.click(screen.getByRole("button", { name: "Descartar cambios" }));
		await screen.findByRole("alert");
		expect(mark()).not.toBeChecked();
		await user.click(mark());
		await user.click(save());
		await screen.findByRole("alert");
		cleanup();
		edit({
			...draftWith(2, { initialPaidParticipantIds: [CAMILA] }),
			lastEditId: saves.at(-1)?.editId,
		});
		expect(mark()).toBeChecked();
		expect(save()).toBeDisabled();
	});

	it("does not reapply a late save after the returning editor discarded it", async () => {
		const draft = draftWith(1);
		const delayed = Promise.withResolvers<Response>();
		const saves: Save[] = [];
		const discarded = draftWith(2);
		vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
			saves.push(JSON.parse(String(init.body)) as Save);
			if (saves.length === 1) return delayed.promise;
			return Response.json({ draft: discarded });
		});
		const user = edit(draft);
		await user.click(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ }));
		await user.click(save());
		cleanup();
		edit(draft);
		await user.click(screen.getByRole("button", { name: "Descartar cambios" }));
		await screen.findByText("Estás viendo la última versión guardada.");
		await act(async () => {
			delayed.resolve(
				Response.json(
					{
						code: "DRAFT_VERSION_CONFLICT",
						draft: { ...discarded, lastEditId: saves[1].editId },
						message: "",
					},
					{ status: 409 },
				),
			);
		});
		expect(saves.map((save) => save.content)).toEqual([
			{ initialPaidParticipantIds: [CAMILA] },
			{},
		]);
	});

	it("keeps a payment unchecked while a conflicting save was on the way back", async () => {
		const delayed = Promise.withResolvers<Response>();
		const paid = draftWith(2, { initialPaidParticipantIds: [CAMILA] });
		const saves = serve(delayed.promise, draftWith(3));
		const user = edit(draftWith(1));
		const mark = screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ });
		await user.click(mark);
		await user.click(save());
		await user.click(mark);
		expect(mark).not.toBeChecked();
		delayed.resolve(
			Response.json({ code: "DRAFT_VERSION_CONFLICT", draft: paid, message: "" }, { status: 409 }),
		);
		const choice = () => screen.getByRole("radio", { name: /Tu cambio.*Nadie/ });
		await screen.findByRole("region", { name: /guardó cambios/ });
		expect(choice()).toBeVisible();
		// Forward can restore the page from before the conflict arrived.
		cleanup();
		edit(draftWith(1));
		await user.click(choice());
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		expect(saves[1]).toMatchObject({ content: { initialPaidParticipantIds: [] }, version: 2 });
	});

	it("keeps a newer unresolved reversal when the first editor receives a late success", async () => {
		const delayed = Promise.withResolvers<Response>();
		const paid = draftWith(2, { initialPaidParticipantIds: [CAMILA] });
		const saves = serve(delayed.promise, { conflict: paid, ours: true }, null);
		const mark = () => screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ });
		const user = edit(draftWith(1));
		await user.click(mark());
		await user.click(save());
		cleanup();
		edit(draftWith(1));
		await user.click(mark());
		await user.click(save());
		await screen.findByRole("alert");
		expect(saves.at(-1)).toMatchObject({ version: 2, content: { initialPaidParticipantIds: [] } });
		cleanup();
		await act(async () => {
			delayed.resolve(Response.json({ draft: { ...paid, lastEditId: saves[0].editId } }));
		});
		// Our reversal landed, then a collaborator restored the payment.
		edit({ ...paid, version: 4, updatedByName: "Camila" });
		const choice = screen.getByRole("group", { name: "Quién ya pagó su parte" });
		expect(within(choice).getByRole("radio", { name: /Tu cambio.*Nadie/ })).not.toBeChecked();
	});

	it("keeps the selected receipt behind a paid mark through a second conflict", async () => {
		const itemization = {
			discountMinor: null,
			items: [
				{ id: "apples", label: "Manzanas", netAmountMinor: 12_000, participantIds: [CAMILA] },
				{ id: "pears", label: "Peras", netAmountMinor: 8_000, participantIds: [ALVARO] },
			],
		};
		const other = draftWith(3, { description: "Con fruta" });
		const mine = { itemization, initialPaidParticipantIds: [CAMILA] };
		const saves = serve(
			{ conflict: draftWith(2) },
			{ conflict: other },
			draftWith(4, { ...other.content, ...mine }),
		);
		const user = edit(draftWith(1, { itemization }));
		await user.click(screen.getByRole("checkbox", { name: /Camila\s*\$12\.000/ }));
		await user.click(save());
		await user.click(await screen.findByRole("radio", { name: /Tu cambio/ }));
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		await user.click(await screen.findByRole("button", { name: /Guardar mis cambios/ }));
		await screen.findByText(/Borrador guardado\. También/);
		expect(saves.at(-1)).toMatchObject({ version: 3, content: mine });
	});

	describe("with receipt lines", () => {
		const bread = { id: "bread", label: "Pan", netAmountMinor: 1_000, participantIds: [CAMILA] };
		const meat = { id: "meat", label: "Carne", netAmountMinor: 5_000, participantIds: [ALVARO] };
		const receipt = (items: DraftItem[]) => ({
			amountMinor: 6_000,
			itemization: { discountMinor: null, items },
			participantIds: [ALVARO],
		});
		const mark = () => screen.getByRole("checkbox", { name: /^Camila\s*(\$|Por revisar)/ });
		const paste = () => screen.getByRole("textbox", { name: /Pega o escribe una línea/ });

		it("keeps a paid share while typing and correcting product measurements", async () => {
			const marked = { initialPaidParticipantIds: [CAMILA] };
			const measured = { ...bread, product: { quantityMilli: 1000, quantityUnit: "kg" as const } };
			const saves = serve(draftWith(2, { ...receipt([measured, meat]), ...marked }));
			const user = edit(draftWith(1, { ...receipt([bread, meat]), ...marked }));
			expect(mark()).toBeChecked();
			await user.click(screen.getByRole("button", { name: /^Detalles del producto 1/ }));
			const quantity = screen.getByLabelText("Cantidad", { exact: true });
			await user.type(quantity, "1 kg");
			expect(mark()).toBeChecked();
			await user.click(screen.getByRole("button", { name: "Quitar detalles" }));
			expect(mark()).toBeChecked();
			await user.click(screen.getByRole("button", { name: /^Detalles del producto 1/ }));
			await user.type(screen.getByLabelText("Cantidad", { exact: true }), "1 kg");
			const size = screen.getByLabelText("Contenido del envase");
			await user.type(size, "2x500");
			await user.click(save());
			expect(saves).toHaveLength(0);
			expect(size).toHaveFocus();
			expect(mark()).toBeChecked();
			await user.clear(size);
			await user.click(save());
			expect(saves[0].content.itemization?.items[0]).toMatchObject(measured);
			expect(saves[0].content.initialPaidParticipantIds).toEqual([CAMILA]);
			expect(mark()).toBeChecked();
		});

		it("keeps an independently supplied net amount while replacing the discount before the price", async () => {
			const item = { ...bread, netAmountMinor: 4_000, lineDiscountMinor: 500 };
			const corrected = { ...item, lineDiscountMinor: 900 };
			const saves = serve(draftWith(2, receipt([corrected])));
			const user = edit(draftWith(1, receipt([item])));
			const discount = screen.getByLabelText("Descuento del producto 1");
			expect(screen.getByText(/Neto informado de \$4\.000/)).toBeVisible();
			await user.clear(discount);
			await user.type(discount, "900");
			expect(screen.getByLabelText("Precio del producto 1")).toHaveValue("");
			await user.click(save());
			expect(saves[0]?.content.itemization?.items[0]).toMatchObject(corrected);
		});

		it.each([null, 0])(
			"resumes an abandoned price with the discount left at %s",
			async (discount) => {
				const line = { ...bread, netAmountMinor: 4_000, lineDiscountMinor: 500 };
				const saved = { ...line, originalAmountMinor: null, lineDiscountMinor: discount };
				const resumed = draftWith(2, receipt([saved]));
				const saves = serve(resumed);
				const user = edit(draftWith(1, receipt([line])));
				const price = screen.getByLabelText("Precio del producto 1");
				await user.type(price, "4");
				expect(screen.getByText(/El descuento supera.*Neto informado de \$4\.000/i)).toBeVisible();
				// A usable price can also be a prefix of the amount still being typed.
				await user.keyboard("900");
				await user.clear(price);
				expect(screen.getByText(/Falta el precio.*Neto informado de \$4\.000/i)).toBeVisible();
				const field = screen.getByLabelText("Descuento del producto 1");
				await user.clear(field);
				if (discount === 0) await user.type(field, "0");
				await user.click(save());
				await screen.findByText("Borrador guardado.");
				expect(saves[0].content.itemization?.items[0]).toMatchObject(saved);
				cleanup();
				edit(resumed);
				await user.type(screen.getByLabelText("Precio del producto 1"), "6000");
				if (discount === null) {
					expect(screen.getByText(/Falta el descuento.*Neto informado de \$4\.000/i)).toBeVisible();
					expect(mark()).toBeDisabled();
				} else {
					expect(mark()).toBeEnabled();
					expect(mark()).toHaveAccessibleName(/Camila.*\$6\.000/);
				}
			},
		);

		it.each([4_000, null])(
			"does not answer a missing discount when retyping the printed price (reported net %s)",
			async (netAmountMinor) => {
				const item = { ...bread, netAmountMinor, originalAmountMinor: 4_900 };
				const corrected = { ...item, originalAmountMinor: 6_000 };
				const missing =
					netAmountMinor === null
						? /Falta el descuento/i
						: /Falta el descuento.*Neto informado de \$4\.000/i;
				const saves = serve(
					draftWith(2, receipt([corrected])),
					draftWith(3, receipt([{ ...bread, netAmountMinor: 6_000 }])),
				);
				const user = edit(draftWith(1, receipt([item])));
				const price = screen.getByLabelText("Precio del producto 1");
				await user.clear(price);
				await user.type(price, "6000");
				expect(screen.getByText(missing)).toBeVisible();
				expect(screen.getByRole("checkbox", { name: /Camila.*Por revisar/ })).toBeDisabled();
				await user.click(save());
				await screen.findByText("Borrador guardado.");
				expect(saves[0].content.itemization?.items[0]).toMatchObject(corrected);
				const discount = screen.getByLabelText("Descuento del producto 1");
				await user.type(discount, "500");
				await user.clear(discount);
				expect(screen.getByText(missing)).toBeVisible();
				expect(mark()).toBeDisabled();
				await user.type(discount, "0");
				fireEvent.blur(discount);
				fireEvent.focus(discount);
				expect(discount).toHaveValue("0");
				expect(mark()).toBeEnabled();
				await user.click(save());
				expect(saves[1].content.itemization?.items[0].netAmountMinor).toBe(6_000);
			},
		);

		it("uses the latest printed price when the discount changes without another blur", async () => {
			const corrected = {
				...bread,
				originalAmountMinor: 6_500,
				lineDiscountMinor: 500,
				netAmountMinor: 6_000,
			};
			const saves = serve(draftWith(2, receipt([corrected])));
			const user = edit(draftWith(1, receipt([bread])));
			const price = screen.getByLabelText("Precio del producto 1");
			await user.clear(price);
			await user.type(price, "6500");
			// A background tab can lose focus before another input receives the next edit.
			fireEvent.blur(price);
			fireEvent.change(screen.getByLabelText("Descuento del producto 1"), {
				target: { value: "500" },
			});
			await user.click(save());
			expect(saves[0].content.itemization?.items[0]).toMatchObject(corrected);
		});

		it("keeps the reported net and payment warning when a matching preview is abandoned after switching tabs", async () => {
			const item = { ...bread, netAmountMinor: 4_000, lineDiscountMinor: 500 };
			const user = edit(draftWith(1, { ...receipt([item]), initialPaidParticipantIds: [CAMILA] }));
			expect(mark()).toBeChecked();
			const price = screen.getByLabelText("Precio del producto 1");
			await user.type(price, "6500");
			expect(mark()).not.toBeChecked();
			expect(mark()).toBeEnabled();
			// Chromium blurs and refocuses the field while it stays the active element.
			fireEvent.blur(price);
			fireEvent.focus(price);
			await user.clear(price);
			expect(screen.getByText(/Falta el precio.*Neto informado de \$4\.000/i)).toBeVisible();
			expect(mark()).toBeDisabled();
			expect(mark()).toHaveAccessibleDescription(/Camila.*Completa la división/);
		});

		it("waits for all discounted products to have recipients before quoting a payment", async () => {
			const draft = draftWith(1, {
				amountMinor: 9_000,
				itemization: {
					discountMinor: 1_000,
					items: [
						{ ...bread, netAmountMinor: 6_000, participantIds: [ALVARO, CAMILA] },
						{ ...meat, netAmountMinor: 4_000, participantIds: [] },
					],
				},
			});
			const user = edit(draft);
			expect(screen.getByRole("checkbox", { name: /Camila.*Por revisar/ })).toBeDisabled();
			await user.click(screen.getByRole("button", { name: /Personas del producto 2/ }));
			const picker = within(
				screen.getByText("Carne es para…").closest<HTMLElement>('[role="dialog"]')!,
			);
			await user.click(picker.getByLabelText("Alvaro"));
			await user.keyboard("{Enter}");
			expect(mark()).toHaveAccessibleName(/\$2\.700/);
			expect(mark()).toBeEnabled();
		});

		it("asks on return when both editors finish the same receipt but only one reconfirms payment", async () => {
			const shared = { ...bread, netAmountMinor: 6_000, participantIds: [ALVARO, CAMILA] };
			const version = (number: number, recipients: string[], paid: string[]) =>
				draftWith(number, {
					amountMinor: 9_000,
					initialPaidParticipantIds: paid,
					itemization: {
						discountMinor: 1_000,
						items: [shared, { ...meat, netAmountMinor: 4_000, participantIds: recipients }],
					},
				});
			const base = version(1, [], [CAMILA]);
			const mine = version(1, [ALVARO], [CAMILA]);
			keepUnsaved({ base, content: mine.content });
			const saves = serve(version(3, [ALVARO], [CAMILA]));
			const user = edit(version(2, [ALVARO], []));

			const choice = within(screen.getByRole("group", { name: "Quién ya pagó su parte" }));
			expect(choice.getByRole("radio", { name: /Guardado por.*Nadie/ })).toBeVisible();
			await user.click(choice.getByRole("radio", { name: /Tu cambio.*Camila \$2\.700/ }));
			await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
			expect(saves[0]).toMatchObject({
				version: 2,
				content: { initialPaidParticipantIds: [CAMILA] },
			});
		});

		it.each([true, false])(
			"asks when the corrected price has the same net amount and my paid choice is %s",
			async (paid) => {
				const version = (number: number, discount: number, paid: string[]) =>
					draftWith(number, {
						amountMinor: 9_000,
						initialPaidParticipantIds: paid,
						itemization: {
							discountMinor: 1_000,
							items: [
								{
									...bread,
									netAmountMinor: 6_000,
									originalAmountMinor: 6_000 + discount,
									lineDiscountMinor: discount,
									participantIds: [ALVARO, CAMILA],
								},
								{ ...meat, netAmountMinor: 4_000 },
							],
						},
					});
				const latest = version(2, 900, paid ? [] : [CAMILA]);
				const mine = paid ? [CAMILA] : [];
				const saves = serve({ conflict: latest }, version(3, 900, mine));
				const user = edit(version(1, 500, [CAMILA]));
				const price = screen.getByLabelText("Precio del producto 1");
				await user.clear(price);
				await user.type(price, "6900");
				const discount = screen.getByLabelText("Descuento del producto 1");
				await user.clear(discount);
				await user.type(discount, "900");
				expect(mark()).not.toBeChecked();
				if (paid) await user.click(mark());
				await user.click(save());
				const decision = () => screen.getByRole("group", { name: "Quién ya pagó su parte" });
				expect(decision()).toBeVisible();
				cleanup();
				edit(latest);
				await user.click(
					within(decision()).getByRole("radio", {
						name: paid ? /Tu cambio.*Camila \$2\.700/ : /Tu cambio.*Nadie/,
					}),
				);
				await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
				expect(saves[1]).toMatchObject({
					content: { initialPaidParticipantIds: mine },
					version: 2,
				});
			},
		);

		it("checks a selected pending amount after combining another line and a discount", async () => {
			const split = (owner: string, tea: number, discountMinor: number) => ({
				amountMinor: 10_000,
				itemization: {
					discountMinor,
					items: [
						{ ...bread, participantIds: [owner], netAmountMinor: 6_000 },
						{ ...meat, label: "Té", netAmountMinor: tea },
						{ ...bread, id: "fee", label: "Despacho", type: "charge" as const },
					],
				},
			});
			const base = draftWith(2, split(ALVARO, 4_000, 1_000));
			const chosen = split(CAMILA, 4_000, 1_000);
			// The saved share is still $1,000, but mixing both edits would turn $6,400 into $5,909.
			keepUnsaved({
				base,
				content: { ...base.content, ...chosen },
				extras: {
					pastedText: "",
					reopenedMarks: [],
					reviewedPayments: [{ participantId: CAMILA }],
				},
			});
			const renamed = {
				...chosen.itemization,
				items: chosen.itemization.items.map((item, index) =>
					index === 0 ? { ...item, label: "Pan integral" } : item,
				),
			};
			const saves = serve(draftWith(4, { ...chosen, itemization: renamed }));
			const user = edit(draftWith(3, split(ALVARO, 5_000, 2_000)));
			const mine = screen.getByRole("radio", { name: /Tu cambio.*Pendiente.*Camila \$6\.400/ });
			expect(
				screen.getByRole("radio", { name: /Guardado por.*Pendiente.*Camila \$1\.000/ }),
			).toBeVisible();
			await user.click(mine);
			await user.type(screen.getByLabelText("Nombre del producto 1"), " integral");
			expect(mine).toBeChecked();
			// An unfinished price invalidates the answer, even if it is later put back.
			const price = screen.getByLabelText("Precio del producto 1");
			await user.clear(price);
			await user.type(price, "6000");
			const restored = screen.getByRole("radio", { name: /Tu cambio.*Pendiente.*Camila \$6\.400/ });
			expect(restored).not.toBeChecked();
			await user.click(restored);
			await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
			expect(saves[0]).toMatchObject({ version: 3, content: { itemization: renamed } });
		});

		it("keeps a pending choice when only the attachment save succeeds after Back", async () => {
			const receiptFile = { contentType: "image/png", filename: "pan.png", sizeBytes: 25 };
			const original = draftWith(1, {
				...receipt([bread, meat]),
				initialPaidParticipantIds: [CAMILA],
			});
			const user = edit({ ...original, receipt: receiptFile });
			serve(null);
			await user.click(mark());
			await user.click(save());
			await screen.findByRole("alert");
			const reply = Promise.withResolvers<Response>();
			vi.stubGlobal("fetch", () => reply.promise);
			await user.click(screen.getByRole("button", { name: "Quitar comprobante" }));
			screen.getByRole("button", { name: "Quitar" }).focus();
			await user.keyboard("{Enter}");
			cleanup();
			await act(async () => reply.resolve(Response.json({ draft: { ...original, version: 2 } })));
			edit(
				draftWith(
					3,
					receipt([
						{ ...bread, netAmountMinor: 2_000 },
						{ ...meat, netAmountMinor: 4_000 },
					]),
				),
			);
			expect(
				screen.getByRole("radio", { name: /Tu cambio.*Pendiente.*Camila \$1\.000/ }),
			).toBeVisible();
			expect(
				screen.getByRole("radio", { name: /Guardado por.*Pendiente.*Camila \$2\.000/ }),
			).toBeVisible();
		});

		it.each(["rename", "removal"])(
			"asks before restoring a product name after an unanswered edit and a competing %s",
			async (change) => {
				const original = receipt([bread, meat]);
				const user = edit(draftWith(1, original));
				const other = draftWith(3, {
					...receipt(change === "removal" ? [meat] : [{ ...bread, label: "Pan integral" }, meat]),
					description: "Con fruta",
				});
				const saves = serve(
					null,
					{ conflict: other },
					draftWith(4, { ...original, description: "Con fruta" }),
				);
				const label = screen.getByLabelText("Nombre del producto 1");
				await user.type(label, " integral");
				await user.click(save());
				await screen.findByRole("alert");
				await user.clear(label);
				await user.type(label, "Pan");
				await user.click(save());
				await user.click(await screen.findByRole("radio", { name: /Tu cambio.*Pan/ }));
				await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
				expect(saves[2]).toMatchObject({
					version: 3,
					content: { itemization: original.itemization },
				});
				expect(description()).toHaveValue("Con fruta");
			},
		);

		it.each(["a rename", "a lost rename", "a missing name", "a zero global discount"])(
			"keeps the newer confirmed payment and prices with %s",
			async (scenario) => {
				const first = scenario === "a missing name" ? { ...bread, label: "" } : bread;
				const discountMinor = scenario === "a zero global discount" ? 0 : null;
				const named = (items: (typeof bread)[]) => ({
					...receipt(items),
					itemization: { items, discountMinor },
				});
				const latest = {
					...named([
						{ ...first, netAmountMinor: 2_000 },
						{ ...meat, netAmountMinor: 4_000 },
					]),
					initialPaidParticipantIds: [CAMILA],
				};
				const expected = named([
					{ ...bread, label: "Pan integral", netAmountMinor: 2_000 },
					{ ...meat, netAmountMinor: 4_000 },
				]);
				const saved = draftWith(2, latest);
				const lost = scenario === "a lost rename";
				const saves = serve(
					...(lost ? [null] : []),
					{ conflict: saved },
					draftWith(3, { ...latest, ...expected }),
				);
				const user = edit(draftWith(1, named([first, meat])));
				expect(save()).toBeDisabled();
				await user.type(
					screen.getByLabelText("Nombre del producto 1"),
					first.label ? " integral" : "Pan integral",
				);
				if (lost) {
					await user.click(save());
					await screen.findByRole("alert");
					await waitFor(() => expect(save()).toBeEnabled());
				}
				await user.click(save());
				const panel = await screen.findByRole("region", { name: /guardó cambios/ });
				expect(within(panel).queryAllByRole("radio")).toHaveLength(0);
				expect(panel).toHaveTextContent("Pan integral");
				expect(panel).toHaveTextContent(/Camila \$2\.000/);
				await user.click(within(panel).getByRole("button", { name: /Guardar mis cambios/ }));
				expect(saves.at(-1)).toMatchObject({
					version: 2,
					content: { itemization: expected.itemization, initialPaidParticipantIds: [CAMILA] },
				});
			},
		);

		it("keeps a reconfirmed payment in the comparison when a collaborator also renamed a product", async () => {
			const original = draftWith(1, {
				...receipt([bread, meat]),
				initialPaidParticipantIds: [CAMILA],
			});
			const user = edit(original);
			const payer = screen.getByLabelText("¿Quién pagó?");
			await user.selectOptions(payer, CAMILA);
			await user.selectOptions(payer, ALVARO);
			await user.click(mark());
			expect(mark()).toBeChecked();
			await user.type(description(), "Del sábado");
			cleanup();
			edit(draftWith(2, receipt([{ ...bread, label: "Pan integral" }, meat])));
			const choice = screen.getByRole("region", { name: /guardó cambios/ });
			expect(
				within(choice).getByRole("radio", { name: /Tu cambio.*Camila.*\$1\.000/ }),
			).toBeVisible();
			expect(within(choice).getByRole("radio", { name: /Guardado.*Nadie/ })).toBeVisible();
			expect(choice).toHaveTextContent("Nombre de la línea 1: Pan integral");
			// Keeping our payment must also preserve their independent rename.
			const saves = serve(
				draftWith(3, {
					...original.content,
					...receipt([{ ...bread, label: "Pan integral" }, meat]),
					description: "Del sábado",
				}),
			);
			await user.click(within(choice).getByRole("radio", { name: /Tu cambio/ }));
			await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
			expect(saves[0].content).toEqual({
				description: "Del sábado",
				initialPaidParticipantIds: [CAMILA],
			});
		});

		it("keeps a rejected payment choice through Back with a newer revision", async () => {
			const paid = draftWith(1, { ...receipt([bread, meat]), initialPaidParticipantIds: [CAMILA] });
			const pending = draftWith(2, receipt([bread, meat]));
			const refused = Response.json(
				{
					code: "VALIDATION_ERROR",
					message: "Revisa los datos del borrador.",
					errors: { expenseDate: ["La fecha no es válida."] },
				},
				{ status: 400 },
			);
			const response = Promise.withResolvers<Response>();
			const saves = serve({ conflict: pending }, response.promise);
			const user = edit(paid);
			await user.click(mark());
			await user.click(mark());
			await user.click(save());
			await user.click(await screen.findByRole("radio", { name: /Guardado por.*Nadie/ }));
			fireEvent.change(screen.getByLabelText("Fecha"), { target: { value: "0026-12-12" } });
			expect(screen.getByRole("region", { name: /guardó cambios/ })).toHaveTextContent(
				"0026-12-12 (fecha no válida)",
			);
			await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
			expect(saves[1]).toMatchObject({ version: 2, content: { expenseDate: "0026-12-12" } });
			await act(async () => response.resolve(refused));
			expect(await screen.findByText("La fecha no es válida.")).toBeVisible();
			expect(mark()).not.toBeChecked();
			expect(screen.getByLabelText("Fecha")).toHaveFocus();
			cleanup();
			edit({ ...paid, version: 3 });
			expect(screen.getByRole("radio", { name: /Tu cambio.*Nadie/ })).toBeVisible();
			expect(screen.getByRole("radio", { name: /Guardado por.*Camila.*\$1\.000/ })).toBeVisible();
			expect(screen.getByLabelText("Fecha")).toHaveValue("0026-12-12");
		});

		it.each([
			"the next conflict",
			"a rename while still editing",
			"Back during the save",
			"Back through an unrelated rename",
			"Back through a rename without a description",
		])("keeps an explicit saved-side payment choice through %s", async (when) => {
			const paid = draftWith(1, {
				...receipt([bread, meat]),
				initialPaidParticipantIds: [CAMILA],
			});
			const pending = draftWith(2, receipt([bread, meat]));
			const stillEditing = when === "a rename while still editing";
			const rename = stillEditing || when.startsWith("Back through");
			const empty = stillEditing || when.endsWith("without a description");
			const renamed = receipt([{ ...bread, label: "Pan integral" }, meat]);
			const newer = rename ? draftWith(3, renamed) : { ...paid, version: 3 };
			const reply = Promise.withResolvers<Response>();
			const saves = serve({ conflict: pending }, reply.promise);
			const user = edit(paid);
			await user.click(mark());
			await user.click(mark());
			if (!empty) await user.type(description(), "Con fruta");
			await user.click(save());
			await user.click(await screen.findByRole("radio", { name: /Guardado por.*Nadie/ }));
			await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
			expect(saves[1].version).toBe(2);
			expect(saves[1].content).toEqual(empty ? {} : { description: "Con fruta" });
			if (when.startsWith("Back")) {
				cleanup();
				edit(newer);
			}
			await act(async () =>
				reply.resolve(
					Response.json(
						{ code: "DRAFT_VERSION_CONFLICT", draft: newer, message: "" },
						{ status: 409 },
					),
				),
			);
			if (stillEditing) {
				const next = serve({
					conflict: draftWith(4, { ...renamed, initialPaidParticipantIds: [CAMILA] }),
				});
				await user.click(screen.getByRole("button", { name: /Guardar mis cambios/ }));
				expect(next[0]).toMatchObject({ version: 3, content: {} });
			} else if (rename) {
				expect(screen.queryByRole("region", { name: /guardó cambios/ })).not.toBeInTheDocument();
				expect(screen.getByLabelText("Nombre del producto 1")).toHaveValue("Pan integral");
				if (empty) {
					expect(save()).toBeEnabled();
					await user.type(description(), "Con fruta");
				}
				serve({ conflict: draftWith(4, { ...renamed, initialPaidParticipantIds: [CAMILA] }) });
				await user.click(save());
			}
			expect(description()).toHaveValue(stillEditing ? "" : "Con fruta");
			expect(await screen.findByRole("radio", { name: /Tu cambio.*Nadie/ })).toBeVisible();
			expect(screen.getByRole("radio", { name: /Guardado por.*Camila.*\$1\.000/ })).toBeVisible();
		});

		it.each([
			{ localPaid: false, description: "Con fruta", laterPaid: true },
			{ localPaid: true, description: "", laterPaid: false },
		])(
			"checks the chosen paid amount again when the next revision is paid=$laterPaid",
			async ({ localPaid, description: note, laterPaid }) => {
				const split = (version: number, amount: number, paid: boolean) =>
					draftWith(version, {
						...receipt([
							{ ...bread, netAmountMinor: amount },
							{ ...meat, netAmountMinor: 6_000 - amount },
						]),
						initialPaidParticipantIds: paid ? [CAMILA] : [],
					});
				const saved = split(2, 2_000, true);
				const other = split(3, 3_000, laterPaid);
				const saves = serve(
					{ conflict: saved },
					{ conflict: other },
					draftWith(4, {
						...saved.content,
						description: note || null,
					}),
				);
				const user = edit(split(1, 1_000, true));
				await user.click(mark());
				if (localPaid) await user.click(mark());
				if (note) await user.type(description(), note);
				await user.click(save());
				await user.click(
					await screen.findByRole("radio", { name: /Guardado por.*Camila \$2\.000/ }),
				);
				const confirm = () => screen.getByRole("button", { name: /Guardar lo elegido/ });
				await user.click(confirm());
				expect(saves[1].version).toBe(2);
				expect(saves[1].content).toEqual(note ? { description: note } : {});
				const chosen = await screen.findByRole("radio", { name: /Tu cambio.*Camila \$2\.000/ });
				expect(chosen).not.toBeChecked();
				expect(
					screen.getByRole("radio", {
						name: laterPaid ? /Guardado por.*Camila \$3\.000/ : /Guardado por.*Nadie/,
					}),
				).toBeVisible();
				await user.click(chosen);
				await user.click(confirm());
				expect(saves[2]).toMatchObject({
					version: 3,
					content: { itemization: saved.content.itemization, initialPaidParticipantIds: [CAMILA] },
				});
			},
		);

		it.each(["amount", "creditor"])(
			"asks again when a chosen pending share changes its %s",
			async (change) => {
				const pending = (amount: number) =>
					receipt([
						{ ...bread, netAmountMinor: amount },
						{ ...meat, netAmountMinor: 6_000 - amount },
					]);
				const newer =
					change === "amount" ? pending(3_000) : { ...pending(2_000), paidByParticipantId: CAMILA };
				const saves = serve(
					{ conflict: draftWith(2, pending(2_000)) },
					{ conflict: draftWith(3, newer) },
					draftWith(4, pending(2_000)),
				);
				const user = edit(draftWith(1, { ...pending(1_000), initialPaidParticipantIds: [CAMILA] }));
				await user.click(mark());
				await user.click(mark());
				await user.click(save());
				await user.click(await screen.findByRole("radio", { name: /Guardado por.*Nadie/ }));
				const confirm = () => screen.getByRole("button", { name: /Guardar lo elegido/ });
				await user.click(confirm());
				expect(saves[1]).toMatchObject({ version: 2, content: {} });
				const chosen = await screen.findByRole("radio", {
					name: /Tu cambio.*Pendiente.*Camila \$2\.000/,
				});
				expect(
					screen.getByRole("radio", {
						name:
							change === "amount"
								? /Guardado por.*Pendiente.*Camila \$3\.000/
								: /Guardado por.*Pagó.*Camila/,
					}),
				).toBeVisible();
				await user.click(chosen);
				await user.click(confirm());
				expect(saves[2]).toMatchObject({
					version: 3,
					content:
						change === "amount"
							? { itemization: pending(2_000).itemization }
							: { paidByParticipantId: ALVARO },
				});
			},
		);

		it.each(["description", "product name"])(
			"combines a reconfirmed amount with another editor's %s",
			async (field) => {
				const label = field === "description" ? "Pan" : "Pan integral";
				const theirs = {
					...receipt([{ ...bread, label }, meat]),
					description: field === "description" ? "Con fruta" : null,
					initialPaidParticipantIds: [CAMILA],
				};
				const expected = receipt([
					{ ...bread, label, netAmountMinor: 2_000 },
					{ ...meat, netAmountMinor: 4_000 },
				]);
				const saves = serve(
					{ conflict: draftWith(2, theirs) },
					draftWith(3, { ...theirs, ...expected }),
				);
				const user = edit(
					draftWith(1, { ...receipt([bread, meat]), initialPaidParticipantIds: [CAMILA] }),
				);
				for (const [index, value] of ["2000", "4000"].entries()) {
					const input = screen.getByLabelText("Precio del producto " + (index + 1));
					await user.clear(input);
					await user.type(input, value);
				}
				await user.click(mark());
				await user.click(save());
				const comparison = await screen.findByRole("region", { name: /guardó cambios/ });
				expect(within(comparison).queryAllByRole("radio")).toHaveLength(0);
				expect(comparison).toHaveTextContent(
					field === "description" ? "Con fruta" : "Pan integral",
				);
				await user.click(within(comparison).getByRole("button", { name: /Guardar mis cambios/ }));
				expect(saves[1].content).toEqual({
					// The web editor sends an explicit null for lines without product details.
					itemization: {
						...expected.itemization,
						items: expected.itemization.items.map((item) => ({ ...item, product: null })),
					},
					initialPaidParticipantIds: [CAMILA],
				});
			},
		);

		it("keeps a collaborator's payment change when both editors only renamed a product", () => {
			const base = draftWith(1, { ...receipt([bread, meat]), initialPaidParticipantIds: [CAMILA] });
			const renamed = receipt([{ ...bread, label: "Pan integral" }, meat]);
			keepUnsaved({ base, content: { ...base.content, ...renamed, description: "Del sábado" } });
			edit(draftWith(2, renamed));
			expect(screen.queryByRole("region", { name: /guardó cambios/ })).not.toBeInTheDocument();
			expect(mark()).not.toBeChecked();
			expect(description()).toHaveValue("Del sábado");
		});

		it("keeps an unassigned payment through an unrelated save until explicitly unchecked", async () => {
			const draft = draftWith(1, {
				...receipt([{ ...meat, netAmountMinor: 6_000 }]),
				initialPaidParticipantIds: [CAMILA],
			});
			const revised = draftWith(2, { ...draft.content, description: "Del sábado" });
			const saves = serve(
				revised,
				draftWith(3, { ...revised.content, initialPaidParticipantIds: [] }),
			);
			const user = edit(draft);
			expect(mark()).toBeChecked();
			expect(mark()).toHaveAccessibleDescription(/Quita la marca/);
			await user.type(description(), "Del sábado");
			await user.click(save());
			await screen.findByText("Borrador guardado.");
			expect(saves[0].content).toEqual({ description: "Del sábado" });
			await user.click(mark());
			await user.click(save());
			expect(saves[1].content).toEqual({ initialPaidParticipantIds: [] });
		});

		it("distinguishes the net amounts of two versions of the same discounted line", async () => {
			const printed = { ...bread, originalAmountMinor: 4_900, lineDiscountMinor: 900 };
			const withNet = (netAmountMinor: number | null) => ({
				itemization: { discountMinor: null, items: [{ ...printed, netAmountMinor }] },
			});
			const base = draftWith(1, withNet(null));
			keepUnsaved({ base, content: draftWith(1, withNet(4_000)).content });
			edit(draftWith(2, withNet(3_900)));
			const choices = within(await screen.findByRole("group", { name: "Línea 1" }));
			expect(choices.getByRole("radio", { name: /Tu cambio/ })).toHaveAccessibleName(/\$4\.000/);
			expect(choices.getByRole("radio", { name: /Guardado por/ })).toHaveAccessibleName(
				/\$3\.900.*sin terminar/i,
			);
		});

		it("never moves a paid mark to another amount, even after saving without the person", async () => {
			const saves = serve(
				draftWith(2, receipt([meat])),
				draftWith(3, receipt([{ ...meat, participantIds: [CAMILA], netAmountMinor: 6_000 }])),
			);
			const user = edit(draftWith(1, receipt([bread, meat])));
			await user.click(mark());
			await user.click(screen.getByRole("button", { name: "Quitar producto 1: Pan" }));
			expect(
				screen.getByText(/Camila había pagado \$1\.000 y ya no tiene una parte/),
			).toBeVisible();
			await user.click(save());
			await screen.findByText("Borrador guardado.");
			await user.click(screen.getByRole("button", { name: /Personas del producto 1/ }));
			// jsdom has no popovers, so it takes the open picker for a hidden one.
			const picker = within(
				screen.getByText("Carne es para…").closest<HTMLElement>('[role="dialog"]')!,
			);
			await user.click(picker.getByLabelText("Alvaro"));
			await user.click(picker.getByLabelText("Camila"));
			await user.keyboard("{Enter}");
			expect(mark()).not.toBeChecked();
			expect(mark()).toBeDisabled();
			expect(mark()).toHaveAccessibleDescription(/Completa la división/);
			const price = screen.getByLabelText("Precio del producto 1");
			await user.clear(price);
			await user.type(price, "6000");
			expect(mark()).toBeEnabled();
			expect(mark()).toHaveAccessibleDescription(/había pagado \$1\.000.*Confirma de nuevo/);
			await user.click(save());
			await waitFor(() => expect(saves).toHaveLength(2));
			for (const { content } of saves)
				expect(content.initialPaidParticipantIds ?? []).not.toContain(CAMILA);
		});

		it("says again who paid when the division changes but the marked people do not", async () => {
			const cheese = { id: "cheese", label: "Queso", netAmountMinor: 2_000 };
			const three = receipt([bread, meat, { ...cheese, participantIds: [CAMILA] }]);
			const marked = { ...three, amountMinor: 8_000, initialPaidParticipantIds: [CAMILA] };
			const saves = serve(draftWith(2, { ...marked, ...receipt([bread, meat]) }));
			const user = edit(draftWith(1, marked));
			await user.click(screen.getByRole("button", { name: "Quitar producto 3: Queso" }));
			expect(mark()).not.toBeChecked();
			expect(mark()).toBeDisabled();
			const receiptTotal = screen.getByLabelText("Total de la boleta (CLP)");
			await user.clear(receiptTotal);
			await user.type(receiptTotal, "6000");
			await user.click(mark());
			await user.click(save());
			await waitFor(() => expect(saves).toHaveLength(1));
			expect(saves[0].content.itemization?.items).toHaveLength(2);
			expect(saves[0].content.initialPaidParticipantIds).toEqual([CAMILA]);
		});

		it("keeps a mark through a lost answer, and takes it back when someone else paid", async () => {
			const content = { ...receipt([bread, meat]), initialPaidParticipantIds: [CAMILA] };
			const saves = serve(null, draftWith(2, { ...content, name: "Feria libre" }));
			const people = [
				...participants,
				{ id: "participant_trinidad", name: "Trinidad", slug: "trinidad", sortOrder: 3 },
			];
			const user = edit(draftWith(1, receipt([bread, meat])), people);
			await user.click(mark());
			await user.type(name(), " libre");
			await user.click(save());
			await screen.findByRole("alert");
			expect(mark()).toBeChecked();
			await waitFor(() => expect(save()).toBeEnabled());
			await user.click(save());
			await screen.findByText("Borrador guardado.");
			expect(saves[1].content).toMatchObject({ initialPaidParticipantIds: [CAMILA] });
			await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), "participant_trinidad");
			expect(mark()).not.toBeChecked();
			expect(mark()).toHaveAccessibleDescription(/a Alvaro, pero ahora el gasto lo pagó Trinidad/);
			// The explanation is still there after Back.
			cleanup();
			edit(draftWith(2, content), people);
			expect(mark()).toHaveAccessibleDescription(/a Alvaro/);
			const price = screen.getByLabelText("Precio del producto 1");
			await user.clear(price);
			expect(mark()).toBeDisabled();
			expect(mark()).toHaveAccessibleDescription(/Completa la división/);
			expect(mark()).not.toHaveAccessibleDescription(/Confirma de nuevo/);
			await user.type(price, "1000");
			expect(mark()).toBeEnabled();
			expect(mark()).toHaveAccessibleDescription(/Confirma de nuevo/);
		});

		it("holds the review, a conflict and Back until pasted text is added or discarded", async () => {
			const other = draftWith(2, { ...receipt([bread, meat]), name: "Mercado" });
			const saves = serve({ conflict: other });
			const user = edit(draftWith(1, receipt([bread, meat])));
			const toggle = () => screen.getByRole("button", { name: /^Pegar\s*líneas/ });
			await user.type(name(), " libre");
			await user.click(save());
			await screen.findByRole("region", { name: /guardó cambios/ });
			await user.click(toggle());
			await user.type(paste(), "Queso 990");
			await user.click(toggle());
			expect(toggle()).toHaveAccessibleName(/hay texto sin agregar/);
			await user.click(screen.getByRole("button", { name: "Descartar mis cambios" }));
			await screen.findByText("Estás viendo la última versión guardada.");
			expect(name()).toHaveValue("Mercado");
			expect(paste()).toHaveValue("Queso 990");

			await user.click(toggle());
			await user.click(screen.getByRole("button", { name: /Guardar y revisar/ }));
			expect(paste()).toHaveFocus();
			cleanup();
			edit(other);
			expect(screen.getByText(/Recuperamos el texto de la boleta/)).toBeVisible();
			expect(paste()).toHaveValue("Queso 990");
			await user.click(screen.getByRole("button", { name: "Descartar cambios" }));
			expect(screen.queryByRole("textbox", { name: /Pega o escribe/ })).not.toBeInTheDocument();
			expect(JSON.stringify(saves)).not.toContain("Queso");
		});

		it("takes a mark back when that person is chosen as payer by mistake", async () => {
			const draft = draftWith(1, {
				...receipt([bread, meat]),
				initialPaidParticipantIds: [CAMILA],
			});
			const user = edit(draft);
			const payer = screen.getByLabelText("¿Quién pagó?");
			await user.selectOptions(payer, CAMILA);
			// Nobody owes a part to themselves, so there is nothing to confirm yet.
			expect(screen.queryByText(/Camila había pagado/)).not.toBeInTheDocument();
			await user.selectOptions(payer, ALVARO);
			expect(mark()).not.toBeChecked();
			expect(mark()).toHaveAccessibleDescription(/había pagado \$1\.000.*Confirma de nuevo/);
			await user.click(mark());
			expect(mark()).not.toHaveAccessibleDescription();
		});

		const TRINIDAD = "participant_trinidad";
		const trinidad = { id: TRINIDAD, name: "Trinidad", slug: "trinidad", sortOrder: 3 };

		it.each(["saving", "Back"])(
			"never gives a line for everyone to someone its author did not see, on %s",
			async (path) => {
				const tea = { id: "tea", label: "Té", netAmountMinor: 5_000 };
				const version = (number: number, participantIds: string[], people?: string[]) =>
					draftWith(number, {
						amountMinor: 5_000,
						itemization: { discountMinor: null, items: [{ ...tea, participantIds: people }] },
						participantIds,
					});
				const base = version(1, [ALVARO, CAMILA], [ALVARO]);
				const other = { ...version(2, [CAMILA, TRINIDAD], [ALVARO]), updatedByName: "Camila" };
				const merged = version(3, [ALVARO, CAMILA]);
				const saves = path === "saving" ? serve({ conflict: other }, merged) : serve(merged);
				const people = [...participants, trinidad];
				const user = edit(base, people);
				await user.click(screen.getByRole("button", { name: /Personas del producto 1/ }));
				const picker = within(
					screen.getByText("Té es para…").closest<HTMLElement>('[role="dialog"]')!,
				);
				await user.click(picker.getByLabelText(/^Todos/));
				await user.keyboard("{Enter}");
				if (path === "saving") await user.click(save());
				else {
					cleanup();
					edit(other, people);
				}
				const choice = await screen.findByRole("group", { name: "Entre quiénes y cómo se divide" });
				expect(within(choice).getByRole("radio", { name: /Guardado por/ })).toHaveAccessibleName(
					/Participan:\s*Camila, Trinidad.*Té · Producto · \$5\.000 · Alvaro$/,
				);
				await user.click(
					within(choice).getByRole("radio", { name: /Té · .* · Todos \(Alvaro, Camila\)$/ }),
				);
				await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
				await screen.findByText(/Borrador guardado\. También/);
				expect(saves.at(-1)).toMatchObject({
					content: { participantIds: [ALVARO, CAMILA] },
					version: 2,
				});
				expect(saves.at(-1)?.content.itemization?.items[0].participantIds).toBeUndefined();
			},
		);

		it("distinguishes a former and a current namesake on the receipt buttons without opening the picker", () => {
			const draft = draftWith(1, receipt([bread, { ...meat, participantIds: [TRINIDAD] }]));
			draft.participants.push({ ...trinidad, name: "Camila", active: false });
			edit(draft);
			expect(screen.getByRole("button", { name: /Personas del producto 1/ })).toHaveTextContent(
				/^Camila$/,
			);
			const former = screen.getByRole("button", { name: /Personas del producto 2/ });
			expect(former).toHaveAccessibleName(/Camila .*ya no está/);
			expect(former).toHaveTextContent(/Camila .*salió/);
		});

		it("identifies namesakes consistently in the picker and both sides of a line conflict", async () => {
			const people = [...participants, { ...trinidad, name: "Camila" }];
			const latest = draftWith(2, {
				...receipt([{ ...meat, participantIds: [TRINIDAD] }]),
			});
			serve({ conflict: latest });
			const user = edit(draftWith(1, receipt([meat])), people);
			await user.click(screen.getByRole("button", { name: /Personas del producto 1/ }));
			const picker = within(
				screen.getByText("Carne es para…").closest<HTMLElement>('[role="dialog"]')!,
			);
			await user.click(picker.getByLabelText("Alvaro"));
			await user.click(picker.getByLabelText("Camila (1)"));
			expect(picker.getByLabelText("Camila (2)")).not.toBeChecked();
			await user.keyboard("{Enter}");
			await user.click(save());
			const choices = within(await screen.findByRole("group", { name: "Línea 1" }));
			expect(choices.getByRole("radio", { name: /Tu cambio/ })).toHaveAccessibleName(
				/Camila \(1\)/,
			);
			expect(choices.getByRole("radio", { name: /Guardado por/ })).toHaveAccessibleName(
				/Camila \(2\)/,
			);
		});

		it.each(["reorder", "independent insertions"])(
			"shows who receives the remainder after %s",
			(change) => {
				const tea = { ...meat, netAmountMinor: 1_000, label: "Té" };
				const version = (number: number, items: (typeof bread)[]) =>
					draftWith(number, {
						...receipt(items),
						amountMinor: 1_999,
						itemization: { discountMinor: 1, items },
					});
				const inserted = change === "independent insertions";
				const base = version(1, inserted ? [bread] : [bread, tea]);
				const mine = inserted
					? [bread, { ...tea, id: "my-tea" }]
					: [{ ...bread, label: "Pan amasado" }, tea];
				keepUnsaved({ base, content: version(1, mine).content });
				edit(version(2, [tea, bread]));
				expect(screen.getByRole("radio", { name: /Tu cambio/ })).toHaveAccessibleName(
					/Posición 1:\s*Pan.*Posición 2:\s*Té.*Alvaro \$1\.000.*Camila \$999/,
				);
				expect(screen.getByRole("radio", { name: /Guardado por/ })).toHaveAccessibleName(
					/Posición 1:\s*Té.*Posición 2:\s*Pan.*Alvaro \$999.*Camila \$1\.000/,
				);
			},
		);

		it("withholds partial totals when a reordered product still needs recipients", () => {
			const tea = { ...meat, label: "Té", netAmountMinor: 1_000, participantIds: [] };
			const version = (number: number, items: (typeof bread)[]) =>
				draftWith(number, {
					...receipt(items),
					amountMinor: 1_800,
					itemization: { discountMinor: 200, items },
					initialPaidParticipantIds: [CAMILA],
				});
			const base = version(1, [bread, tea]);
			keepUnsaved({ base, content: version(1, [{ ...bread, label: "Pan amasado" }, tea]).content });
			edit(version(2, [tea, bread]));
			const option = screen.getByRole("radio", { name: /Guardado por/ });
			expect(option).toHaveAccessibleName(/Posición 1:\s*Té.*Nadie.*Por persona:\s*Faltan datos/);
			expect(option).toHaveAccessibleName(/Ya pagó su parte:\s*Camila/);
			expect(option).not.toHaveAccessibleName(/Camila \$/);
		});

		it("shows who owes each line when a paid mark joins the whole split in one choice", async () => {
			const tea = { id: "tea", label: "Té", netAmountMinor: 5_000 };
			const version = (owner: string) =>
				draftWith(1, {
					...receipt([bread, { ...tea, participantIds: [owner] }]),
					initialPaidParticipantIds: [CAMILA],
				});
			const base = version(CAMILA);
			keepUnsaved({ base, content: version(TRINIDAD).content });
			edit(
				draftWith(2, {
					...base.content,
					itemization: {
						discountMinor: 600,
						items: [
							bread,
							{ ...tea, participantIds: [ALVARO] },
							{ ...bread, id: "rice", label: "Arroz", netAmountMinor: 600 },
						],
					},
				}),
				[...participants, trinidad],
			);
			const choice = screen.getByRole("group", { name: "Monto, división y quién ya pagó" });
			const mine = within(choice).getByRole("radio", { name: /Tu cambio/ });
			const theirs = within(choice).getByRole("radio", { name: /Guardado por/ });
			expect(mine).toHaveAccessibleName(/Té · Producto · \$5\.000 · Trinidad/);
			expect(mine).toHaveAccessibleName(/Descuento global:\s*\$0/);
			expect(mine).toHaveAccessibleName(/No incluye:\s*Arroz \$600/);
			expect(theirs).toHaveAccessibleName(/Té · Producto · \$5\.000 · Alvaro/);
			expect(theirs).toHaveAccessibleName(/Arroz · Producto · \$600 · Camila/);
			expect(theirs).toHaveAccessibleName(/Descuento global:\s*\$600/);
			for (const option of [mine, theirs]) {
				expect(option).toHaveAccessibleName(/Ya pagó su parte:\s*Camila/);
				// What both versions share is left out.
				expect(option).not.toHaveAccessibleName(/Pan/);
			}
		});

		describe("left in «Por productos» while another split is chosen", () => {
			const equal = () => screen.getByRole("radio", { name: /Partes iguales/ });
			const products = () => screen.getByRole("radio", { name: /Por productos/ });
			const discount = () => screen.getByLabelText("Descuento de la boleta");
			const price = () => screen.getByLabelText("Precio del producto 1");

			afterEach(() => vi.restoreAllMocks());

			it.each([true, false])(
				"asks whose «Todos» to use on return after the people changed (keep original: %s)",
				async (original) => {
					const people = [...participants, trinidad];
					const saves = serve();
					let user = edit(draftWith(1), people);
					await user.click(products());
					await user.type(screen.getByLabelText("Nombre del producto 1"), "Queso");
					await user.type(price(), "6000");
					await user.click(equal());
					cleanup();
					user = edit(draftWith(2, { participantIds: [CAMILA, TRINIDAD] }), people);
					await user.click(products());
					const decision = within(screen.getByRole("dialog", { name: /«Todos»/ }));
					expect(saves).toHaveLength(0);
					await user.click(
						decision.getByRole("button", {
							name: original ? /Alvaro, Camila/ : /Camila, Trinidad/,
						}),
					);
					expect(products()).toBeChecked();
					expect(screen.getByLabelText("Nombre del producto 1")).toHaveValue("Queso");
					await user.click(save());
					expect(saves[0].version).toBe(2);
					expect(saves[0].content.participantIds ?? [CAMILA, TRINIDAD]).toEqual(
						original ? [ALVARO, CAMILA] : [CAMILA, TRINIDAD],
					);
					expect(saves[0].content.itemization?.items[0]).toMatchObject({
						label: "Queso",
						netAmountMinor: 6_000,
					});
				},
			);

			it("brings back a line with an unreadable price after Back", async () => {
				const saves = serve(draftWith(2, { description: "Fruta" }));
				let user = edit(draftWith(1));
				await user.click(products());
				await user.type(screen.getByLabelText("Nombre del producto 1"), "Queso");
				await user.type(price(), "12,50");
				await user.click(equal());
				cleanup();
				user = edit(draftWith(1));
				expect(screen.getByText(/Recuperamos lo que escribiste de la boleta/)).toBeVisible();
				expect(equal()).toBeChecked();
				// A hidden amount does not block another split.
				expect(save()).toBeDisabled();
				await user.click(products());
				expect(screen.getByLabelText("Nombre del producto 1")).toHaveValue("Queso");
				expect(price()).toHaveValue("12,50");

				// Saving without the lines is a decision, and then they are gone for good.
				await user.click(equal());
				await user.type(description(), "Fruta");
				const ask = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
				await user.click(save());
				expect(saves).toEqual([]);
				ask.mockReturnValueOnce(true);
				await user.click(save());
				await screen.findByText("Borrador guardado.");
				expect(saves.map(({ content }) => content)).toEqual([{ description: "Fruta" }]);
				cleanup();
				user = edit(draftWith(2, { description: "Fruta" }));
				expect(screen.queryByText(/Recuperamos/)).not.toBeInTheDocument();
				await user.click(products());
				expect(screen.getByLabelText("Nombre del producto 1")).toHaveValue("");
			});

			it.each(["2.000", "12,50"])("keeps a receipt discount of %s without lines", async (text) => {
				const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
				const saves = serve();
				let user = edit(draftWith(1));
				await user.click(products());
				await user.type(discount(), text);
				await user.click(equal());
				expect(
					screen.getByText(/El descuento que escribiste sigue en «Por productos»/),
				).toBeVisible();
				await user.type(description(), "Fruta");
				await user.click(save());
				expect(ask).toHaveBeenCalledWith(expect.stringContaining("descuento"));
				expect(saves).toEqual([]);
				cleanup();
				user = edit(draftWith(1));
				await user.click(products());
				expect(discount()).toHaveValue(text);

				await user.click(equal());
				await user.click(screen.getByRole("button", { name: "Descartar cambios" }));
				await user.click(products());
				expect(discount()).toHaveValue("");
			});

			it.each([true, false])(
				"keeps the lines beside a newer version, and asks before its receipt replaces them: %s",
				async (agrees) => {
					const ask = vi.spyOn(window, "confirm").mockReturnValue(agrees);
					serve();
					let user = edit(draftWith(1));
					await user.click(products());
					await user.type(screen.getByLabelText("Nombre del producto 1"), "Queso");
					await user.click(equal());
					cleanup();
					user = edit(draftWith(2, { description: "Fruta" }));
					expect(description()).toHaveValue("Fruta");
					expect(
						screen.getByText(/La línea que escribiste sigue en «Por productos»/),
					).toBeVisible();
					cleanup();
					user = edit(draftWith(3, receipt([meat])));
					await user.click(screen.getByRole("button", { name: "Cargar versión guardada" }));
					expect(ask).toHaveBeenCalledOnce();
					if (agrees) {
						expect(screen.getByLabelText("Nombre del producto 1")).toHaveValue("Carne");
						return;
					}
					await user.click(products());
					expect(screen.getByLabelText("Nombre del producto 1")).toHaveValue("Queso");
				},
			);

			it("does not ask about stored lines when the other version of the receipt is chosen", async () => {
				const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
				serve();
				const user = edit(draftWith(1, receipt([bread, meat])));
				await user.click(screen.getByRole("button", { name: "Agregar producto" }));
				await user.click(equal());
				cleanup();
				edit(draftWith(2, receipt([bread, { ...meat, netAmountMinor: 4_000 }])));
				await user.click(screen.getByRole("radio", { name: /Guardado por/ }));
				await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
				expect(ask).not.toHaveBeenCalled();
				expect(screen.getByLabelText("Precio del producto 2")).toHaveValue("4.000");
			});

			it("drops the lines left out of a save that finishes after Back", async () => {
				vi.spyOn(window, "confirm").mockReturnValue(true);
				const delayed = Promise.withResolvers<Response>();
				serve(delayed.promise);
				const saved = draftWith(2, { description: "Fruta" });
				const user = edit(draftWith(1));
				await user.click(products());
				await user.type(screen.getByLabelText("Nombre del producto 1"), "Queso");
				await user.click(equal());
				await user.type(description(), "Fruta");
				await user.click(save());
				cleanup();
				await act(async () => delayed.resolve(Response.json({ draft: saved })));
				edit(saved);
				expect(screen.queryByText(/Recuperamos|sigue en «Por productos»/)).not.toBeInTheDocument();
			});
		});
	});

	it("keeps a former member's selected share through an interrupted merge and Back", async () => {
		const active = participants.slice(0, 1);
		const earlier = draftWith(1, {
			splitMode: "custom",
			shareAllocations: [
				{ participantId: ALVARO, shareAmountMinor: 8_000 },
				{ participantId: CAMILA, shareAmountMinor: 12_000 },
			],
		});
		earlier.participants[1].active = false;
		const newer = draftWith(2, { participantIds: [ALVARO] });
		newer.participants = earlier.participants.slice(0, 1);
		const chosen = { ...earlier.content, amountMinor: 21_000 };
		const saves = serve({ conflict: newer }, null, draftWith(3, chosen));
		const user = edit(earlier, active);
		await user.clear(total());
		await user.type(total(), "21000");
		await user.click(save());
		await user.click(await screen.findByRole("radio", { name: /Tu cambio/ }));
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		await screen.findByRole("alert");
		const formerShare = () => screen.getByLabelText(/Monto de Camila .*ya no está/);
		expect(formerShare()).toHaveValue("12000");
		cleanup();
		edit(newer, active);
		expect(formerShare()).toHaveValue("12000");
		await user.click(save());
		await screen.findByText("Borrador guardado.");
		expect(saves.at(-1)?.content.shareAllocations).toEqual(chosen.shareAllocations);
	});

	it("keeps a member who joined since opening the page eligible to pay after an interrupted merge", async () => {
		const earlier = draftWith(1, { participantIds: [ALVARO] });
		earlier.participants = earlier.participants.slice(0, 1);
		const newer = draftWith(2, {
			name: "Otra compra",
			splitMode: "custom",
			shareAllocations: [
				{ participantId: ALVARO, shareAmountMinor: 8_000 },
				{ participantId: CAMILA, shareAmountMinor: 12_000 },
			],
		});
		serve({ conflict: newer }, null);
		const active = participants.slice(0, 1);
		const user = edit(earlier, active);
		await user.type(name(), " libre");
		await user.click(save());
		await user.click(await screen.findByRole("radio", { name: /Tu cambio.*Feria libre/ }));
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		await screen.findByRole("alert");
		const checkMember = () => {
			expect(screen.getByLabelText("Monto de Camila")).toHaveValue("12000");
			expect(
				within(screen.getByLabelText("¿Quién pagó?")).getByRole("option", { name: "Camila" }),
			).toBeInTheDocument();
		};
		checkMember();
		cleanup();
		edit(earlier, active);
		checkMember();
	});

	it("lets a reviewer correct or clear the document details supplied with a draft", async () => {
		const draft = draftWith(1, {
			merchantRut: "12345678-0",
			receiptType: "Boleta",
			folio: "000317",
		});
		const review = render(
			<DraftSummary
				draft={draft}
				names={participantNames(participants)}
				review={{ ready: false, errors: { merchantRut: ["RUT del comercio inválido."] } }}
			/>,
		);
		expect(screen.getByRole("link", { name: /RUT del comercio inválido/ })).toHaveAttribute(
			"href",
			"/expenses/drafts/draft-1/edit#merchantRut",
		);
		for (const detail of ["12345678-0", "Boleta", "000317"])
			expect(review.container).toHaveTextContent(detail);
		review.unmount();

		const changes = { merchantRut: "12.345.678-5", receiptType: "Factura", folio: null };
		const saves = serve(draftWith(2, changes));
		const user = edit(draft);
		const rut = screen.getByLabelText(/RUT del comercio/);
		expect(rut).toHaveValue("12345678-0");
		await user.clear(rut);
		await user.type(rut, changes.merchantRut);
		await user.clear(screen.getByLabelText(/Folio/));
		const type = screen.getByLabelText(/Tipo de documento/);
		await user.clear(type);
		await user.type(type, changes.receiptType);
		await user.click(save());
		expect(saves[0]?.content).toEqual(changes);
	});

	it("keeps an unassigned mark when someone else leaves and rejoins the split", async () => {
		const trinidad = {
			id: "participant_trinidad",
			name: "Trinidad",
			slug: "trinidad",
			sortOrder: 3,
		};
		const user = edit(draftWith(1, { initialPaidParticipantIds: [trinidad.id] }), [
			...participants,
			trinidad,
		]);
		const camila = screen.getByRole("checkbox", { name: "Camila" });
		await user.click(camila);
		await user.click(camila);
		await user.click(screen.getByRole("checkbox", { name: "Trinidad" }));
		expect(screen.getByRole("checkbox", { name: /Trinidad\s*\$6\.666/ })).toBeChecked();
	});

	it.each([{ amounts: [] }, { amounts: [0, 5_000] }, { amounts: [0] }])(
		"keeps $amounts separate from a temporary payer remainder",
		async ({ amounts }) => {
			const shareAllocations = [
				{ participantId: ALVARO, shareAmountMinor: 6_000 },
				...amounts.map((shareAmountMinor) => ({ participantId: CAMILA, shareAmountMinor })),
			];
			const draft = draftWith(1, { amountMinor: 6_000, splitMode: "open", shareAllocations });
			const saves = serve(draftWith(2, { ...draft.content, description: "Cena" }));
			const user = edit(draft);
			const payer = screen.getByLabelText("¿Quién pagó?");
			await user.selectOptions(payer, CAMILA);
			await user.selectOptions(payer, ALVARO);
			expect(screen.getByLabelText("Monto de Camila")).toHaveValue(amounts.length === 1 ? "0" : "");
			await user.type(description(), "Cena");
			await user.click(save());
			expect(saves[0].content).toEqual({ description: "Cena" });
		},
	);

	it("clears dormant amounts when switching back to manual with both amounts blank", async () => {
		const base = draftWith(1, {
			expenseDate: "2026-02-01",
			kindId: "groceries",
			amountMinor: 9_000,
			splitMode: "custom",
			shareAllocations: [
				{ participantId: ALVARO, shareAmountMinor: 6_300 },
				{ participantId: CAMILA, shareAmountMinor: 2_700 },
			],
			initialPaidParticipantIds: [CAMILA],
		});
		const equal = draftWith(2, { ...base.content, splitMode: "equal" });
		const cleared = draftWith(3, {
			...base.content,
			shareAllocations: [],
			initialPaidParticipantIds: [],
		});
		const saves = serve({ conflict: equal }, cleared);
		const user = edit(base);
		await user.clear(screen.getByLabelText("Monto de Alvaro"));
		await user.clear(screen.getByLabelText("Monto de Camila"));
		await user.click(save());
		await user.click(await screen.findByRole("radio", { name: /Tu cambio/ }));
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		const saved = { ...equal.content, ...ExpenseDraftPatchSchema.parse(saves[1].content) };
		expect(saved).toEqual(cleared.content);
		const converted = draftToExpenseInput(saved);
		expect(
			"input" in converted && ExpenseCreateInputSchema.safeParse(converted.input),
		).toMatchObject({
			success: false,
			error: { issues: [{ path: ["shareAllocations"] }] },
		});
	});

	it("keeps a submitted open share when the total changes before the reply", async () => {
		const delayed = Promise.withResolvers<Response>();
		const base = draftWith(1);
		const saves = serve(delayed.promise, null);
		const user = edit(base);
		await user.click(screen.getByRole("radio", { name: /Cuenta abierta/ }));
		await user.click(save());
		await user.clear(total());
		await user.type(total(), "30000");
		const saved = draftWith(2, {
			...base.content,
			...ExpenseDraftPatchSchema.parse(saves[0].content),
		});
		await act(async () => delayed.resolve(Response.json({ draft: saved })));
		expect(screen.getByLabelText("Monto de Camila")).toHaveValue("10000");
		await user.click(save());
		expect(saves[1].content.shareAllocations).toEqual([
			{ participantId: ALVARO, shareAmountMinor: 20_000 },
			{ participantId: CAMILA, shareAmountMinor: 10_000 },
		]);
	});

	it("does not turn an automatic split without a total into a saved zero", async () => {
		const base = draftWith(1, { amountMinor: null });
		const open = draftWith(2, { ...base.content, splitMode: "open" });
		const saves = serve(open, null);
		const user = edit(base);
		await user.click(screen.getByRole("radio", { name: /Cuenta abierta/ }));
		expect(screen.getByLabelText("Monto de Camila")).toHaveValue("");
		await user.type(total(), "9000");
		expect(screen.getByLabelText("Monto de Camila")).toHaveValue("4500");
		await user.clear(total());
		await user.click(save());
		await screen.findByText("Borrador guardado.");
		expect(saves[0].content).toEqual({ splitMode: "open", shareAllocations: [] });
		await user.type(total(), "20000");
		expect(screen.getByLabelText("Monto de Camila")).toHaveValue("");
		expect(screen.getByText(/Completa los montos en blanco/)).toBeVisible();
		await user.click(save());
		expect(saves[1].content.shareAllocations).toEqual([
			{ participantId: ALVARO, shareAmountMinor: 20_000 },
		]);
	});

	it("keeps a missing manual amount separate from an explicit zero", async () => {
		const first = { participantId: ALVARO, shareAmountMinor: 20_000 };
		const draft = draftWith(1, { splitMode: "custom", shareAllocations: [first] });
		const allocations = [first, { participantId: CAMILA, shareAmountMinor: 0 }];
		const saves = serve(draftWith(2, { splitMode: "custom", shareAllocations: allocations }));
		const user = edit(draft);
		const camila = screen.getByRole("checkbox", { name: "Camila" });
		await user.click(camila);
		await user.click(camila);
		const share = screen.getByLabelText("Monto de Camila");
		expect(share).toHaveValue("");
		expect(screen.getByRole("checkbox", { name: /Camila.*Por revisar/ })).toBeDisabled();
		expect(save()).toBeDisabled();
		await user.type(share, "1");
		await user.clear(share);
		expect(save()).toBeDisabled();
		await user.type(share, "0");
		expect(screen.getByRole("checkbox", { name: /Camila.*\$0/ })).toBeDisabled();
		await user.click(save());
		expect(saves[0]?.content).toEqual({ shareAllocations: allocations });
	});

	it.each(["custom", "open"] as const)(
		"keeps a saved zero in a split of type %s when adding the total",
		async (splitMode) => {
			const user = edit(
				draftWith(1, {
					amountMinor: null,
					splitMode,
					shareAllocations: [{ participantId: CAMILA, shareAmountMinor: 0 }],
				}),
			);
			await user.type(total(), "6000");
			expect(screen.getByLabelText("Monto de Camila")).toHaveValue("0");
			expect(screen.getByLabelText("Monto de Alvaro")).toHaveValue(
				splitMode === "open" ? "6000" : "",
			);
		},
	);

	it("leaves conflicting saved amounts undecided until the person supplies a single share", async () => {
		const first = { participantId: ALVARO, shareAmountMinor: 3_000 };
		const other = { participantId: CAMILA, shareAmountMinor: 3_000 };
		const draft = draftWith(1, {
			amountMinor: 6_000,
			splitMode: "custom",
			shareAllocations: [first, { ...other, shareAmountMinor: 0 }, other],
		});
		const revised = draftWith(2, { ...draft.content, description: "Del sábado" });
		const saves = serve(
			revised,
			draftWith(3, { ...revised.content, shareAllocations: [first, other] }),
		);
		const user = edit(draft);
		const amount = screen.getByLabelText("Monto de Camila");
		expect(amount).toHaveValue("");
		expect(screen.getByText(/más de un monto para Camila/i)).toHaveTextContent(/\$0.*\$3\.000/);
		await user.type(description(), "Del sábado");
		await user.click(save());
		await screen.findByText("Borrador guardado.");
		expect(saves[0]?.content).toEqual({ description: "Del sábado" });
		const firstAmount = screen.getByLabelText("Monto de Alvaro");
		await user.clear(firstAmount);
		await user.type(firstAmount, "2500");
		expect(screen.getByText(/más de un monto para Camila/i)).toHaveTextContent(/\$0.*\$3\.000/);
		expect(save()).toBeDisabled();
		await user.clear(firstAmount);
		await user.type(firstAmount, "3000");
		await user.type(screen.getByLabelText("Monto de Camila"), "3000");
		await user.click(save());
		expect(saves[1]?.content).toEqual({ shareAllocations: [first, other] });
	});

	it("can discard a recovered edit even while a different amount needs resolving", async () => {
		const first = { participantId: ALVARO, shareAmountMinor: 3_000 };
		const other = { participantId: CAMILA, shareAmountMinor: 3_000 };
		const base = draftWith(1, {
			amountMinor: 6_000,
			splitMode: "custom",
			shareAllocations: [first, { ...other, shareAmountMinor: 0 }, other],
		});
		const user = edit(base);
		const amount = screen.getByLabelText("Monto de Alvaro");
		await user.clear(amount);
		await user.type(amount, "2500");
		cleanup();
		edit({ ...base, version: 2, visibility: "household" });
		await user.click(screen.getByRole("button", { name: "Elegir qué guardar" }));
		expect(screen.getByRole("button", { name: /Revisa los montos para comparar/ })).toHaveFocus();
		await user.click(screen.getByRole("button", { name: "Descartar mis cambios" }));
		await screen.findByText("Estás viendo la última versión guardada.");
		expect(screen.getByLabelText("Monto de Alvaro")).toHaveValue("3000");
		expect(screen.getByText(/más de un monto para Camila/i)).toHaveTextContent(/\$0.*\$3\.000/);
	});

	it("lets the payer join an incomplete open split without replacing a saved amount", async () => {
		const share = { participantId: CAMILA, shareAmountMinor: 3_000 };
		const user = edit(
			draftWith(1, { splitMode: "open", participantIds: [], shareAllocations: [share] }),
		);
		const payer = screen.getByRole("checkbox", { name: "Alvaro" });
		await user.click(payer);
		expect(payer).toBeChecked();
		expect(payer).toBeDisabled();
		await user.click(screen.getByRole("checkbox", { name: "Camila" }));
		expect(screen.getByLabelText("Monto de Camila")).toHaveValue("3000");
		expect(screen.getByLabelText("Monto de Alvaro")).toHaveValue("17000");
	});

	it("waits for the calculated remainder to be accepted when the draft omitted the payer's share", async () => {
		const other = { participantId: CAMILA, shareAmountMinor: 3_000 };
		const draft = draftWith(1, { splitMode: "open", shareAllocations: [other] });
		const revised = draftWith(2, { ...draft.content, description: "Del sábado" });
		const both = [{ participantId: ALVARO, shareAmountMinor: 17_000 }, other];
		const saves = serve(revised, draftWith(3, { ...revised.content, shareAllocations: both }));
		const user = edit(draft);
		await user.type(description(), "Del sábado");
		await user.click(save());
		await screen.findByText("Borrador guardado.");
		expect(saves[0]?.content).toEqual({ description: "Del sábado" });
		expect(screen.getByLabelText("Monto de Alvaro")).toHaveValue("17000");
		await user.click(screen.getByRole("button", { name: /Usar los montos de abajo/ }));
		await user.click(save());
		expect(saves[1]?.content).toEqual({ shareAllocations: both });
	});

	it("keeps a newly selected manual share when the active roster refreshes after a save", async () => {
		const draft = draftWith(1, {
			participantIds: [ALVARO],
			splitMode: "custom",
			shareAllocations: [{ participantId: ALVARO, shareAmountMinor: 8_000 }],
		});
		draft.participants = draft.participants.slice(0, 1);
		const saved = draftWith(2, {
			splitMode: "custom",
			shareAllocations: [
				...draft.content.shareAllocations,
				{ participantId: CAMILA, shareAmountMinor: 12_000 },
			],
		});
		const saves = serve(saved, draftWith(3, { ...saved.content, description: "Fruta" }));
		const user = userEvent.setup();
		const page = render(
			<DraftEditor draft={draft} expenseKinds={[]} participants={participants} />,
		);
		await user.click(screen.getByRole("checkbox", { name: "Camila" }));
		await user.clear(screen.getByLabelText("Monto de Camila"));
		await user.type(screen.getByLabelText("Monto de Camila"), "12000");
		await user.click(save());
		await screen.findByText("Borrador guardado.");
		const refreshed = draftWith(2, saved.content);
		refreshed.participants[1].active = false;
		const active = participants.slice(0, 1);
		page.rerender(<DraftEditor draft={refreshed} expenseKinds={[]} participants={active} />);
		expect(screen.getByLabelText(/Monto de Camila .*ya no está/)).toHaveValue("12000");
		await user.type(description(), "Fruta");
		page.unmount();
		edit(refreshed, active);
		expect(screen.getByLabelText(/Monto de Camila .*ya no está/)).toHaveValue("12000");
		await user.click(save());
		await screen.findByText("Borrador guardado.");
		expect(saves.at(-1)?.content).toEqual({ description: "Fruta" });
	});

	it.each(["confirmed", "interrupted"])(
		"keeps cleared manual amounts when the first save was %s and the next adds a receipt",
		async (outcome) => {
			const base = draftWith(1, {
				splitMode: "custom",
				shareAllocations: participants.map(({ id }) => ({
					participantId: id,
					shareAmountMinor: 10_000,
				})),
			});
			const cleared = draftWith(2, { ...base.content, shareAllocations: [] });
			const saves = serve(
				...(outcome === "confirmed" ? [cleared] : [null, { conflict: cleared, ours: true }]),
				draftWith(3, {
					...cleared.content,
					itemization: { discountMinor: null, items: [{ label: "Feria", netAmountMinor: 20_000 }] },
				}),
			);
			const user = edit(base);
			await user.clear(screen.getByLabelText("Monto de Alvaro"));
			await user.clear(screen.getByLabelText("Monto de Camila"));
			await user.click(save());
			if (outcome === "confirmed") await screen.findByText("Borrador guardado.");
			else await screen.findByRole("alert");
			expect(saves[0].content.shareAllocations).toEqual([]);
			await user.click(screen.getByRole("radio", { name: /Por productos/ }));
			await user.type(screen.getByLabelText("Nombre del producto 1"), "Feria");
			await user.type(screen.getByLabelText("Precio del producto 1"), "20000");
			await user.click(save());
			expect(saves.at(-1)?.version).toBe(2);
			const stored = {
				...cleared.content,
				...ExpenseDraftPatchSchema.parse(saves.at(-1)?.content),
			};
			expect(stored.itemization?.items[0].netAmountMinor).toBe(20_000);
			expect(stored.shareAllocations).toEqual([]);
		},
	);

	it.each(["the participant", "the total"])(
		"leaves the missing manual answer blank after removing and saving %s",
		async (removed) => {
			const base = draftWith(1, {
				expenseDate: "2026-02-01",
				kindId: "groceries",
				splitMode: "open",
				shareAllocations: [
					{ participantId: ALVARO, shareAmountMinor: 17_000 },
					{ participantId: CAMILA, shareAmountMinor: 3_000 },
				],
			});
			const person = removed === "the participant";
			const next = draftWith(2, {
				...base.content,
				...(person
					? {
							participantIds: [ALVARO],
							shareAllocations: [{ participantId: ALVARO, shareAmountMinor: 20_000 }],
						}
					: { amountMinor: null, shareAllocations: base.content.shareAllocations.slice(1) }),
			});
			const delayed = Promise.withResolvers<Response>();
			const saves = serve(delayed.promise, null);
			const user = edit(base);
			const camila = () => screen.getByRole("checkbox", { name: "Camila" });
			if (person) await user.click(camila());
			else await user.clear(total());
			await user.click(save());
			expect(saves[0].content.shareAllocations).toEqual(next.content.shareAllocations);
			if (person) {
				await user.click(camila());
				expect(screen.getByLabelText("Monto de Camila")).toHaveValue("");
			}
			await act(async () => delayed.resolve(Response.json({ draft: next })));
			if (!person) {
				await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), CAMILA);
				await user.type(total(), "20000");
			}
			expect(screen.getByLabelText(person ? "Monto de Camila" : "Monto de Alvaro")).toHaveValue("");
			await user.click(save());
			const saved = { ...next.content, ...ExpenseDraftPatchSchema.parse(saves[1].content) };
			expect(saved.shareAllocations).toEqual([
				{ participantId: person ? ALVARO : CAMILA, shareAmountMinor: 20_000 },
			]);
			const converted = draftToExpenseInput(saved);
			expect(
				"input" in converted && ExpenseCreateInputSchema.safeParse(converted.input),
			).toMatchObject({
				success: false,
				error: { issues: [{ path: ["shareAllocations"] }] },
			});
		},
	);

	it.each(["products", "an open preview"] as const)(
		"keeps manual answers when switching back from %s",
		async (from) => {
			const withProducts = from === "products";
			const user = edit(
				draftWith(1, {
					splitMode: withProducts ? "open" : "custom",
					itemization: withProducts
						? { discountMinor: null, items: [{ label: "Peras", netAmountMinor: 20_000 }] }
						: null,
					shareAllocations: [
						...(withProducts ? [{ participantId: ALVARO, shareAmountMinor: 17_000 }] : []),
						{ participantId: CAMILA, shareAmountMinor: withProducts ? 3_000 : 20_000 },
					],
				}),
			);
			if (!withProducts) await user.click(screen.getByRole("radio", { name: /Cuenta abierta/ }));
			await user.click(screen.getByRole("radio", { name: /Montos específicos/ }));
			expect(screen.getByLabelText("Monto de Alvaro")).toHaveValue(withProducts ? "17000" : "");
			expect(screen.getByLabelText("Monto de Camila")).toHaveValue(withProducts ? "3000" : "20000");
		},
	);

	it.each(["a successful response", "a lost response", "a later receipt conflict"])(
		"uses the last saved open remainder after %s",
		async (ack) => {
			const open = (version: number, alvaro: number, payer = ALVARO) =>
				draftWith(version, {
					splitMode: "open",
					paidByParticipantId: payer,
					shareAllocations: [
						{ participantId: ALVARO, shareAmountMinor: alvaro },
						{ participantId: CAMILA, shareAmountMinor: 20_000 - alvaro },
					],
				});
			const interrupted = ack !== "a successful response";
			const receipt = { contentType: "image/png", filename: "pan.png", sizeBytes: 25 };
			const first = serve(interrupted ? null : open(2, 17_000));
			const user = edit({ ...open(1, 0), receipt: interrupted ? receipt : null });
			const other = screen.getByLabelText("Monto de Camila");
			await user.clear(other);
			await user.type(other, "3000");
			await user.click(save());
			if (interrupted) await screen.findByRole("alert");
			else await screen.findByText("Borrador guardado.");
			const prior = { ...open(2, 17_000), lastEditId: first[0].editId };
			if (ack === "a later receipt conflict") {
				vi.stubGlobal("fetch", async () =>
					Response.json(
						{
							code: "DRAFT_VERSION_CONFLICT",
							draft: { ...prior, receipt },
							message: "",
						},
						{ status: 409 },
					),
				);
				await user.click(screen.getByRole("button", { name: "Quitar comprobante" }));
				screen.getByRole("button", { name: "Quitar" }).focus();
				await user.keyboard("{Enter}");
				await screen.findByText(/Se guardó la edición anterior/);
			}
			const saves = serve(
				...(ack === "a lost response" ? [{ conflict: prior }] : []),
				open(3, 17_000, CAMILA),
			);
			await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), CAMILA);
			expect(screen.getByLabelText("Monto de Alvaro")).toHaveValue("17000");
			expect(other).toHaveValue("3000");
			await user.click(save());
			expect(saves.at(-1)?.version).toBe(2);
			expect(saves.at(-1)?.content).toEqual({ paidByParticipantId: CAMILA });
		},
	);

	it("keeps a stored open share fixed even when it originally matched an equal split", async () => {
		const user = edit(
			draftWith(1, {
				splitMode: "open",
				shareAllocations: participants.map(({ id }) => ({
					participantId: id,
					shareAmountMinor: 10_000,
				})),
				initialPaidParticipantIds: [CAMILA],
			}),
		);
		await user.clear(total());
		await user.type(total(), "30.000");
		expect(screen.getByLabelText("Monto de Camila")).toHaveValue("10000");
		expect(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ })).toBeChecked();
	});

	async function applyAfterDeparture(source: "stored" | "unsaved" | "catalog refresh") {
		const other = { id: "other", name: "Camila", slug: "other", sortOrder: 3 };
		const former = { id: "former", name: "Camila", slug: "former", sortOrder: 0, active: false };
		const active = [...participants, other];
		const draft = draftWith(1, {
			amountMinor: 10_000,
			participantIds: source === "unsaved" ? [CAMILA] : [CAMILA, former.id],
		});
		if (source === "stored") draft.participants.push(former);
		if (source === "catalog refresh") {
			draft.content.participantIds.push(other.id);
			draft.participants.push({ ...former, active: true }, { ...other, active: true });
		}
		const split: SplitPreset = {
			id: "internet",
			version: 1,
			name: "Internet",
			method: "percentage",
			defaults: {},
			members: [
				{ participantId: CAMILA, value: 7000 },
				{ participantId: other.id, value: 3000 },
			],
		};
		const people = active.map((person) => ({ ...person, active: true }));
		const broken = {
			...split,
			id: "old",
			name: "Anterior",
			method: "equal" as const,
			members: [former.id, CAMILA, other.id].map((participantId) => ({
				participantId,
				value: null,
			})),
		};
		vi.stubGlobal("fetch", async (path: string) =>
			Response.json(
				path === "/api/split-presets"
					? { people: [former, ...people], presets: [broken, split], rules: [] }
					: allocateSplitPreset(split, 10_000, people),
			),
		);
		const user = userEvent.setup();
		const editor = (roster: Participant[]) => (
			<DraftEditor
				draft={draft}
				participants={roster}
				expenseKinds={[]}
				presets={{
					people: roster.map((p) => ({ ...p, active: true })),
					presets: [split],
					rules: [],
				}}
			/>
		);
		const beforeDeparture = [{ ...former, active: true }, ...active];
		const page = render(editor(source === "stored" ? active : beforeDeparture));
		if (source === "unsaved") {
			const options = within(screen.getByRole("group", { name: "¿Entre quiénes se divide?" }));
			await user.click(options.getByRole("checkbox", { name: "Camila (1)" }));
			page.rerender(editor(active));
		}
		await user.click(screen.getByRole("button", { name: "Ver divisiones" }));
		if (source === "catalog refresh") {
			await user.click(screen.getByRole("button", { name: "Actualizar lista" }));
			const selector = screen.getByLabelText("División guardada");
			await user.selectOptions(selector, broken.id);
			expect(screen.getByRole("button", { name: "Aplicar división" })).toBeDisabled();
			await user.selectOptions(selector, split.id);
		}
		expect(screen.getByRole("region", { name: "Reparto por persona" })).toHaveTextContent(
			/Camila \(1\).*\$7\.000.*Camila \(2\).*\$3\.000/,
		);
		await user.click(screen.getByRole("button", { name: "Aplicar división" }));
		expect(screen.getByLabelText("Monto de Camila (1)")).toHaveValue("7000");
		expect(screen.getByLabelText("Monto de Camila (2)")).toHaveValue("3000");
		const marks = within(screen.getByRole("group", { name: "¿Quién ya pagó su parte?" }));
		const paid = marks.getByRole("checkbox", { name: /Camila \(1\).*7\.000/ });
		return { user, paid, page, editor, beforeDeparture, other, former };
	}

	it.each(["stored", "unsaved"] as const)(
		"keeps the same names and amounts when Apply replaces a former namesake in the %s split",
		async (source) => {
			const { paid } = await applyAfterDeparture(source);
			expect(paid).toBeVisible();
		},
	);

	it("keeps the catalog refresh split through a conflict and a cached return", async () => {
		const { user, paid, page, editor, beforeDeparture, other } =
			await applyAfterDeparture("catalog refresh");
		await user.click(paid);
		const newer = draftWith(2, {
			amountMinor: 10_000,
			participantIds: [CAMILA, other.id],
			splitMode: "custom",
			shareAllocations: [
				{ participantId: CAMILA, shareAmountMinor: 6_000 },
				{ participantId: other.id, shareAmountMinor: 4_000 },
			],
		});
		newer.participants.push({ ...other, active: true });
		serve({ conflict: newer });
		await user.click(save());
		const panel = await screen.findByRole("region", { name: /guardó cambios/ });
		expect(panel).toHaveTextContent(/Ya pagó su parte:\s*Camila \(1\) \$7\.000/);

		// Forward can restore the page from before the list was refreshed.
		page.unmount();
		const returned = render(editor(beforeDeparture));
		expect(screen.getByRole("checkbox", { name: /Camila \(1\).*7\.000/ })).toBeChecked();
		// A fresh page now includes the first Camila again. The mark stays with the same ID.
		returned.unmount();
		render(editor([...beforeDeparture]));
		expect(screen.getByRole("checkbox", { name: /Camila \(2\).*7\.000/ })).toBeChecked();
	});

	it("discards the recovered amounts without restoring outdated payer eligibility", async () => {
		const { user, page, editor, beforeDeparture } = await applyAfterDeparture("catalog refresh");
		page.unmount();
		render(editor(beforeDeparture));
		await user.click(screen.getByRole("button", { name: "Descartar cambios" }));
		const payers = within(screen.getByLabelText("¿Quién pagó?"));
		expect(payers.getByRole("option", { name: "Camila (1)" })).toHaveValue(CAMILA);
	});

	it("distinguishes a returning namesake with the same paid amount and keeps her eligible after an interrupted merge", async () => {
		const { user, paid, former, other } = await applyAfterDeparture("catalog refresh");
		await user.click(paid);
		await user.type(description(), "Fruta");
		const returned = { ...former, active: true };
		const newer = draftWith(2, {
			amountMinor: 10_000,
			participantIds: [returned.id, other.id],
			splitMode: "custom",
			shareAllocations: [
				{ participantId: returned.id, shareAmountMinor: 7_000 },
				{ participantId: other.id, shareAmountMinor: 3_000 },
			],
			initialPaidParticipantIds: [returned.id],
		});
		newer.participants = [newer.participants[0], returned, { ...other, active: true }];
		serve({ conflict: newer }, null);
		await user.click(save());
		const mine = await screen.findByRole("radio", { name: /Tu cambio/ });
		const theirs = screen.getByRole("radio", { name: /Guardado por/ });
		expect(mine).toHaveAccessibleName(/Ya pagó su parte:\s*Camila \(1\) \$7\.000/);
		expect(theirs).toHaveAccessibleName(
			/Ya pagó su parte:\s*Camila \(solo en la versión guardada\) \$7\.000/,
		);
		await user.click(theirs);
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		await screen.findByRole("alert");
		const payers = within(screen.getByLabelText("¿Quién pagó?"));
		expect(payers.getByRole("option", { name: "Camila (1)" })).toHaveValue(returned.id);
		expect(screen.getByRole("checkbox", { name: /Camila \(1\).*7\.000/ })).toBeChecked();
		expect(description()).toHaveValue("Fruta");
	});

	it("keeps the household namesake numbers when only some people are on a draft", () => {
		const otherCamila = { id: "first", name: "Camila", slug: "first", sortOrder: 0 };
		const draft = draftWith(1, {
			participantIds: [ALVARO],
			itemization: {
				discountMinor: null,
				items: [
					{ label: "Peras", netAmountMinor: 12_000 },
					{ label: "Uvas", netAmountMinor: 8_000, participantIds: [CAMILA] },
				],
			},
		});
		render(
			<DraftSummary
				draft={draft}
				names={participantNames([otherCamila, ...draft.participants])}
				review={{ ready: false, errors: { kindId: ["Elige una categoría."] } }}
			/>,
		);
		const lines = within(screen.getByRole("region", { name: "Líneas de la boleta" })).getAllByRole(
			"listitem",
		);
		expect(lines[0]).toHaveTextContent(/Peras.*Alvaro/);
		expect(lines[0]).not.toHaveTextContent("Camila");
		expect(lines[1]).toHaveTextContent(/Uvas.*Camila \(2\)/);
	});

	it("shows the new audience before saving private edits to a shared version", async () => {
		const shared = { ...draftWith(2), visibility: "household" as const };
		serve({ conflict: shared });
		const user = edit(draftWith(1));
		await user.type(description(), "Con fruta");
		await user.click(save());
		const panel = await screen.findByRole("region", { name: /guardó cambios/ });
		expect(within(panel).getByText(/toda la casa podrá ver/i)).toBeVisible();
		expect(screen.getByText("Borrador compartido")).toBeVisible();
		expect(screen.queryByText(/Solo tú verás/)).not.toBeInTheDocument();
	});

	it("keeps the recipients when an itemized draft with an earlier open split changes payer", async () => {
		const draft = draftWith(1, {
			itemization: { discountMinor: null, items: [{ label: "Peras", netAmountMinor: 20_000 }] },
			participantIds: [ALVARO],
			splitMode: "open",
		});
		const saved = draftWith(2, { ...draft.content, paidByParticipantId: CAMILA });
		const saves = serve(saved);
		const user = edit(draft);
		await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), CAMILA);
		await user.click(save());
		await screen.findByText("Borrador guardado.");
		expect(saves[0].content).toEqual({ paidByParticipantId: CAMILA });
		await user.click(screen.getByRole("radio", { name: /Cuenta abierta/ }));
		const people = screen.getByRole("group", { name: "¿Entre quiénes se divide?" });
		expect(within(people).getByRole("checkbox", { name: /Camila/ })).toBeChecked();
	});

	it("asks before a paid mark settles another amount or pays someone else", async () => {
		const marked = { initialPaidParticipantIds: [CAMILA] };
		const other = draftWith(2, { amountMinor: 40_000 });
		const saves = serve({ conflict: other }, draftWith(3, { amountMinor: 20_000, ...marked }));
		const user = edit(draftWith(1));
		await user.click(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ }));
		await user.click(save());

		const choice = await screen.findByRole("group", { name: "Monto, división y quién ya pagó" });
		expect(within(choice).getByRole("radio", { name: /Guardado por/ })).toHaveAccessibleName(
			/Monto:\s*\$40\.000\s*Ya pagó su parte:\s*Nadie/,
		);
		const mine = within(choice).getByRole("radio", { name: /Tu cambio/ });
		expect(mine).toHaveAccessibleName(/Monto:\s*\$20\.000\s*Ya pagó su parte:\s*Camila \$10\.000/);
		await user.click(mine);
		await user.click(screen.getByRole("button", { name: /Guardar lo elegido/ }));
		await waitFor(() => expect(saves).toHaveLength(2));
		expect(saves[1]).toMatchObject({ content: { amountMinor: 20_000, ...marked }, version: 2 });
	});

	it.each([
		["the total", { amountMinor: 40_000 }, true],
		["who paid", { paidByParticipantId: CAMILA }, true],
		["only the description", { description: "Con frutas" }, false],
	])("recovers a paid mark after someone changed %s", (_field, change, asks) => {
		const base = draftWith(1);
		keepUnsaved({ base, content: { ...base.content, initialPaidParticipantIds: [CAMILA] } });
		edit(draftWith(2, change));
		const conflict = screen.queryByRole("region", { name: /guardó cambios/ });
		if (asks) expect(conflict).toBeInTheDocument();
		else {
			expect(conflict).not.toBeInTheDocument();
			expect(description()).toHaveValue("Con frutas");
		}
		expect(screen.getByRole("checkbox", { name: /Camila\s*\$10\.000/ })).toBeChecked();
	});
});
