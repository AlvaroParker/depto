// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectedApplications } from "@/components/settings/connected-applications";
import type { OAuthGrantSummary } from "@/lib/types/oauth";

const grant = (id: string, scopes: OAuthGrantSummary["scopes"]): OAuthGrantSummary => ({
	accessExpiresAt: null,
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
function serve(...answers: (Response | null)[]): string[] {
	const requests: string[] = [];
	vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
		requests.push(`${init?.method ?? "GET"} ${path}`);
		const answer = answers.shift();
		if (!answer) throw new TypeError("offline");
		return answer;
	});
	return requests;
}
const inactive = () =>
	Response.json(
		{ code: "GRANT_NOT_FOUND", message: "No encontramos esa conexión." },
		{ status: 404 },
	);

async function disconnect() {
	const user = userEvent.setup();
	render(<ConnectedApplications initialGrants={[earlier]} />);
	await user.click(screen.getByRole("button", { name: /Desconectar aplicación Asistente/ }));
	const dialog = screen.getByRole("dialog");
	const confirm = within(dialog).getByRole("button", { name: "Desconectar aplicación" });
	await user.click(confirm);
	return { confirm, dialog, user };
}

async function expectNeutralNotice() {
	const notice = await screen.findByText(/ya no estaba activa\. Revisa la lista/);
	await waitFor(() => expect(notice).toHaveFocus());
	expect(screen.queryByText(/ya no tiene acceso/)).not.toBeInTheDocument();
}

describe("disconnecting an application grant", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("confirms only the selected connection even when two registrations have the same name", async () => {
		const requests = serve(new Response(null, { status: 204 }));
		const user = userEvent.setup();
		render(<ConnectedApplications initialGrants={[earlier, replacement]} />);
		const [grant, other] = screen.getAllByRole("button", {
			name: /Desconectar aplicación Asistente/,
		});
		expect(grant).toHaveAccessibleDescription(/Lectura de gastos/);
		expect(grant).not.toHaveAccessibleDescription(/Lectura de borradores/);
		expect(other).toHaveAccessibleDescription(/Lectura de borradores/);
		await user.click(grant);
		const dialog = within(screen.getByRole("dialog"));
		expect(dialog.getByText(/otras conexiones/i)).toBeVisible();
		expect(dialog.getByText(/Lectura de gastos/)).toBeVisible();
		expect(dialog.queryByText(/Lectura de borradores/)).toBeNull();
		await user.click(dialog.getByRole("button", { name: "Desconectar aplicación" }));
		const notice = await screen.findByText("Se cerró esta conexión de Asistente con Casa Ñuñoa.");
		await waitFor(() => expect(notice).toHaveFocus());
		expect(requests).toEqual(["DELETE /api/oauth/grants/earlier"]);
		expect(screen.getByText("Lectura de borradores")).toBeVisible();
		expect(
			screen.getAllByRole("button", { name: /Desconectar aplicación Asistente/ }),
		).toHaveLength(1);
	});

	it("shows the connection that replaced it after a lost answer, and leaves it alone", async () => {
		const requests = serve(null, inactive(), Response.json({ grants: [replacement] }));
		const { confirm, dialog, user } = await disconnect();
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Revisa tu conexión");
		await user.click(confirm);

		await expectNeutralNotice();
		const [current, ...others] = screen.getAllByRole("button", { name: /Desconectar aplicación/ });
		expect(others).toEqual([]);
		expect(current).toBeEnabled();
		expect(screen.getByText("Lectura de borradores")).toBeVisible();
		expect(requests).toEqual([
			"DELETE /api/oauth/grants/earlier",
			"DELETE /api/oauth/grants/earlier",
			"GET /api/oauth/grants",
		]);
	});

	it("does not present an empty list as current when it could not be loaded", async () => {
		serve(inactive(), null);
		await disconnect();
		await expectNeutralNotice();
		expect(screen.getByRole("alert")).toHaveTextContent("No pudimos cargar tus aplicaciones");
		expect(screen.queryByText(/No hay aplicaciones conectadas/)).not.toBeInTheDocument();
	});
});
