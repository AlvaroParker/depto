// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsentForm } from "@/components/oauth/consent-form";
import { ConnectedApplications } from "@/components/settings/connected-applications";
import type { OAuthGrantSummary } from "@/lib/types/oauth";

const registration = "5b0c7c1e-6d0f-4b61-9a53-0f0c3f1f7a10";
const namesake = "c2a9e0d4-1b7e-4f0e-8d1c-7e5a4b3c2d1f";
const grant = (
	id: string,
	scopes: OAuthGrantSummary["scopes"],
	clientId = registration,
): OAuthGrantSummary => ({
	accessExpiresAt: null,
	clientId,
	clientName: "Asistente",
	createdAt: "2026-12-01T12:00:00.000Z",
	householdName: "Casa Ñuñoa",
	id,
	lastUsedAt: null,
	refreshExpiresAt: null,
	refreshReuseDetected: false,
	scopes,
	status: "active",
});
const earlier = grant("earlier", ["expenses:read"]);
const replacement = grant("replacement", ["drafts:read", "expenses:read"]);

/** Answers each request in turn. `null` drops the connection. */
function serve(...answers: (Response | Promise<Response> | null)[]): string[] {
	const requests: string[] = [];
	vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
		requests.push(`${init?.method ?? "GET"} ${path}`);
		const answer = await answers.shift();
		if (!answer) throw new TypeError("offline");
		return answer;
	});
	return requests;
}
const closed = () => new Response(null, { status: 204 });
const inactive = () =>
	Response.json(
		{ code: "GRANT_NOT_FOUND", message: "No encontramos esa conexión." },
		{ status: 404 },
	);
const unavailable = () =>
	Response.json({ message: "No pudimos acceder a los datos." }, { status: 503 });
const list = (...grants: OAuthGrantSummary[]) => Response.json({ grants });

const DELETE = "DELETE /api/oauth/grants/earlier";
const LIST = "GET /api/oauth/grants";

const openers = () => screen.queryAllByRole("button", { name: /Desconectar aplicación Asistente/ });
const tap = (user: UserEvent, target: Element, clientY: number) =>
	user.pointer({ coords: { clientX: 100, clientY }, keys: "[MouseLeft]", target });

async function openConfirmation(...grants: OAuthGrantSummary[]) {
	const user = userEvent.setup();
	const view = render(<ConnectedApplications initialGrants={grants} />);
	await tap(user, openers()[0], 100);
	const dialog = screen.getByRole("dialog");
	const confirm = within(dialog).getByRole("button", { name: "Desconectar aplicación" });
	return { confirm, dialog, user, view };
}

async function disconnect() {
	const opened = await openConfirmation(earlier);
	await tap(opened.user, opened.confirm, 300);
	return opened;
}

async function expectNotice(text: string) {
	const notice = await screen.findByText(text);
	await waitFor(() => expect(notice).toHaveFocus());
	expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
}

function expectOnlyReplacement() {
	expect(openers()).toHaveLength(1);
	expect(openers()[0]).toBeEnabled();
	expect(screen.getByText("Lectura de borradores")).toBeVisible();
}

function expectUnavailableList() {
	expect(screen.getByText(/No pudimos cargar tus aplicaciones/)).toBeInTheDocument();
	expect(screen.queryByText(/No hay aplicaciones conectadas/)).not.toBeInTheDocument();
	expect(openers()).toEqual([]);
}

describe("disconnecting an application grant", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("tells apart identical connections by the public registration shown at consent", async () => {
		const other = grant("other", earlier.scopes, namesake);
		const consent = render(
			<ConsentForm
				clientName="Asistente"
				fields={{ client_id: registration }}
				households={[{ id: "home", name: "Casa Ñuñoa" }]}
				scopes={["expenses:read"]}
				selectedHouseholdId="home"
			/>,
		);
		expect(screen.getByText(registration)).toBeVisible();
		consent.unmount();

		const requests = serve(closed(), list(other));
		const { confirm, dialog, user } = await openConfirmation(earlier, other);
		expect(openers()[0]).toHaveAccessibleDescription(new RegExp(registration));
		expect(openers()[1]).toHaveAccessibleDescription(new RegExp(namesake));
		expect(within(dialog).getByText(registration)).toBeVisible();
		expect(within(dialog).queryByText(namesake)).toBeNull();
		expect(confirm).toHaveAccessibleDescription(new RegExp(`Lectura de gastos.*${registration}`));

		await tap(user, confirm, 300);
		await expectNotice("Se cerró esta conexión de Asistente con Casa Ñuñoa.");
		expect(requests).toEqual([DELETE, LIST]);
		expect(screen.queryByText(registration)).toBeNull();
		expect(screen.getByText(namesake)).toBeVisible();
	});

	it("shows a connection made before a successful answer arrived, and leaves it alone", async () => {
		const requests = serve(closed(), list(replacement));
		await disconnect();
		await expectNotice(
			"Se cerró esta conexión de Asistente con Casa Ñuñoa. La aplicación tiene otra conexión, que sigue en la lista.",
		);
		expectOnlyReplacement();
		expect(requests).toEqual([DELETE, LIST]);
	});

	it.each([
		["had already ended", inactive],
		["was lost", () => null],
		["was a server failure", unavailable],
	])("shows what is connected now when the answer %s", async (_, answer) => {
		const requests = serve(answer(), list(replacement));
		await disconnect();
		await expectNotice(
			"La conexión anterior de Asistente con Casa Ñuñoa ya no está activa. Revisa la lista de conexiones actuales.",
		);
		expectOnlyReplacement();
		expect(requests).toEqual([DELETE, LIST]);
	});

	it("keeps the confirmation open while the connection is still listed", async () => {
		const requests = serve(null, list(earlier), closed(), list());
		const { confirm, dialog, user } = await disconnect();
		expect(await within(dialog).findByRole("alert")).toHaveTextContent(
			"Esta conexión sigue en tu lista",
		);
		expect(openers()).toHaveLength(1);

		await tap(user, confirm, 340);
		await expectNotice("Se cerró esta conexión de Asistente con Casa Ñuñoa.");
		expect(screen.getByText(/No hay aplicaciones conectadas/)).toBeVisible();
		expect(requests).toEqual([DELETE, LIST, DELETE, LIST]);
	});

	it("says the list is unavailable when neither the result nor the list could be read", async () => {
		serve(null, null);
		const { dialog, user } = await disconnect();
		expect(await within(dialog).findByRole("alert")).toHaveTextContent(
			/No pudimos confirmar si se cerró.*Revisa tu conexión a internet/,
		);
		expectUnavailableList();
		await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
		await expectNotice(
			"No pudimos confirmar si se cerró esta conexión de Asistente con Casa Ñuñoa.",
		);
	});

	it("does not present an empty list as current when it could not be loaded", async () => {
		serve(closed(), unavailable());
		await disconnect();
		await expectNotice("Se cerró esta conexión de Asistente con Casa Ñuñoa.");
		expectUnavailableList();
	});

	it("keeps the list and explains a refused attempt", async () => {
		const requests = serve(Response.json({ message: "Debes iniciar sesión." }, { status: 401 }));
		const { dialog } = await disconnect();
		expect(await within(dialog).findByRole("alert")).toHaveTextContent(
			/Este intento no desconectó Asistente\. Tu sesión terminó o cambió de cuenta/,
		);
		expect(openers()).toHaveLength(1);
		expect(requests).toEqual([DELETE]);
	});

	it("never replaces a newer page list with an older answer", async () => {
		let answerOldList!: (answer: Response) => void;
		const oldList = new Promise<Response>((resolve) => (answerOldList = resolve));
		const requests = serve(closed(), oldList, list(replacement));
		const { view } = await disconnect();
		await waitFor(() => expect(requests).toEqual([DELETE, LIST]));
		view.rerender(<ConnectedApplications initialGrants={[replacement]} />);
		answerOldList(list());

		await screen.findByText(/La aplicación tiene otra conexión/);
		expectOnlyReplacement();
		expect(requests).toEqual([DELETE, LIST, LIST]);

		// A page rendered before the disconnect knows nothing about the replacement.
		view.rerender(<ConnectedApplications initialGrants={[earlier]} />);
		expectOnlyReplacement();

		// A fresh page can report that the replacement, too, was disconnected elsewhere.
		view.rerender(<ConnectedApplications initialGrants={[]} />);
		expect(screen.getByText(/No hay aplicaciones conectadas/)).toBeVisible();
		expect(screen.queryByText(/La aplicación tiene otra conexión/)).not.toBeInTheDocument();
	});

	it("needs a separate confirmation after a repeated tap, and accepts the keyboard", async () => {
		const requests = serve(closed(), list());
		const { confirm, user } = await openConfirmation(earlier);
		await tap(user, confirm, 100);
		expect(requests).toEqual([]);
		expect(screen.getByRole("dialog")).toBeVisible();

		confirm.focus();
		await user.keyboard("{Enter}");
		await expectNotice("Se cerró esta conexión de Asistente con Casa Ñuñoa.");
		expect(requests).toEqual([DELETE, LIST]);
	});
});
