// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PresetManagement } from "@/components/settings/preset-management";
import type { PresetCatalog, SplitPreset } from "@/lib/split-presets";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const preset: SplitPreset = {
	defaults: { merchantName: "Feria" },
	id: "internet",
	members: [
		{ participantId: "a", value: 6_000 },
		{ participantId: "c", value: 4_000 },
	],
	method: "percentage",
	name: "Internet",
	version: 1,
};
const catalog = (...presets: SplitPreset[]): PresetCatalog => ({
	people: [
		{ active: true, id: "a", name: "Alvaro", slug: "alvaro", sortOrder: 1 },
		{ active: true, id: "c", name: "Camila", slug: "camila", sortOrder: 2 },
	],
	presets,
	rules: [],
});

const answer = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		headers: { "content-type": "application/json" },
		status,
	});
const fetcher = vi.fn();
const writes = () => fetcher.mock.calls.filter(([, init]) => init.method === "POST");
const sent = () => JSON.parse(writes().at(-1)![1].body);

describe("saved division editor", () => {
	beforeEach(() => {
		fetcher.mockReset().mockImplementation(async () => answer(200, { id: "x", version: 1 }));
		vi.stubGlobal("fetch", fetcher);
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	const method = () => screen.getByLabelText("Cómo se divide");
	const save = () => screen.getByRole("button", { name: "Guardar división" });
	const part = (person: string) =>
		screen.getByRole("textbox", { name: new RegExp(`de ${person}`) });

	async function edit(...presets: SplitPreset[]) {
		const user = userEvent.setup();
		const view = render(<PresetManagement catalog={catalog(...presets)} kinds={[]} />);
		const opener = screen.getByRole("button", { name: "Editar Internet" });
		await user.click(opener);
		return { opener, user, ...view };
	}

	it("identifies namesakes in the saved division and edits the intended person's share", async () => {
		const user = userEvent.setup();
		const sameNames = catalog(preset);
		sameNames.people[0].name = "Camila";
		sameNames.people.unshift({ ...sameNames.people[0], active: false, id: "former", sortOrder: 0 });
		render(<PresetManagement catalog={sameNames} kinds={[]} />);
		expect(screen.getByText(/Camila \(1\), Camila \(2\)/)).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Editar Internet" }));
		await user.click(screen.getByRole("checkbox", { name: "Camila (1)" }));
		const retained = screen.getByRole("textbox", { name: /de Camila \(2\)/ });
		expect(retained).toHaveValue("40");
		await user.clear(retained);
		await user.type(retained, "100");
		await user.click(save());
		await waitFor(() => expect(fetcher).toHaveBeenCalled());
		expect(sent().input.members).toEqual([{ participantId: "c", value: 10_000 }]);
	});

	it("keeps what was written for each method and sends only the one chosen", async () => {
		const { user } = await edit(preset);
		await user.clear(part("Alvaro"));
		await user.type(part("Alvaro"), "62,");
		await user.selectOptions(method(), "fixed");
		await user.type(part("Alvaro"), "15.000");
		await user.selectOptions(method(), "percentage");
		expect(part("Alvaro")).toHaveValue("62,");
		expect(part("Camila")).toHaveValue("40");
		await user.selectOptions(method(), "fixed");
		await user.click(save());
		await waitFor(() => expect(fetcher).toHaveBeenCalled());
		expect(sent().input).toMatchObject({
			members: [
				{ participantId: "a", value: 15_000 },
				{ participantId: "c", value: null },
			],
			method: "fixed",
		});
	});

	it.each([
		["percentage", "62,5", "40", "Alvaro", "Excede por 2,5 %"],
		["weight", "2", "0", "Camila", "Entero mayor que 0"],
		["fixed", "15.000", "8.000", "Alvaro", "Nadie recibe el resto"],
		["fixed", "15,5", "", "Alvaro", "Pesos enteros. Ej. 15.000"],
	])(
		"explains an impossible %s split of %s and %s and goes to its field",
		async (chosen, first, second, focused, message) => {
			const { user } = await edit(preset);
			await user.selectOptions(method(), chosen);
			for (const [person, text] of [
				["Alvaro", first],
				["Camila", second],
			]) {
				await user.clear(part(person));
				if (text) await user.type(part(person), text);
			}
			await user.tab();
			// Shown before trying to save.
			expect(screen.getByText(message)).toBeInTheDocument();
			await user.click(save());
			expect(part(focused)).toHaveFocus();
			expect(fetcher).not.toHaveBeenCalled();
		},
	);

	it("asks before losing changes, and returns to the field or to the button that opened it", async () => {
		const { opener, user } = await edit(preset);
		await user.type(part("Camila"), ",5");
		await user.keyboard("{Escape}");
		const resume = screen.getByRole("button", { name: "Seguir editando" });
		await waitFor(() => expect(resume).toHaveFocus());
		await user.click(resume);
		expect(part("Camila")).toHaveFocus();
		expect(part("Camila")).toHaveValue("40,5");

		await user.click(screen.getByRole("button", { name: "Cerrar" }));
		await user.click(screen.getByRole("button", { name: "Descartar cambios" }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(opener).toHaveFocus();

		await user.click(opener);
		expect(part("Camila")).toHaveValue("40");
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("checks for a saved division inside the editor after both the save and the list lost their responses", async () => {
		const user = userEvent.setup();
		render(<PresetManagement catalog={catalog()} kinds={[]} />);
		await user.click(screen.getByRole("button", { name: "Nueva división" }));
		const field = screen.getByLabelText("Nombre de la división");
		await user.type(field, "Internet");
		await user.click(screen.getByRole("checkbox", { name: "Alvaro" }));
		fetcher
			.mockRejectedValueOnce(new TypeError("offline"))
			.mockRejectedValueOnce(new TypeError("offline"))
			.mockRejectedValueOnce(new TypeError("offline"))
			.mockRejectedValueOnce(new TypeError("offline"))
			.mockImplementationOnce(async () => answer(200, catalog(preset)));
		await user.click(save());
		const dialog = within(screen.getByRole("dialog"));
		// The response can render before React finishes the pending save and enables the form.
		await waitFor(() => expect(save()).toBeEnabled());
		await user.click(save());
		expect(writes()).toHaveLength(1);
		await waitFor(() => expect(field).toBeEnabled());
		await user.type(field, " y luz");
		await user.click(save());
		expect(writes()).toHaveLength(1);
		await user.click(await dialog.findByRole("button", { name: "Revisar lista" }));
		await waitFor(() =>
			expect(dialog.getByRole("alert")).toHaveTextContent(/Ya existe «Internet»/),
		);
		expect(dialog.getByRole("alert")).toHaveFocus();
		expect(field).toHaveValue("Internet y luz");
		expect(dialog.getByRole("checkbox", { name: "Alvaro" })).toBeChecked();
		await waitFor(() => expect(field).toBeEnabled());
		await user.clear(field);
		await user.type(field, "Internet");
		await user.click(save());
		expect(field).toHaveFocus();
		expect(field).toHaveAccessibleDescription(/Ya existe una división/);
	});

	it("keeps the edits when someone else changed the division, and only then replaces it", async () => {
		const { user } = await edit(preset);
		await user.clear(screen.getByLabelText("Nombre de la división"));
		await user.type(screen.getByLabelText("Nombre de la división"), "Internet y luz");
		fetcher
			.mockImplementationOnce(async () => answer(409, { message: "No se guardó." }))
			.mockImplementationOnce(async () =>
				answer(200, catalog({ ...preset, name: "Wifi", version: 2 })),
			);
		await user.click(save());
		await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
		expect(sent()).toMatchObject({ action: "update", version: 1 });
		const dialog = within(screen.getByRole("dialog"));
		expect(dialog.getByText(/Ahora dice «Wifi»/)).toBeInTheDocument();
		expect(dialog.getByLabelText("Nombre de la división")).toHaveValue("Internet y luz");
		await user.click(await dialog.findByRole("button", { name: "Reemplazar y guardar" }));
		await waitFor(() => expect(sent()).toMatchObject({ action: "update", version: 2 }));
	});

	it("requires an explicit choice to create a division deleted during editing", async () => {
		const { user } = await edit(preset);
		await user.type(screen.getByLabelText("Nombre de la división"), " y luz");
		fetcher
			.mockImplementationOnce(async () => answer(409, { message: "No se guardó." }))
			.mockImplementationOnce(async () => answer(200, catalog()));
		await user.click(save());
		await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
		expect(screen.getByRole("alert")).toHaveTextContent(/ya no existe/);
		expect(screen.getByRole("alert")).toHaveFocus();
		await user.click(await screen.findByRole("button", { name: "Guardar como nueva división" }));
		expect(sent()).toMatchObject({
			action: "create",
			input: { name: "Internet y luz", members: preset.members },
		});
	});

	it("lets an admin clear a recurring rule disabled during editing without losing the split", async () => {
		const user = userEvent.setup();
		const rule = {
			ruleKey: "luz",
			label: "Luz",
			intervalMonths: 1,
			startMonth: "2026-12",
			endMonth: null,
			kindId: null,
			merchantName: null,
			expenseName: null,
			payerId: null,
		};
		render(
			<PresetManagement
				catalog={{
					...catalog(),
					rules: [rule, { ...rule, ruleKey: "luz-sur", merchantName: "Sur" }],
				}}
				kinds={[]}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Nueva división" }));
		await user.type(screen.getByLabelText("Nombre de la división"), "Casa");
		await user.click(screen.getByRole("checkbox", { name: "Alvaro" }));
		expect(screen.getByRole("option", { name: "Luz · Sur · luz-sur" })).toBeVisible();
		await user.selectOptions(screen.getByLabelText("Regla recurrente"), "luz");
		fetcher
			.mockImplementationOnce(async () => answer(409, { message: "Revisa la división." }))
			.mockImplementationOnce(async () => answer(200, catalog()));
		await user.click(save());
		await screen.findByRole("alert");
		const field = screen.getByLabelText("Regla recurrente");
		await waitFor(() => expect(field).toHaveFocus());
		expect(field).toHaveAccessibleDescription(/inactiva/i);
		await user.click(save());
		expect(writes()).toHaveLength(1);
		await user.selectOptions(field, "");
		expect(field).toHaveFocus();
		expect(field).toHaveValue("");
		await user.click(save());
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(sent().input).toMatchObject({
			name: "Casa",
			members: [{ participantId: "a", value: null }],
		});
		expect(sent().input.defaults).not.toHaveProperty("ruleKey");
	});

	it("closes a refused deletion when the refreshed list confirms it is gone", async () => {
		const user = userEvent.setup();
		render(<PresetManagement catalog={catalog(preset)} kinds={[]} />);
		await user.click(screen.getByRole("button", { name: "Eliminar Internet" }));
		const list = Promise.withResolvers<Response>();
		fetcher
			.mockImplementationOnce(async () => answer(409, { message: "Revisa la lista." }))
			.mockReturnValueOnce(list.promise);
		await user.click(screen.getByRole("button", { name: "Eliminar división" }));
		expect(await screen.findByRole("button", { name: /Revisando/ })).toBeDisabled();
		list.resolve(answer(200, catalog()));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(screen.getByRole("status")).toHaveTextContent(/ya no está guardada/);
		expect(writes()).toHaveLength(1);
	});

	it("names the division that already has a suggestion", async () => {
		const { user } = await edit(preset, {
			...preset,
			defaults: { merchantName: "Café" },
			id: "o",
			name: "Otra",
		});
		const merchant = screen.getByLabelText("Comercio");
		await user.clear(merchant);
		await user.type(merchant, "CAFÉ");
		await user.click(save());
		expect(merchant).toHaveFocus();
		expect(merchant).toHaveAccessibleDescription(/ya se sugiere «Otra»/);
		expect(fetcher).not.toHaveBeenCalled();
	});
});
