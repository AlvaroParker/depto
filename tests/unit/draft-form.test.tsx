// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftEditor } from "@/components/expenses/draft-form";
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

type Save = { content: ExpenseDraftPatch; version: number };

/** Answers each save in turn. `null` drops the connection after the request was sent. */
function serve(...answers: Array<ExpenseDraft | { conflict: ExpenseDraft } | null>): Save[] {
	const saves: Save[] = [];
	vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
		saves.push(JSON.parse(String(init.body)) as Save);
		const answer = answers.shift();
		if (!answer) throw new TypeError("offline");
		return "conflict" in answer
			? Response.json(
					{ code: "DRAFT_VERSION_CONFLICT", draft: answer.conflict, message: "" },
					{ status: 409 },
				)
			: Response.json({ draft: answer });
	});
	return saves;
}

function edit(draft: ExpenseDraft) {
	render(<DraftEditor draft={draft} expenseKinds={[]} participants={participants} />);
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
		expect(saves).toEqual([
			{ content: { name: "Feria libre" }, version: 1 },
			{ content: { description: "Con frutas" }, version: 2 },
		]);
	});

	it("continues after a save that landed without an answer, keeping what came later", async () => {
		const saves = serve(
			null,
			{ conflict: draftWith(2, { description: "Clavos" }) },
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
		expect(saves.at(-1)).toEqual({ content: { description: "Clavos y pintura" }, version: 2 });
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
		expect(saves[1]).toEqual({ content: { amountMinor: 20_000, ...marked }, version: 2 });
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
