// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Err, Ok } from "ts-results";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { ExpenseForm } from "@/components/expenses/expense-form";
import { sendReceiptFile, uploadReceipt } from "@/lib/api/receipts";
import { allocateSplitPreset, type PresetCatalog, type SplitPreset } from "@/lib/split-presets";
import type { ExpenseDetail } from "@/lib/types/expense";
import { EMPTY_DRAFT_CONTENT, type ExpenseDraft } from "@/lib/types/expense-draft";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import { allocateReceipt } from "@/lib/types/itemization";
import type { Participant } from "@/lib/types/participant";
import type { StoredReceipt } from "@/lib/types/receipt";
import { expenseFacts } from "@/lib/util/expense-review";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
	useRouter: () => ({ back: vi.fn(), push: navigate, refresh: vi.fn() }),
}));
// jsdom cannot send a file. What matters here is whether the form decides to.
vi.mock("@/lib/api/receipts", () => ({ sendReceiptFile: vi.fn(), uploadReceipt: vi.fn() }));

const CAMILA = "participant_camila";
const participants: Participant[] = [
	{ id: "participant_alvaro", name: "Alvaro", slug: "alvaro", sortOrder: 1 },
	{ id: "participant_camila", name: "Camila", slug: "camila", sortOrder: 2 },
	{ id: "participant_trinidad", name: "Trinidad", slug: "trinidad", sortOrder: 3 },
];
const expenseKinds: ExpenseKind[] = [
	{ iconKey: "other", id: "kind-other", name: "Otro", sortOrder: 1 },
];

function renderForm(
	expense?: ExpenseDetail,
	payers?: Participant[],
	availableParticipants = participants,
) {
	return render(
		<ExpenseForm
			defaultDate="2026-08-31"
			expense={expense}
			expenseKinds={expenseKinds}
			participants={availableParticipants}
			payers={payers}
		/>,
	);
}

function share(participant: Participant, amount: number) {
	return {
		id: `share-${participant.id}`,
		markedByUserId: null,
		paidAt: null,
		paidToParticipantId: "participant_alvaro",
		participant,
		paymentProof: null,
		shareAmountMinor: amount,
		status: "pending" as const,
	};
}

describe("expense form amounts", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	const total = () => screen.getByLabelText("Monto (CLP)");
	const part = (name: string) => screen.getByLabelText(`Monto de ${name}`);

	/** Alvaro paid and shares with Camila. */
	async function startSplit() {
		const user = userEvent.setup();
		renderForm();
		await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), "participant_alvaro");
		const recipients = screen.getByRole("group", { name: "¿Entre quiénes se divide?" });
		await user.click(within(recipients).getByRole("checkbox", { name: "Trinidad" }));
		return user;
	}

	it("keeps the departure warning until the right namesake is removed", async () => {
		const message = "Revisa quién pagó y las personas que siguen en la casa.";
		const reason = "Camila ya no está en la casa. Revisa cómo se reparte su parte.";
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(
					Response.json(
						{
							code: "VALIDATION_ERROR",
							errors: { participantIds: [reason] },
							message,
							unavailable: { participantIds: [participants[2].id] },
						},
						{ status: 400 },
					),
				)
				.mockRejectedValueOnce(new TypeError("offline")),
		);
		const user = userEvent.setup();
		renderForm(undefined, undefined, [
			participants[0],
			participants[1],
			{ ...participants[2], name: "Camila" },
		]);
		await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), "participant_alvaro");
		await user.type(screen.getByLabelText("Nombre del gasto"), "Feria");
		await user.type(total(), "3000");
		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		await waitFor(() => expect(screen.getByText(message)).toHaveFocus());
		await user.type(screen.getByLabelText("Nombre del gasto"), " libre");
		const warning = /Camila \(2\) ya no está en la casa/;
		expect(screen.getByText(warning)).toBeVisible();
		await user.clear(total());
		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		expect(screen.getByText(warning)).toBeVisible();
		await user.type(total(), "3000");
		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		await screen.findByText(/No pudimos confirmar si el gasto se guardó/);
		expect(screen.getByText(warning)).toBeVisible();
		const recipients = screen.getByRole("group", { name: "¿Entre quiénes se divide?" });
		await user.click(within(recipients).getByRole("checkbox", { name: "Camila (1)" }));
		expect(screen.getByText(warning)).toBeVisible();
		await user.click(within(recipients).getByRole("checkbox", { name: "Camila (2)" }));
		expect(screen.queryByText(warning)).not.toBeInTheDocument();
		expect(screen.queryByText(message)).not.toBeInTheDocument();
		expect(total()).toHaveValue("3000");
	});

	// The total is unreadable after each of these prefixes until the last digit arrives.
	it.each([
		["before the total", "", "30.000"],
		["halfway through the total", "30.", "000"],
		["over a pasted total that needs correcting", "30.000,00", "{Backspace>3/}"],
	])("splits the whole total when the mode is chosen %s", async (_moment, before, after) => {
		for (const mode of [/Cuenta abierta/, /Montos específicos/]) {
			const user = await startSplit();
			if (before) await user.type(total(), before);
			await user.click(screen.getByRole("radio", { name: mode }));
			await user.type(total(), after);
			expect(total()).toHaveValue("30.000");
			expect(part("Camila")).toHaveValue("15000");
			expect(part("Alvaro")).toHaveValue("15000");
			cleanup();
		}
	});

	it("never replaces an amount someone wrote, even an unreadable one", async () => {
		const user = await startSplit();
		await user.type(total(), "10.000");
		await user.click(screen.getByRole("radio", { name: /Cuenta abierta/ }));
		// The same amount the split had already worked out.
		await user.clear(part("Camila"));
		await user.type(part("Camila"), "5.000");
		await user.clear(total());
		await user.type(total(), "30.000");
		expect(part("Camila")).toHaveValue("5.000");
		expect(part("Alvaro")).toHaveValue("25000");

		await user.type(part("Camila"), ",5");
		await user.type(total(), "0");
		expect(part("Camila")).toHaveValue("5.000,5");
	});

	it("asks to fix a paid mark that a lower total leaves at $0", async () => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		const user = await startSplit();
		await user.type(screen.getByLabelText("Nombre del gasto"), "Pan");
		await user.type(total(), "2");
		const paid = screen.getByRole("group", { name: "¿Quién ya pagó su parte?" });
		await user.click(within(paid).getByRole("checkbox", { name: /Camila/ }));
		await user.clear(total());
		await user.type(total(), "1");
		expect(screen.getByText(/^Camila tiene \$0 en esta división/)).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		expect(within(paid).getByRole("checkbox", { name: /Camila/ })).toHaveFocus();
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("returns to the total when zero cannot be saved", async () => {
		const user = await startSplit();
		await user.type(screen.getByLabelText("Nombre del gasto"), "Pan");
		await user.type(total(), "0");
		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		expect(total()).toHaveAccessibleDescription(/Ingresa un monto válido/);
		expect(total()).toHaveFocus();
	});
});

describe("saving a new draft", () => {
	const file = new File(["%PDF-1.4"], "boleta.pdf", { type: "application/pdf" });
	const answer = (status: number, body: unknown) =>
		Promise.resolve(Response.json(body, { status }));

	/** The draft as the server holds it now, created from a form that only had a name. */
	function storedDraft(changes: Partial<ExpenseDraft> = {}): ExpenseDraft {
		return {
			content: { ...EMPTY_DRAFT_CONTENT, name: "Feria" },
			id: "draft-1",
			participants: [],
			publishedExpenseId: null,
			receipt: null,
			status: "open",
			version: 1,
			visibility: "private",
			...changes,
		} as ExpenseDraft;
	}

	const uploadedDraft = () =>
		storedDraft({
			receipt: { filename: file.name, contentType: file.type, sizeBytes: file.size },
			version: 2,
		});

	async function writeDraft() {
		const user = userEvent.setup();
		const { container } = renderForm();
		await user.type(screen.getByLabelText("Nombre del gasto"), "Feria");
		await user.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, file);
		return user;
	}

	const save = () => screen.getByRole("button", { name: "Guardar borrador" });

	beforeEach(() => {
		vi.mocked(sendReceiptFile)
			.mockReset()
			.mockResolvedValue(Ok({ draft: uploadedDraft() }));
		navigate.mockReset();
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("keeps the fields closed until the draft and its file are saved", async () => {
		let answerCreation: (response: Response) => void = () => {};
		vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (answerCreation = resolve)));
		let finishUpload = () => {};
		vi.mocked(sendReceiptFile).mockReturnValue(
			new Promise((resolve) => (finishUpload = () => resolve(Ok({ draft: uploadedDraft() })))),
		);
		const user = await writeDraft();
		const name = screen.getByLabelText("Nombre del gasto");
		await user.click(save());
		expect(name).toBeDisabled();
		answerCreation(Response.json({ draft: storedDraft() }, { status: 201 }));
		await waitFor(() => expect(sendReceiptFile).toHaveBeenCalled());
		expect(name).toBeDisabled();
		finishUpload();
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("/expenses/drafts/draft-1"));
		expect(name).toBeDisabled();
	});

	it("reports a refused file separately from the saved draft", async () => {
		vi.stubGlobal("fetch", () => answer(201, { draft: storedDraft() }));
		vi.mocked(sendReceiptFile).mockResolvedValueOnce(
			Err({
				httpStatus: 400,
				message: "Archivo inválido.",
				errors: { receipt: ["El archivo no es un PDF."] },
			}),
		);
		const user = await writeDraft();
		await user.click(save());
		expect(
			await screen.findByText("El borrador se guardó. El archivo no es un PDF."),
		).toBeVisible();
		expect(screen.getByRole("link", { name: /Ir al borrador/ })).toHaveAttribute(
			"href",
			"/expenses/drafts/draft-1/edit#receipt",
		);
	});

	it.each(["offline", "gateway", "unreadable"])(
		"attaches the file only to the untouched draft after a failed save (%s)",
		async (failure) => {
			const fetcher = vi
				.fn()
				.mockImplementationOnce(() =>
					failure === "offline"
						? Promise.reject(new TypeError("offline"))
						: failure === "unreadable"
							? Promise.resolve(new Response("OK"))
							: answer(502, { message: "Error de conexión." }),
				)
				.mockReturnValueOnce(answer(200, { draft: storedDraft() }));
			vi.stubGlobal("fetch", fetcher);
			const user = await writeDraft();
			await user.click(save());
			await screen.findByRole("alert");
			const list = screen.getByRole("link", { name: /Revisar borradores en otra pestaña/ });
			expect(list).toHaveAttribute("href", "/expenses/drafts");
			expect(list).toHaveAttribute("target", "_blank");
			await waitFor(() => expect(screen.getByLabelText("Nombre del gasto")).toBeEnabled());
			await user.click(save());
			await waitFor(() => expect(navigate).toHaveBeenCalledWith("/expenses/drafts/draft-1"));
			expect(sendReceiptFile).toHaveBeenCalledExactlyOnceWith(
				"PUT",
				expect.stringContaining("version=1"),
				file,
				expect.any(Function),
			);
		},
	);

	const newerFile = { contentType: "image/png", filename: "nueva.png", sizeBytes: 9 };
	it.each<[string, number, Partial<ExpenseDraft>, boolean]>([
		["shared", 200, { version: 2, visibility: "household" }, false],
		["given a newer file", 200, { receipt: newerFile, version: 2 }, false],
		[
			"edited, with something else written here",
			409,
			{ content: { ...EMPTY_DRAFT_CONTENT, name: "Feria libre" }, version: 2 },
			true,
		],
	])("leaves alone a draft that was %s before the retry", async (_c, status, changes, another) => {
		const fetcher = vi
			.fn()
			.mockReturnValue(
				answer(status, { code: "IDEMPOTENCY_CONFLICT", draft: storedDraft(changes), message: "" }),
			);
		vi.stubGlobal("fetch", fetcher);
		const user = await writeDraft();
		await user.click(save());

		const explanation = await screen.findByRole("alert");
		expect(explanation).toHaveTextContent("Conservamos su última versión");
		expect(explanation).toHaveTextContent("No subimos «boleta.pdf»");
		const saved = screen.getByRole("link", { name: /Abrir el borrador guardado/ });
		expect(saved).toHaveAttribute("href", "/expenses/drafts/draft-1/edit#receipt");
		if (another) {
			expect(saved).toHaveAccessibleName(/en otra pestaña/);
			expect(saved).toHaveAttribute("target", "_blank");
		}
		// One request: nothing was written over the draft and no file was sent.
		expect(fetcher).toHaveBeenCalledOnce();
		expect(sendReceiptFile).not.toHaveBeenCalled();
		expect(navigate).not.toHaveBeenCalled();

		const button = await screen.findByRole("button", {
			name: another ? "Guardar como otro borrador" : "Guardar borrador",
		});
		if (!another) {
			expect(button).toBeDisabled();
			return;
		}
		fetcher.mockReturnValue(answer(201, { draft: storedDraft({ id: "draft-2" }) }));
		vi.mocked(sendReceiptFile).mockResolvedValueOnce(
			Ok({ draft: { ...uploadedDraft(), id: "draft-2" } }),
		);
		await user.click(button);
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("/expenses/drafts/draft-2"));
		const [first, second] = fetcher.mock.calls.map(
			([, init]) => (JSON.parse(init.body) as { idempotencyKey: string }).idempotencyKey,
		);
		expect(second).not.toBe(first);
	});
});

describe("expense form with saved divisions", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	const [alvaro, camila] = participants;
	const division = (id: string, name: string, values: number[], version = 1): SplitPreset => ({
		defaults: id === "food" ? { household: true } : {},
		id,
		members: [alvaro, camila].map((person, i) => ({
			participantId: person.id,
			value: values[i],
		})),
		method: "percentage",
		name,
		version,
	});
	const catalogOf = (...presets: SplitPreset[]): PresetCatalog => ({
		people: participants.map((person) => ({ ...person, active: true })),
		presets,
		rules: [],
	});
	const food = division("food", "Fruta y verdura", [5_000, 5_000]);
	const internet = division("internet", "Internet", [7_000, 3_000]);
	const form = (presets: PresetCatalog | null, available = participants) => (
		<ExpenseForm
			defaultDate="2026-12-01"
			expenseKinds={expenseKinds}
			participants={available}
			payers={available}
			presets={presets}
		/>
	);
	const json = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), {
			headers: { "content-type": "application/json" },
			status,
		});
	const part = (person: Participant) => screen.getByLabelText(`Monto de ${person.name}`);

	async function reviewInternet(fetcher: typeof fetch) {
		vi.stubGlobal("fetch", fetcher);
		const user = userEvent.setup();
		const view = render(form(catalogOf(food, internet)));
		await user.type(screen.getByLabelText("Monto (CLP)"), "10.000");
		await user.click(screen.getByRole("button", { name: "Ver divisiones" }));
		await user.selectOptions(screen.getByLabelText("División guardada"), "internet");
		return { user, ...view };
	}
	const applyButton = () => screen.getByRole("button", { name: "Aplicar división" });

	it("does not clear a refused payer when a different pair is verified for a split", async () => {
		const former = { ...participants[2], name: "Camila" };
		const catalog = catalogOf(internet);
		catalog.people[2].name = former.name;
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(
					json(400, {
						message: "Revisa quién pagó.",
						unavailable: { payerId: former.id, participantIds: [former.id] },
					}),
				)
				.mockResolvedValueOnce(json(200, allocateSplitPreset(internet, 10_000, catalog.people))),
		);
		const user = userEvent.setup();
		render(form(catalog, [alvaro, camila, former]));
		await user.type(screen.getByLabelText("Nombre del gasto"), "Internet");
		await user.type(screen.getByLabelText("Monto (CLP)"), "10000");
		const payer = screen.getByLabelText("¿Quién pagó?");
		await user.selectOptions(payer, former.id);
		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		const warning = /Camila \(2\) ya no está en la casa. Elige a otra/;
		expect(await screen.findByText(warning)).toBeVisible();
		await user.click(screen.getByRole("button", { name: "Ver divisiones" }));
		await user.click(applyButton());
		expect(screen.getByLabelText("Monto de Camila (1)")).toHaveValue("3000");
		expect(payer).toHaveValue(former.id);
		expect(screen.getByText(warning)).toBeVisible();
		await user.selectOptions(payer, camila.id);
		expect(screen.queryByText(warning)).not.toBeInTheDocument();
	});

	it("keeps each namesake's amount from preview through confirmation even with an unrelated former member", async () => {
		const available = [{ ...alvaro, name: "Camila" }, camila, participants[2]];
		const catalog = catalogOf(internet);
		catalog.people[0].name = "Camila";
		catalog.people.unshift({ ...camila, active: false, id: "former", sortOrder: 0 });
		vi.stubGlobal("fetch", async () =>
			json(200, allocateSplitPreset(internet, 10_000, catalog.people)),
		);
		const user = userEvent.setup();
		render(form(catalog, available));
		await user.type(screen.getByLabelText("Monto (CLP)"), "10000");
		await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), participants[2].id);
		await user.click(screen.getByRole("button", { name: "Ver divisiones" }));
		expect(screen.getByRole("region", { name: "Reparto por persona" })).toHaveTextContent(
			/Camila \(1\).*\$7\.000.*Camila \(2\).*\$3\.000/,
		);
		await user.click(applyButton());
		expect(screen.getByLabelText("Monto de Camila (1)")).toHaveValue("7000");
		expect(screen.getByLabelText("Monto de Camila (2)")).toHaveValue("3000");
		const marks = within(screen.getByRole("group", { name: "¿Quién ya pagó su parte?" }));
		expect(marks.getByRole("checkbox", { name: /Camila \(2\).*3\.000/ })).toBeVisible();
	});

	it("retries the initial list without leaving the expense or applying a suggestion", async () => {
		const user = userEvent.setup();
		vi.stubGlobal("fetch", async () => json(200, catalogOf(internet)));
		render(form(null));
		await user.type(screen.getByLabelText("Nombre del gasto"), "Antes del corte");
		await user.type(screen.getByLabelText("Monto (CLP)"), "10000");
		await user.click(screen.getByRole("button", { name: "Reintentar carga" }));
		expect(await screen.findByText("$7.000")).toBeInTheDocument();
		await user.keyboard("{Escape}");
		expect(screen.getByRole("radio", { name: /Partes iguales/ })).toBeChecked();
		expect(screen.getByLabelText("Nombre del gasto")).toHaveValue("Antes del corte");
	});

	it("lets a member review a repaired division before copying any amounts", async () => {
		const broken = catalogOf(food);
		broken.people[1].active = false;
		const repaired = division("food", food.name, [6_000, 4_000], 2);
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(json(200, catalogOf(repaired)))
			.mockResolvedValueOnce(json(200, allocateSplitPreset(repaired, 10_000, catalogOf().people)));
		vi.stubGlobal("fetch", fetcher);
		const user = userEvent.setup();
		render(form(broken, [alvaro, participants[2]]));
		await user.type(screen.getByLabelText("Nombre del gasto"), "Pan");
		await user.type(screen.getByLabelText("Monto (CLP)"), "10000");
		await user.click(screen.getByRole("button", { name: "Ver divisiones" }));
		expect(screen.getByRole("alert")).toHaveTextContent(/Camila.*administra/);
		expect(applyButton()).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Actualizar lista" }));
		expect(screen.getByLabelText("División guardada")).toHaveFocus();
		expect(screen.getByRole("radio", { name: /Partes iguales/ })).toBeChecked();
		expect(screen.queryByRole("checkbox", { name: "Camila" })).not.toBeInTheDocument();
		await user.click(applyButton());
		expect(JSON.parse(fetcher.mock.lastCall![1].body)).toMatchObject({ version: 2 });
		expect(part(camila)).toHaveValue("4000");
		await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), camila.id);
		expect(screen.getByLabelText("¿Quién pagó?")).toHaveValue(camila.id);
		expect(screen.getByLabelText("Nombre del gasto")).toHaveValue("Pan");
	});

	it("ignores an old refresh after switching divisions and keeps an empty list refreshable", async () => {
		const late = Promise.withResolvers<Response>();
		const fetcher = vi
			.fn()
			.mockReturnValueOnce(late.promise)
			.mockResolvedValueOnce(json(200, catalogOf()));
		const { user } = await reviewInternet(fetcher);
		const refresh = screen.getByRole("button", { name: "Actualizar lista" });
		const selector = screen.getByLabelText("División guardada");
		await user.click(refresh);
		await user.selectOptions(selector, "food");
		await user.click(refresh);
		await act(async () => late.resolve(json(200, catalogOf(food))));
		expect(selector).toHaveAccessibleDescription(/No quedan divisiones/);
		expect(refresh).toHaveFocus();
		expect(applyButton()).toBeDisabled();
		await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancelar" }));
		expect(screen.getByRole("button", { name: "Ver divisiones" })).toHaveFocus();
	});

	it("keeps receipt payment reminders but clears current marks when applying a division", async () => {
		vi.stubGlobal("fetch", async () =>
			json(200, allocateSplitPreset(food, 9_000, catalogOf().people)),
		);
		const user = userEvent.setup();
		render(form(catalogOf(food)));
		await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), participants[2].id);
		await user.type(screen.getByLabelText("Monto (CLP)"), "9000");
		await user.click(screen.getByRole("radio", { name: /Por productos/ }));
		await user.type(screen.getByLabelText("Precio del producto 1"), "9000");
		const paid = within(screen.getByRole("group", { name: "¿Quién ya pagó su parte?" }));
		const mark = () => paid.getByRole("checkbox", { name: /Camila/ });
		await user.click(mark());
		await user.click(screen.getByRole("radio", { name: /Partes iguales/ }));
		expect(mark()).toHaveAccessibleDescription(/había pagado \$3\.000/);
		await user.click(paid.getByRole("checkbox", { name: /Alvaro/ }));
		await user.click(screen.getByRole("button", { name: "Ver divisiones" }));
		await user.click(applyButton());
		expect(paid.getByRole("checkbox", { name: /Alvaro/ })).not.toBeChecked();
		expect(mark()).toHaveAccessibleDescription(/había pagado \$3\.000/);
		await user.click(mark());
		expect(mark()).not.toHaveAccessibleDescription();
	});

	it("keeps naming the applied copy, whatever is suggested, adjusted or renamed later", async () => {
		const { rerender, user } = await reviewInternet(async () =>
			json(200, allocateSplitPreset(internet, 10_000, catalogOf().people)),
		);
		await user.click(applyButton());
		const amounts = await screen.findByRole("group", { name: "Montos por persona" });
		await waitFor(() => expect(amounts).toHaveFocus());
		expect(amounts).toHaveAccessibleDescription("Copiados de «Internet».");
		expect(part(alvaro)).toHaveValue("7000");
		expect(screen.getByText("Sugerida para la casa: Fruta y verdura")).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Ver divisiones" }));
		expect(screen.getByLabelText("División guardada")).toHaveValue("internet");
		expect(screen.getByLabelText("División guardada")).toHaveAccessibleDescription(
			/Aplicada en este gasto/,
		);
		await user.keyboard("{Escape}");
		await user.click(screen.getByRole("button", { name: "Ajustar montos" }));
		expect(part(alvaro)).toHaveFocus();

		const total = screen.getByLabelText("Monto (CLP)");
		await user.clear(total);
		await user.type(total, "12.000");
		expect(screen.getByText(/Se aplicó sobre \$10\.000/)).toBeInTheDocument();
		await user.clear(part(alvaro));
		await user.type(part(alvaro), "9.000");
		expect(screen.getByText("Aplicada y ajustada a mano.")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Ver divisiones" }));
		expect(screen.getByLabelText("División guardada")).toHaveAccessibleDescription(
			/ajustaste los montos/i,
		);

		rerender(form(catalogOf(food, division("internet", "Wifi", [1_000, 9_000], 2))));
		expect(screen.getByLabelText("División guardada")).toHaveAccessibleDescription(
			/división guardada cambió/i,
		);
		await user.keyboard("{Escape}");
		expect(amounts).toHaveAccessibleDescription("Copiados de «Internet» y ajustados a mano.");
		expect(part(alvaro)).toHaveValue("9.000");
		expect(part(camila)).toHaveValue("3000");
	});

	it("shows the current amounts when the division changed, without touching the expense", async () => {
		const changed = division("internet", "Internet", [2_000, 8_000], 2);
		const fetcher = vi
			.fn()
			.mockRejectedValueOnce(new TypeError("offline"))
			.mockResolvedValueOnce(
				json(409, { catalog: catalogOf(food, changed), message: "La división cambió." }),
			)
			.mockResolvedValueOnce(json(200, allocateSplitPreset(changed, 10_000, catalogOf().people)));
		const { user } = await reviewInternet(fetcher);
		await user.click(applyButton());
		await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
		await user.click(screen.getByRole("button", { name: "Reintentar" }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("La división cambió."));
		expect(screen.getByRole("alert")).toHaveFocus();
		const shares = within(screen.getByRole("region", { name: "Reparto por persona" }));
		expect(shares.getByText("Alvaro").parentElement).toHaveTextContent(/20 %.*\$2\.000/);
		expect(screen.getByRole("radio", { name: /Partes iguales/ })).toBeChecked();

		await user.click(applyButton());
		await waitFor(() => expect(part(alvaro)).toHaveValue("2000"));
		expect(JSON.parse(fetcher.mock.lastCall![1].body)).toMatchObject({ version: 2 });
	});
});

describe("expense form payer and share recipients", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("keeps receipt line allocations out of preset replacement", () => {
		const participantIds = participants.slice(0, 2).map((p) => p.id);
		const { itemization } = allocateReceipt({
			amountMinor: 100,
			participantIds,
			itemization: { items: [{ label: "Pan", netAmountMinor: 100 }] },
		});
		render(
			<ExpenseForm
				defaultDate="2026-12-01"
				expenseKinds={expenseKinds}
				participants={participants}
				expense={{
					id: "receipt",
					name: "Compra",
					amountMinor: 100,
					currency: "CLP",
					description: null,
					hasReceipt: true,
					receiptContentType: "image/jpeg",
					receiptFilename: "pan.jpg",
					receiptSizeBytes: 100,
					createdByUserId: "a",
					createdAt: "2026-12-01",
					updatedAt: "2026-12-01",
					expenseDate: "2026-12-01",
					kind: expenseKinds[0],
					payer: participants[0],
					shares: [share(participants[0], 50), share(participants[1], 50)],
					splitMode: "custom",
					itemization,
				}}
				presets={{
					people: participants.map((p) => ({ ...p, active: true })),
					rules: [],
					presets: [
						{
							name: "Solo una persona",
							id: "solo",
							version: 1,
							method: "equal",
							members: [{ participantId: participantIds[0], value: null }],
							defaults: { household: true },
						},
					],
				}}
			/>,
		);
		expect(screen.queryByRole("button", { name: "Ver divisiones" })).not.toBeInTheDocument();
		const totals = within(screen.getByLabelText("Lo que le toca a cada persona"));
		expect(totals.getByRole("term", { name: "Camila" }).parentElement).toHaveTextContent("$50");
	});

	it("keeps an equal-split payer outside the recipients and auto-adds them for an open split", () => {
		renderForm();
		const payer = screen.getByLabelText("¿Quién pagó?");
		const recipients = screen.getByRole("group", { name: "¿Entre quiénes se divide?" });
		const alvaroRecipient = within(recipients).getByRole("checkbox", { name: "Alvaro" });

		fireEvent.change(payer, { target: { value: "participant_alvaro" } });
		fireEvent.click(alvaroRecipient);
		expect(alvaroRecipient).not.toBeChecked();
		expect(payer).toHaveValue("participant_alvaro");

		fireEvent.click(screen.getByRole("radio", { name: /Cuenta abierta/ }));
		expect(alvaroRecipient).toBeChecked();
		expect(alvaroRecipient).toBeDisabled();
	});

	it("preserves an inactive current external payer without offering inactive former recipients", () => {
		const expense: ExpenseDetail = {
			amountMinor: 10_000,
			createdAt: "2026-08-31T12:00:00.000Z",
			createdByUserId: "user_admin",
			currency: "CLP",
			description: null,
			expenseDate: "2026-08-31",
			hasReceipt: false,
			id: "expense-external-payer",
			kind: expenseKinds[0],
			name: "Compra histórica",
			payer: participants[0],
			receiptContentType: null,
			receiptFilename: null,
			receiptSizeBytes: null,
			shares: [share(participants[1], 5_000), share(participants[2], 5_000)],
			splitMode: "equal",
			updatedAt: "2026-08-31T12:00:00.000Z",
		};
		renderForm(expense, [participants[0], participants[2]], participants.slice(1));

		const payer = screen.getByLabelText("¿Quién pagó?");
		expect(payer).toHaveValue("participant_alvaro");
		expect(within(payer).getByRole("option", { name: "Alvaro" })).toBeInTheDocument();
		expect(within(payer).queryByRole("option", { name: "Camila" })).not.toBeInTheDocument();
		expect(screen.getByRole("radio", { name: /Cuenta abierta/ })).toBeDisabled();
		expect(screen.getByText(/elige primero a una persona activa/)).toBeInTheDocument();
		const recipients = screen.getByRole("group", { name: "¿Entre quiénes se divide?" });
		expect(within(recipients).queryByRole("checkbox", { name: "Alvaro" })).not.toBeInTheDocument();
		expect(within(recipients).getByRole("checkbox", { name: "Camila" })).toBeChecked();
	});

	it("retries a lost save with the same key, and starts over once the purchase changes", async () => {
		const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("offline"));
		vi.stubGlobal("fetch", fetcher);
		renderForm();
		fireEvent.change(screen.getByLabelText("Nombre del gasto"), { target: { value: "Pan" } });
		fireEvent.change(screen.getByLabelText("Monto (CLP)"), { target: { value: "3000" } });
		fireEvent.change(screen.getByLabelText("¿Quién pagó?"), {
			target: { value: "participant_alvaro" },
		});
		const save = async () => {
			const calls = fetcher.mock.calls.length;
			fireEvent.click(await screen.findByRole("button", { name: "Guardar gasto" }));
			await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(calls + 1));
			await screen.findByText(/No pudimos confirmar si el gasto se guardó/);
			const body = JSON.parse(fetcher.mock.calls[calls][1]!.body as string) as {
				idempotencyKey: string;
			};
			return body.idempotencyKey;
		};
		const key = await save();
		expect(key).toEqual(expect.any(String));
		expect(await save()).toBe(key);
		fireEvent.change(screen.getByLabelText("Monto (CLP)"), { target: { value: "3500" } });
		expect(await save()).not.toBe(key);
	});
});

describe("a new expense with pasted lines", () => {
	const fetcher = vi.fn(() => Promise.reject(new TypeError("offline")));
	beforeEach(() => {
		fetcher.mockClear();
		vi.stubGlobal("fetch", fetcher);
	});
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	const paste = () => screen.getByRole("textbox", { name: /Pega o escribe una línea/ });
	const body = () =>
		JSON.parse(String((fetcher.mock.calls.at(-1) as unknown as [string, RequestInit])[1].body));

	async function start(text: string) {
		const user = userEvent.setup();
		renderForm();
		await user.type(screen.getByLabelText("Nombre del gasto"), "Feria");
		await user.selectOptions(screen.getByLabelText("¿Quién pagó?"), "participant_alvaro");
		await user.click(screen.getByRole("radio", { name: /Por productos/ }));
		await user.click(screen.getByRole("button", { name: /^Pegar\s*líneas/ }));
		await user.click(paste());
		await user.paste(text);
		return user;
	}

	it("asks before leaving out a hidden receipt discount, even without products", async () => {
		const user = userEvent.setup();
		renderForm();
		await user.click(screen.getByRole("radio", { name: /Por productos/ }));
		await user.type(screen.getByLabelText("Descuento de la boleta"), "750");
		await user.click(screen.getByRole("radio", { name: /Partes iguales/ }));
		const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
		await user.click(screen.getByRole("button", { name: "Cancelar" }));
		expect(ask).toHaveBeenCalledOnce();
		await user.click(screen.getByRole("button", { name: "Guardar borrador" }));
		expect(ask).toHaveBeenLastCalledWith(expect.stringContaining("sin el descuento"));
		expect(fetcher).not.toHaveBeenCalled();
		await user.click(screen.getByRole("radio", { name: /Por productos/ }));
		expect(screen.getByLabelText("Descuento de la boleta")).toHaveValue("750");
	});

	it("keeps a pasted discount until the existing discount can be read", async () => {
		const user = await start("Descuento tarjeta -1.000");
		const discount = screen.getByLabelText("Descuento de la boleta");
		await user.type(discount, "12,50");
		const apply = screen.getByRole("button", { name: "Aplicar" });
		expect(apply).toBeDisabled();
		expect(paste()).toHaveValue("Descuento tarjeta -1.000");
		expect(screen.getByText(/Corrige el descuento de la boleta antes de/)).toBeVisible();
		await user.clear(discount);
		await user.type(discount, "500");
		await user.click(apply);
		expect(discount).toHaveValue("1.500");
	});

	it("assigns all written products without claiming the empty row added by Enter", async () => {
		const user = await start("Pan 1.000\nTotal 1.000");
		await user.click(screen.getByRole("button", { name: "Agregar 1 línea" }));
		await user.click(screen.getByLabelText("Precio del producto 1"));
		await user.keyboard("{Enter}");
		expect(screen.getByLabelText("Nombre del producto 2")).toHaveValue("");
		await user.click(screen.getByLabelText("Seleccionar todas las líneas"));
		await user.click(screen.getByRole("button", { name: /Asignar/ }));
		const picker = within(
			screen.getByText("1 línea para…").closest<HTMLElement>('[role="dialog"]')!,
		);
		await user.click(picker.getByLabelText("Camila"));
		await user.keyboard("{Enter}");
		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		expect(body().itemization.items).toMatchObject([{ label: "Pan", participantIds: [CAMILA] }]);
	});

	it("cancels a staged assignment when its keyboard anchor is deselected", async () => {
		const user = await start("Pan 1.000\nTé 2.000\nTotal 3.000");
		await user.click(screen.getByRole("button", { name: "Agregar 2 líneas" }));
		await user.click(screen.getByLabelText("Seleccionar todas las líneas"));
		const tea = screen.getByLabelText("Seleccionar producto 2: Té");
		tea.focus();
		await user.keyboard("{Enter}");
		expect(screen.getByText("2 líneas para…")).toBeInTheDocument();
		await user.click(tea);
		expect(screen.queryByText("2 líneas para…")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: /Asignar/ }));
		const picker = within(
			screen.getByText("1 línea para…").closest<HTMLElement>('[role="dialog"]')!,
		);
		await user.click(picker.getByLabelText("Camila"));
		await user.keyboard("{Enter}");
		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		const [first, second] = body().itemization.items;
		expect(first.participantIds).toEqual([CAMILA]);
		expect(second.participantIds).toBeUndefined();
	});

	it("keeps a failed product ahead of later lines when a discount peso depends on their order", async () => {
		const text =
			"Queso 1,500 (Camila)\nOferta -500\nPan 1.000 (Trinidad)\nDescuento -1\nTotal 1.999";
		const user = await start(text);
		expect(screen.getByRole("button", { name: "Agregar 1 línea" })).toBeDisabled();
		expect(screen.getByText(/conservar el orden/)).toBeVisible();
		fireEvent.change(paste(), { target: { value: text.replace("1,500", "1.500") } });
		await user.click(screen.getByRole("button", { name: "Agregar 2 líneas" }));
		expect(screen.getByLabelText("Lo que le toca a cada persona")).toHaveTextContent(
			/Camila\$999.*Trinidad\$1\.000/,
		);
	});

	it("gives the same shares when a product and its offer are corrected after the rest", async () => {
		const user = await start(
			"Pan 10.000 (Trinidad)\nQueso 5,990 (Camila)\nOferta -1.000\nTotal 14.990",
		);
		await user.click(screen.getByRole("button", { name: "Agregar 1 línea" }));
		expect(paste()).toHaveValue("Queso 5,990 (Camila)\nOferta -1.000");
		expect(screen.getByLabelText("Descuento de la boleta")).toHaveValue("");
		fireEvent.change(paste(), { target: { value: "Queso 5.990 (Camila)\nOferta -1.000" } });
		await user.click(screen.getByRole("button", { name: "Agregar 1 línea" }));
		expect(screen.getByText("Cuadra con el total")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Guardar gasto" }));
		expect(body()).toMatchObject({
			amountMinor: 14_990,
			itemization: {
				discountMinor: 0,
				items: [
					{ netAmountMinor: 10_000, participantIds: ["participant_trinidad"] },
					{ lineDiscountMinor: 1_000, netAmountMinor: 4_990, participantIds: [CAMILA] },
				],
			},
		});
	});

	it.each(["Guardar gasto", "Guardar borrador"])(
		"brings back the text of a closed panel before «%s»",
		async (button) => {
			const user = await start("Pan 10.000");
			await user.type(screen.getByLabelText("Total de la boleta (CLP)"), "9000");
			await user.click(screen.getByRole("button", { name: /^Pegar\s*líneas/ }));
			expect(screen.queryByRole("textbox", { name: /Pega o escribe/ })).not.toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: button }));
			expect(paste()).toHaveFocus();
			expect(paste()).toHaveValue("Pan 10.000");

			// Another division has no place for that text, so leaving it out is a decision.
			await user.click(screen.getByRole("radio", { name: /Partes iguales/ }));
			const ask = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
			await user.click(screen.getByRole("button", { name: button }));
			expect(paste()).toHaveFocus();
			expect(fetcher).not.toHaveBeenCalled();
			await user.click(screen.getByRole("radio", { name: /Partes iguales/ }));
			ask.mockReturnValueOnce(true);
			await user.click(screen.getByRole("button", { name: button }));
			expect(fetcher).toHaveBeenCalledOnce();
			expect(JSON.stringify(body())).not.toContain("Pan");
		},
	);
});

describe("expense form with receipt lines", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	/** Recorded before the current rounding: dividing these lines again would move a peso. */
	const expense: ExpenseDetail = {
		amountMinor: 1_001,
		createdAt: "2026-08-31T12:00:00.000Z",
		createdByUserId: "user_admin",
		currency: "CLP",
		description: null,
		expenseDate: "2026-08-31",
		hasReceipt: false,
		id: "expense-itemized",
		itemization: {
			defaultParticipantIds: ["participant_alvaro", "participant_camila"],
			discountMinor: 0,
			items: [
				{
					discountMinor: 0,
					finalAmountMinor: 1_001,
					id: "pan",
					label: "Pan",
					netAmountMinor: 1_001,
					shareAllocations: [
						{ participantId: "participant_alvaro", shareAmountMinor: 500 },
						{ participantId: "participant_camila", shareAmountMinor: 501 },
					],
				},
			],
		},
		kind: expenseKinds[0],
		name: "Feria",
		payer: participants[0],
		receiptContentType: null,
		receiptFilename: null,
		receiptSizeBytes: null,
		shares: [share(participants[0], 500), share(participants[1], 501)],
		splitMode: "custom",
		updatedAt: "2026-08-31T12:00:00.000Z",
		version: 4,
	};

	function save() {
		// An answer that never came would keep every later form in this file saving.
		const request = vi.fn(() => Promise.reject(new TypeError("offline")));
		vi.stubGlobal("fetch", request);
		fireEvent.click(screen.getByRole("button", { name: "Guardar cambios" }));
		const [call] = request.mock.calls as unknown as [string, RequestInit][];
		return call && JSON.parse(String(call[1].body));
	}

	it.each([
		["Precio del producto 1", "12.50"],
		["Precio del producto 1", "2x1.390"],
		["Descuento del producto 1", "1.000,50"],
		["Descuento de la boleta", "1.50"],
	])("keeps an unreadable amount in «%s» as written and never saves it", (field, text) => {
		renderForm(expense);
		const input = screen.getByLabelText(field);
		act(() => input.focus());
		fireEvent.change(input, { target: { value: text } });
		act(() => input.blur());
		expect(input).toHaveValue(text);
		expect(screen.queryByText("Cuadra con el total")).not.toBeInTheDocument();
		expect(save()).toBeUndefined();
		expect(input).toHaveFocus();
		expect(input).toHaveValue(text);

		// Grouped digits are whole pesos, with or without the sign.
		fireEvent.change(input, { target: { value: "$1.390" } });
		act(() => input.blur());
		expect(input).toHaveValue("1.390");
	});

	it.each([
		["recovers the discount an older receipt kept only in its products", undefined, "100", true],
		["shows a recorded $0 discount that its products contradict", 0, "", false],
	])("%s, and renames the expense", (_, discountMinor, shown, balanced) => {
		const itemization = structuredClone(expense.itemization!);
		Object.assign(itemization, { discountMinor });
		Object.assign(itemization.items[0], { discountMinor: 100, netAmountMinor: 1_101 });
		renderForm({ ...expense, itemization });
		expect(screen.getByLabelText("Descuento de la boleta")).toHaveValue(shown);
		expect(Boolean(screen.queryByText("Cuadra con el total"))).toBe(balanced);
		expect(Boolean(screen.queryByText("Las líneas superan el total por $100"))).toBe(!balanced);
		fireEvent.change(screen.getByLabelText("Nombre del gasto"), { target: { value: "Verduras" } });
		expect(save()).toEqual({
			action: "correct",
			changes: { details: { name: "Verduras" } },
			openedVersion: 4,
		});
	});

	it("keeps a stale refusal on the assigned line when the person resumes editing", async () => {
		const opened = structuredClone(expense);
		opened.itemization!.items.unshift({ ...opened.itemization!.items[0], id: "first" });
		opened.amountMinor *= 2;
		const former = participants[2].id;
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValueOnce(
				Response.json(
					{
						code: "VERSION_CONFLICT",
						message: "Revisa las personas.",
						before: { ...expenseFacts(expense), name: "Feria libre" },
						unavailable: { participantIds: [former] },
						version: 5,
					},
					{ status: 409 },
				),
			),
		);
		const user = userEvent.setup();
		renderForm(opened, undefined, [
			participants[0],
			participants[1],
			{ ...participants[2], name: "Camila" },
		]);
		// A cleared row still has a position in the editor, but isn't sent as a product.
		await user.clear(screen.getByLabelText("Nombre del producto 1"));
		await user.clear(screen.getByLabelText("Precio del producto 1"));
		fireEvent.change(screen.getByLabelText("Total de la boleta (CLP)"), {
			target: { value: "1001" },
		});
		await user.click(screen.getByRole("button", { name: /Personas del producto 2/ }));
		const done = screen.getByText("Listo");
		const picker = within(done.closest<HTMLElement>('[role="dialog"]')!);
		fireEvent.click(picker.getByLabelText("Camila (2)"));
		fireEvent.click(done);
		await user.click(screen.getByRole("button", { name: "Guardar cambios" }));
		const dialog = await screen.findByRole("dialog", { name: "Revisa la corrección" });
		const warning = /Línea 2 \(Pan\): Camila \(2\) ya no está/;
		expect(dialog).toHaveTextContent(warning);
		await user.click(within(dialog).getByRole("button", { name: "Seguir editando" }));
		expect(screen.getByText(warning)).toBeVisible();
	});

	it("rechecks the original total when the person puts it back after a lost save", async () => {
		const opened = {
			...expense,
			amountMinor: 1000,
			itemization: null,
			splitMode: "equal" as const,
			shares: participants.slice(0, 2).map((person) => share(person, 500)),
		};
		const before = expenseFacts(opened);
		const request = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({
					after: { ...before, amountMinor: 2000, name: "Asado" },
					attachment: null,
					before,
					input: { amountMinor: 2000, name: "Asado" },
					people: [],
					version: 4,
				}),
			)
			.mockRejectedValueOnce(new TypeError("offline"))
			.mockResolvedValueOnce(
				Response.json(
					{
						code: "VERSION_CONFLICT",
						message: "Revisa las líneas.",
						before: { ...before, amountMinor: 2000, name: "Asado" },
						version: 5,
					},
					{ status: 409 },
				),
			);
		vi.stubGlobal("fetch", request);
		const user = userEvent.setup();
		renderForm(opened);
		const total = screen.getByLabelText("Monto (CLP)");
		fireEvent.change(total, { target: { value: "2000" } });
		fireEvent.change(screen.getByLabelText("Nombre del gasto"), { target: { value: "Asado" } });
		const save = screen.getByRole("button", { name: "Guardar cambios" });
		save.focus();
		await user.keyboard("{Enter}");
		const dialog = within(await screen.findByRole("dialog", { name: "Revisa la corrección" }));
		await user.click(dialog.getByRole("button", { name: "Guardar cambios" }));
		await dialog.findByText(/No pudimos confirmar si los cambios/);
		await user.click(dialog.getByRole("button", { name: "Seguir editando" }));
		fireEvent.change(total, { target: { value: "1000" } });
		await user.click(save);
		expect(JSON.parse(request.mock.calls.at(-1)![1].body).changes).toMatchObject({
			details: { name: "Asado" },
			division: { amountMinor: 1000 },
		});
		const conflict = await screen.findByRole("dialog", { name: "Revisa la corrección" });
		expect(conflict).not.toHaveTextContent("No guardamos nada");
		expect(conflict).toHaveTextContent(/intento anterior/);
	});

	describe("with a new file", () => {
		const file = new File(["%PDF-1.4"], "boleta.pdf", { type: "application/pdf" });
		const original: StoredReceipt = { filename: "original.pdf", id: "original", sizeBytes: 10 };
		const newer: StoredReceipt = { filename: "de-camila.pdf", id: "newer", sizeBytes: 20 };

		function reviewed(attachment: StoredReceipt | null, version = expense.version) {
			const before = expenseFacts(expense);
			return Response.json({
				after: { ...before, name: "Verduras" },
				attachment,
				before,
				input: { name: "Verduras" },
				people: [],
				version,
			});
		}

		async function renameWithFile(request: Mock) {
			vi.mocked(uploadReceipt).mockReset().mockResolvedValue(Ok(expense));
			vi.stubGlobal("fetch", request);
			const user = userEvent.setup();
			const { container } = renderForm(expense);
			fireEvent.change(screen.getByLabelText("Nombre del gasto"), {
				target: { value: "Verduras" },
			});
			await user.upload(container.querySelector<HTMLInputElement>("#receipt")!, file);
			screen.getByRole("button", { name: "Guardar cambios" }).focus();
			await user.keyboard("{Enter}");
			return user;
		}

		it("asks about a file that arrived while an earlier save went unconfirmed", async () => {
			const request = vi
				.fn()
				.mockResolvedValueOnce(reviewed(null))
				.mockRejectedValueOnce(new TypeError("offline"))
				.mockResolvedValueOnce(
					Response.json({ attachment: newer, unchanged: true, version: expense.version! + 2 }),
				);
			const user = await renameWithFile(request);
			await screen.findByText(/No pudimos confirmar si los cambios se guardaron/);
			const submit = await screen.findByRole("button", { name: "Guardar cambios" });
			await waitFor(() => expect(submit).toBeEnabled());
			submit.focus();
			await user.keyboard("{Enter}");

			const dialog = await screen.findByRole("dialog", { name: "El comprobante cambió" });
			expect(dialog).toHaveTextContent("de-camila.pdf");
			expect(uploadReceipt).not.toHaveBeenCalled();
			vi.mocked(uploadReceipt).mockResolvedValueOnce(Ok(expense));
			await user.click(within(dialog).getByRole("button", { name: "Reemplazar comprobante" }));
			await waitFor(() =>
				expect(uploadReceipt).toHaveBeenCalledWith(expense.id, file, newer, expect.any(Function)),
			);
			expect(request.mock.calls.filter(([, init]) => init.method === "PATCH")).toHaveLength(1);
		});

		it("forgets a declined attachment even when the form is submitted again", async () => {
			const unchanged = (attachment: StoredReceipt | null) =>
				Response.json({ attachment, unchanged: true, version: 4 });
			const request = vi
				.fn()
				.mockResolvedValueOnce(unchanged(original))
				.mockResolvedValueOnce(unchanged(null));
			vi.stubGlobal("fetch", request);
			vi.mocked(uploadReceipt)
				.mockReset()
				.mockResolvedValueOnce(
					Err({ code: "RECEIPT_CHANGED", httpStatus: 409, message: "Cambió.", receipt: null }),
				)
				.mockResolvedValue(Ok(expense));
			const user = userEvent.setup();
			const { container } = renderForm(expense);
			await user.upload(container.querySelector<HTMLInputElement>("#receipt")!, file);
			const submit = screen.getByRole("button", { name: "Guardar cambios" });
			submit.focus();
			await user.keyboard("{Enter}");
			await user.click(await screen.findByRole("button", { name: "Reemplazar comprobante" }));
			await user.click(await screen.findByRole("button", { name: "No adjuntar" }));
			await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
			submit.focus();
			await user.keyboard("{Enter}");
			expect(uploadReceipt).toHaveBeenCalledOnce();
			expect(
				screen.queryByRole("button", { name: "Quitar archivo seleccionado" }),
			).not.toBeInTheDocument();
		});

		it("asks before attaching a first file after the recheck finds the correction already saved", async () => {
			const request = vi
				.fn()
				.mockResolvedValueOnce(reviewed(null))
				.mockResolvedValueOnce(
					Response.json({ code: "VERSION_CONFLICT", message: "Cambió." }, { status: 409 }),
				)
				.mockRejectedValueOnce(new TypeError("offline"))
				.mockResolvedValueOnce(Response.json({ attachment: null, unchanged: true, version: 5 }));
			const user = await renameWithFile(request);
			await screen.findByText(/No pudimos conectarnos/);
			(await screen.findByRole("button", { name: "Guardar cambios" })).focus();
			await user.keyboard("{Enter}");
			expect(uploadReceipt).not.toHaveBeenCalled();
			const dialog = await screen.findByRole("dialog", { name: "¿Adjuntar el comprobante?" });
			expect(dialog).toHaveTextContent("boleta.pdf");
			await user.click(within(dialog).getByRole("button", { name: "Adjuntar comprobante" }));
			expect(uploadReceipt).toHaveBeenCalledExactlyOnceWith(
				expense.id,
				file,
				null,
				expect.any(Function),
			);
			expect(request.mock.calls.filter(([, init]) => init.method === "PATCH")).toHaveLength(1);
		});

		it("does not claim the first upload failed when only the second rejection is known", async () => {
			const request = vi
				.fn()
				.mockResolvedValueOnce(reviewed(null))
				.mockRejectedValueOnce(new TypeError("offline"))
				.mockResolvedValueOnce(Response.json({ attachment: null, unchanged: true, version: 5 }));
			const user = await renameWithFile(request);
			await screen.findByText(/No pudimos confirmar si los cambios/);
			(await screen.findByRole("button", { name: "Guardar cambios" })).focus();
			await user.keyboard("{Enter}");
			const dialog = within(
				await screen.findByRole("dialog", { name: "¿Adjuntar el comprobante?" }),
			);
			vi.mocked(uploadReceipt)
				.mockResolvedValueOnce(Err({ code: "NETWORK_ERROR", message: "Sin respuesta." }))
				.mockResolvedValueOnce(
					Err({ code: "RECEIPT_NOT_SAVED", message: "No se guardó.", httpStatus: 503 }),
				);
			await user.click(dialog.getByRole("button", { name: "Adjuntar comprobante" }));
			await dialog.findByText(/No pudimos confirmar si el comprobante/);
			(await dialog.findByRole("button", { name: "Adjuntar comprobante" })).focus();
			await user.keyboard("{Enter}");
			expect(uploadReceipt).toHaveBeenCalledTimes(2);
			await user.keyboard("{Escape}");
			expect(await screen.findByRole("alert")).toHaveTextContent(
				"No pudimos confirmar si el comprobante se subió",
			);
		});

		it("rechecks a correction in the dialog after losing the save response", async () => {
			const request = vi
				.fn()
				.mockResolvedValueOnce(reviewed(original, expense.version! + 1))
				.mockRejectedValueOnce(new TypeError("offline"))
				.mockRejectedValueOnce(new TypeError("offline"))
				.mockResolvedValueOnce(
					Response.json({ attachment: newer, unchanged: true, version: expense.version! + 2 }),
				);
			const user = await renameWithFile(request);
			const confirm = within(await screen.findByRole("dialog", { name: "Revisa la corrección" }));
			await user.click(confirm.getByRole("button", { name: "Guardar y reemplazar archivo" }));
			await confirm.findByText(/No pudimos confirmar si los cambios se guardaron/);
			(await confirm.findByRole("button", { name: "Volver a revisar" })).focus();
			await user.keyboard("{Enter}");
			await confirm.findByText(/No pudimos conectarnos/);
			expect(confirm.queryByText(/Tu corrección todavía no se guarda/)).not.toBeInTheDocument();
			expect(confirm.getByText(/intento anterior/i)).toBeVisible();
			(await confirm.findByRole("button", { name: "Volver a revisar" })).focus();
			await user.keyboard("{Enter}");
			expect(
				await screen.findByRole("dialog", { name: "El comprobante cambió" }),
			).toHaveTextContent("de-camila.pdf");
			expect(request.mock.calls.filter(([, init]) => init.method === "PATCH")).toHaveLength(1);
			expect(uploadReceipt).not.toHaveBeenCalled();
		});

		it("replaces only the reviewed file, even if the saved correction names a newer one", async () => {
			const request = vi
				.fn()
				.mockResolvedValueOnce(reviewed(original))
				.mockResolvedValueOnce(Response.json({ ...expense, receiptFilename: newer.filename }));
			const user = await renameWithFile(request);
			vi.mocked(uploadReceipt).mockResolvedValueOnce(
				Err({ code: "RECEIPT_CHANGED", httpStatus: 409, message: "Cambió.", receipt: newer }),
			);
			const review = await screen.findByRole("dialog", { name: "Revisa la corrección" });
			expect(review).toHaveTextContent("original.pdf");
			await user.click(
				within(review).getByRole("button", { name: "Guardar y reemplazar archivo" }),
			);

			const dialog = await screen.findByRole("dialog", { name: "El comprobante cambió" });
			expect(uploadReceipt).toHaveBeenCalledExactlyOnceWith(
				expense.id,
				file,
				original,
				expect.any(Function),
			);
			// The last action is at the same spot in both bottom sheets.
			fireEvent.click(within(dialog).getByRole("button", { name: "Reemplazar comprobante" }), {
				detail: 1,
			});
			expect(uploadReceipt).toHaveBeenCalledOnce();
			await user.click(within(dialog).getByRole("button", { name: "Conservar el actual" }));
			expect(screen.getByRole("alert")).toHaveTextContent(
				"El gasto se guardó. Conserva el comprobante «de-camila.pdf» y no subimos «boleta.pdf».",
			);
			expect(screen.getByRole("link", { name: "Ir al gasto" })).toBeInTheDocument();
		});
	});

	it("keeps recorded shares when every product still names the same people", () => {
		const itemization = structuredClone(expense.itemization!);
		itemization.items[0].participantIds = [...itemization.defaultParticipantIds!];
		renderForm({ ...expense, itemization });
		fireEvent.click(screen.getByLabelText("Camila"));
		fireEvent.click(screen.getByLabelText("Trinidad"));
		expect(screen.getByLabelText("Lo que le toca a cada persona")).toHaveTextContent(
			"Alvaro$500Camila$501",
		);
		expect(save().changes.division).toMatchObject({
			participantIds: ["participant_alvaro", "participant_trinidad"],
			itemization: { items: [{ participantIds: ["participant_alvaro", CAMILA] }] },
		});
	});

	it("keeps recorded shares exact until a line changes, and then sends the lines", () => {
		renderForm(expense);
		const people = screen.getByLabelText("Lo que le toca a cada persona");
		expect(people).toHaveTextContent("Alvaro$500Camila$501");
		// The name of a product decides nothing, so it does not look like a new division either.
		fireEvent.change(screen.getByLabelText("Nombre del producto 1"), { target: { value: "Té" } });
		expect(people).toHaveTextContent("Alvaro$500Camila$501");
		fireEvent.change(screen.getByLabelText("Precio del producto 1"), { target: { value: "2000" } });
		expect(people).toHaveTextContent("Alvaro$1.000antes $500Camila$1.000antes $501");
		cleanup();

		renderForm(expense);
		fireEvent.change(screen.getByLabelText("Descuento del producto 1"), { target: { value: "1" } });
		expect(save()).toBeUndefined();
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Las líneas deben sumar el total de la boleta.",
		);
		fireEvent.click(screen.getByRole("button", { name: "Usar $1.000 como total" }));
		expect(save().changes.division).toMatchObject({
			amountMinor: 1_000,
			itemization: {
				items: [
					{ id: "pan", lineDiscountMinor: 1, netAmountMinor: 1_000, originalAmountMinor: 1_001 },
				],
			},
		});
	});
});
