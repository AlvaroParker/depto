// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftEditor } from "@/components/expenses/draft-form";
import { DraftSummary } from "@/components/expenses/draft-summary";
import { forgetUnsaved, keepUnsaved } from "@/components/expenses/draft-unsaved";
import {
	EMPTY_DRAFT_CONTENT,
	type ExpenseDraft,
	type ExpenseDraftContent,
	type ExpenseDraftPatch,
} from "@/lib/types/expense-draft";
import type { Participant } from "@/lib/types/participant";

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

	it("continues after a save that landed without an answer, keeping what came later", async () => {
		const saves = serve(
			null,
			{ conflict: draftWith(2, { description: "Clavos" }), ours: true },
			draftWith(3, { description: "Clavos y pintura" }),
		);
		const user = edit(draftWith(1));
		await user.type(description(), "Clavos");
		await user.click(save());
		await screen.findByRole("alert");
		await user.type(description(), " y pintura");
		await user.click(save());

		await screen.findByText("Borrador guardado.");
		expect(screen.queryByRole("region", { name: /guardó cambios/ })).not.toBeInTheDocument();
		expect(description()).toHaveValue("Clavos y pintura");
		expect(saves.at(-1)).toMatchObject({
			content: { description: "Clavos y pintura" },
			version: 2,
		});
	});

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
			await user.click(screen.getByRole("button", { name: "Descartar cambios" }));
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
		const receipt = (items: (typeof bread)[]) => ({
			amountMinor: 6_000,
			itemization: { discountMinor: null, items },
			participantIds: [ALVARO],
		});
		const mark = () => screen.getByRole("checkbox", { name: /^Camila\s*\$/ });
		const paste = () => screen.getByRole("textbox", { name: /Pega o escribe una línea/ });

		it("never moves a paid mark to another amount, even after saving without the person", async () => {
			const saves = serve(
				draftWith(2, receipt([meat])),
				draftWith(3, receipt([{ ...meat, participantIds: [CAMILA] }])),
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
			expect(mark()).toHaveAccessibleDescription(/había pagado \$1\.000.*Confirma de nuevo/);
			await user.click(save());
			await waitFor(() => expect(saves).toHaveLength(2));
			for (const { content } of saves)
				expect(content.initialPaidParticipantIds ?? []).not.toContain(CAMILA);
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

	it("distinguishes default recipients from people named only on other lines in review", () => {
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
				review={{ ready: false, errors: { kindId: ["Elige una categoría."] } }}
			/>,
		);
		const lines = within(screen.getByRole("region", { name: "Líneas de la boleta" })).getAllByRole(
			"listitem",
		);
		expect(lines[0]).toHaveTextContent(/Peras.*Alvaro/);
		expect(lines[0]).not.toHaveTextContent("Camila");
		expect(lines[1]).toHaveTextContent(/Uvas.*Camila/);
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
