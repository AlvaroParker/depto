import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { findUsableCreationInvitation } from "@/lib/db/household-registration";

const bin = (name: string) => path.join(process.cwd(), "node_modules/.bin", name);

/**
 * Runs the real command against its own temporary local database. Cloudflare credentials are
 * blanked, so a mistake here could not reach a deployed one.
 */
describe("operator command for household creation links", () => {
	let directory: string;

	function run(command: string, args: string[]) {
		return spawnSync(bin(command), args, {
			encoding: "utf8",
			env: {
				...process.env,
				CLOUDFLARE_API_TOKEN: "",
				WRANGLER_LOG_PATH: directory,
				WRANGLER_SEND_METRICS: "false",
				XDG_CONFIG_HOME: directory,
			},
		});
	}
	const invitations = (...args: string[]) =>
		run("tsx", ["scripts/household-creation-invitations.ts", ...args]);
	const local = (...args: string[]) => invitations(...args, "--local", "--persist-to", directory);

	beforeAll(async () => {
		directory = await mkdtemp(path.join(tmpdir(), "depto-invitations-"));
		const migrated = run("wrangler", [
			...["d1", "migrations", "apply", "DB", "--local", "--persist-to", directory],
		]);
		if (migrated.status !== 0) throw new Error(migrated.stderr);
	}, 60_000);

	afterAll(() => rm(directory, { force: true, recursive: true }));

	it("issues a link the application accepts, stores only its hash, and revokes it", async () => {
		const created = local("create", "--days", "2", "--url", "https://gastos.example.com");
		expect(created.status, created.stderr).toBe(0);
		const id = /ID: +(\S+)/.exec(created.stdout)![1];
		const token = /https:\/\/gastos\.example\.com\/register\/([\w-]{43})/.exec(created.stdout)![1];

		const open = () =>
			getPlatformProxy<{ DB: D1Database }>({ persist: { path: path.join(directory, "v3") } });
		let proxy = await open();
		try {
			const usable = (await findUsableCreationInvitation(token, proxy.env.DB)).unwrap();
			const days = (Date.parse(usable!.expiresAt) - Date.now()) / 86_400_000;
			expect(days).toBeGreaterThan(1.9);
			expect(days).toBeLessThanOrEqual(2);
			const stored = await proxy.env.DB.prepare(
				"SELECT * FROM household_creation_invitations",
			).all();
			expect(stored.results).toHaveLength(1);
			expect(JSON.stringify(stored.results)).not.toContain(token);
		} finally {
			await proxy.dispose();
		}

		expect(local("list").stdout).toMatch(new RegExp(`${id} +pendiente`));
		expect(local("revoke", id).status).toBe(0);
		expect(local("list").stdout).toMatch(new RegExp(`${id} +anulada`));
		expect(local("revoke", id).status).toBe(1);
		proxy = await open();
		try {
			expect((await findUsableCreationInvitation(token, proxy.env.DB)).unwrap()).toBeNull();
		} finally {
			await proxy.dispose();
		}
	}, 60_000);

	it("requires naming exactly one database before running anything", () => {
		for (const args of [["create"], ["list"], ["list", "--local", "--remote"]]) {
			const refused = invitations(...args);
			expect(refused.status).toBe(2);
			expect(refused.stderr).toContain("Indica la base con --local o --remote");
		}
	}, 30_000);
});
