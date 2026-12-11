import { request } from "@playwright/test";

const BANK_ACCOUNTS = {
	alvaro: {
		accountNumber: "001234567",
		accountType: "Cuenta Corriente",
		bankName: "Banco de Chile",
		rut: "18.972.631-7",
	},
	camila: {
		accountNumber: "009068826",
		accountType: "Cuenta Vista",
		bankName: "Banco Estado",
		rut: "9.068.826-K",
	},
	trinidad: {
		accountNumber: "778899",
		accountType: "Cuenta de Ahorro",
		bankName: "Banco del Hogar",
		rut: "18.972.631-7",
	},
} as const;

function baseUrl(): string {
	return process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";
}

/**
 * The first login creates the household and becomes its participating admin. Alvaro plays that
 * role; Camila and Trinidad join as members, so every split still involves the same three people.
 */
export default async function globalSetup(): Promise<void> {
	if (process.env.E2E_BOOTSTRAP) return;
	const password = process.env.E2E_PASSWORD;
	if (!password) throw new Error("E2E_PASSWORD was not configured.");
	const context = await request.newContext({ baseURL: baseUrl() });
	try {
		const bootstrap = await context.post("/api/bootstrap", {
			data: {
				displayName: "Alvaro",
				email: "alvaro@example.com",
				householdName: "Casa E2E",
				password,
				passwordConfirmation: password,
				username: "alvaro",
			},
		});
		if (!bootstrap.ok()) throw new Error("Could not bootstrap the E2E household.");
		const csrfResponse = await context.get("/api/auth/csrf");
		const { csrfToken } = (await csrfResponse.json()) as { csrfToken: string };
		const signIn = await context.post("/api/auth/callback/credentials", {
			form: { callbackUrl: "/", csrfToken, password, username: "alvaro" },
		});
		if (!signIn.ok()) throw new Error("Could not authenticate the E2E household admin.");
		for (const [username, displayName, email] of [
			["camila", "Camila", "camila@example.com"],
			["trinidad", "Trinidad", "trinidad@example.com"],
		] as const) {
			// Each person joins through an invitation and chooses their own password.
			const invited = await context.post("/api/admin/invitations", { data: { role: "member" } });
			if (!invited.ok()) throw new Error(`Could not invite E2E user ${username}.`);
			const { invitation } = (await invited.json()) as { invitation: { token: string } };
			const guest = await request.newContext({ baseURL: baseUrl() });
			const registered = await guest.post("/api/invitations/register", {
				data: {
					displayName,
					email,
					password,
					passwordConfirmation: password,
					token: invitation.token,
					username,
				},
			});
			await guest.dispose();
			if (!registered.ok()) throw new Error(`Could not register E2E user ${username}.`);
		}
		const roster = await context.get("/api/admin/users");
		if (!roster.ok()) throw new Error("Could not list the E2E household.");
		const { users } = (await roster.json()) as {
			users: Array<{ participantId: string; username: keyof typeof BANK_ACCOUNTS }>;
		};
		for (const user of users) {
			const accountResponse = await context.put(
				`/api/admin/participants/${user.participantId}/bank-account`,
				{ data: BANK_ACCOUNTS[user.username] },
			);
			if (!accountResponse.ok()) {
				throw new Error(`Could not create bank account for ${user.username}.`);
			}
		}
	} finally {
		await context.dispose();
	}
}
