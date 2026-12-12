import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import { createOAuthCredential, sha256Base64Url } from "@/lib/oauth/crypto";
import { createId } from "@/lib/util/ids";

const USAGE = `Enlaces para que alguien sin cuenta cree su propia casa.

Uso:
  pnpm household:invitations create (--local | --remote) [--url <origen>] [--days <1-30>]
  pnpm household:invitations list   (--local | --remote)
  pnpm household:invitations revoke <id> (--local | --remote)

Opciones:
  --local              Usa la base local de Wrangler.
  --remote             Usa la base publicada en Cloudflare.
  --url <origen>       URL pública de la instalación. Obligatoria con --remote.
                       Con --local, por defecto http://localhost:3000.
  --days <1-30>        Días de vigencia del enlace. Por defecto, 7.
  --persist-to <dir>   Directorio de la base local, como en Wrangler. Solo con --local.`;

const DAY_MS = 24 * 60 * 60_000;

class UsageError extends Error {}

interface Database {
	flags: string[];
	remote: boolean;
}

/**
 * Runs one statement through Wrangler, which takes no bound parameters. Callers may only
 * interpolate values generated or validated in this file.
 */
function execute<Row>(database: Database, sql: string): Row[] {
	const packagePath = createRequire(import.meta.url).resolve("wrangler/package.json");
	try {
		const output = execFileSync(
			process.execPath,
			[
				path.join(path.dirname(packagePath), "bin/wrangler.js"),
				...["d1", "execute", "DB", ...database.flags, "--json", "--command", sql],
			],
			{ encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] },
		);
		const [result] = JSON.parse(output) as [{ results: Row[]; success: boolean }];
		if (result.success) return result.results;
	} catch (cause) {
		// With --json, Wrangler reports its own errors on standard output.
		if (cause instanceof Error && "stdout" in cause) console.error(String(cause.stdout).trim());
	}
	throw new Error(
		`Wrangler no confirmó la operación en la base ${database.remote ? "remota" : "local"}. Revisa tu acceso y que las migraciones estén aplicadas.`,
	);
}

function parseDatabase(values: {
	local?: boolean;
	"persist-to"?: string;
	remote?: boolean;
}): Database {
	if (Boolean(values.local) === Boolean(values.remote)) {
		throw new UsageError("Indica la base con --local o --remote, solo una de las dos.");
	}
	const persistTo = values["persist-to"];
	if (persistTo && values.remote) throw new UsageError("--persist-to solo sirve con --local.");
	return {
		flags: values.remote
			? ["--remote"]
			: ["--local", ...(persistTo ? ["--persist-to", persistTo] : [])],
		remote: Boolean(values.remote),
	};
}

function parseOrigin(value: string | undefined, remote: boolean): string {
	if (!value && remote) {
		throw new UsageError("Con --remote, indica la URL pública con --url https://…");
	}
	const url = URL.parse(value ?? "http://localhost:3000");
	const allowed = remote ? ["https:"] : ["http:", "https:"];
	if (!url || !allowed.includes(url.protocol) || url.href !== `${url.origin}/`) {
		throw new UsageError(
			remote
				? "--url debe ser solo el origen HTTPS, por ejemplo https://gastos.example.com."
				: "--url debe ser solo el origen, por ejemplo http://localhost:3000.",
		);
	}
	return url.origin;
}

function parseDays(value: string | undefined): number {
	const days = Number(value ?? "7");
	if (!Number.isInteger(days) || days < 1 || days > 30) {
		throw new UsageError("--days debe ser un número entero entre 1 y 30.");
	}
	return days;
}

async function create(database: Database, origin: string, days: number) {
	const id = createId();
	const token = createOAuthCredential();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + days * DAY_MS).toISOString();
	try {
		execute(
			database,
			`INSERT INTO household_creation_invitations (id, token_hash, created_at, expires_at)
			 VALUES ('${id}', '${await sha256Base64Url(token)}', '${now.toISOString()}', '${expiresAt}')`,
		);
	} catch (cause) {
		throw new Error(
			`${cause instanceof Error ? `${cause.message}\n` : ""}Si la invitación ${id} aparece en "list", anúlala con "revoke" y crea otra.`,
			{ cause },
		);
	}
	console.log(`Invitación creada en la base ${database.remote ? "remota" : "local"}.

  ID:     ${id}
  Vence:  ${expiresAt}
  Enlace: ${origin}/register/${token}

El enlace no se puede volver a mostrar. Sirve una sola vez: envíalo solo a esa persona.
Funciona si la instalación usa REGISTRATION_MODE "invite_only" o "public".`);
}

interface InvitationRow {
	created_at: string;
	expires_at: string;
	id: string;
	revoked_at: string | null;
	used_at: string | null;
}

function describeStatus(row: InvitationRow): string {
	if (row.used_at) return "usada";
	if (row.revoked_at) return "anulada";
	return row.expires_at > new Date().toISOString() ? "pendiente" : "vencida";
}

function list(database: Database) {
	const rows = execute<InvitationRow>(
		database,
		`SELECT id, created_at, expires_at, used_at, revoked_at FROM household_creation_invitations
		 ORDER BY created_at DESC`,
	);
	if (!rows.length) {
		console.log("No hay invitaciones para crear casas.");
		return;
	}
	for (const row of rows) {
		console.log(
			`${row.id}  ${describeStatus(row).padEnd(9)}  creada ${row.created_at}  vence ${row.expires_at}`,
		);
	}
}

function revoke(database: Database, id: string) {
	const [revoked] = execute<{ id: string }>(
		database,
		`UPDATE household_creation_invitations SET revoked_at = '${new Date().toISOString()}'
		 WHERE id = '${id}' AND used_at IS NULL AND revoked_at IS NULL RETURNING id`,
	);
	if (revoked) {
		console.log(`Invitación ${id} anulada. El enlace ya no funciona.`);
		return;
	}
	const [row] = execute<InvitationRow>(
		database,
		`SELECT id, created_at, expires_at, used_at, revoked_at FROM household_creation_invitations
		 WHERE id = '${id}'`,
	);
	throw new Error(
		row
			? `La invitación ${id} ya estaba ${describeStatus(row)}. No se cambió nada.`
			: `No existe la invitación ${id} en la base ${database.remote ? "remota" : "local"}.`,
	);
}

async function main() {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			days: { type: "string" },
			help: { short: "h", type: "boolean" },
			local: { type: "boolean" },
			"persist-to": { type: "string" },
			remote: { type: "boolean" },
			url: { type: "string" },
		},
	});
	const [command, id, ...extra] = positionals;
	if (values.help) {
		console.log(USAGE);
		return;
	}
	if (command !== "create" && (values.url !== undefined || values.days !== undefined)) {
		throw new UsageError("--url y --days solo sirven con create.");
	}
	if (extra.length || (id !== undefined && command !== "revoke")) {
		throw new UsageError("Sobran argumentos.");
	}
	switch (command) {
		case "create": {
			const database = parseDatabase(values);
			await create(database, parseOrigin(values.url, database.remote), parseDays(values.days));
			return;
		}
		case "list":
			list(parseDatabase(values));
			return;
		case "revoke":
			if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id ?? "")) {
				throw new UsageError('Indica el ID completo que muestra "list".');
			}
			revoke(parseDatabase(values), id);
			return;
		default:
			throw new UsageError("Indica qué hacer: create, list o revoke.");
	}
}

main().catch((error: unknown) => {
	const misuse =
		error instanceof UsageError ||
		(error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE"));
	console.error(error instanceof Error ? error.message : String(error));
	if (misuse) console.error(`\n${USAGE}`);
	process.exitCode = misuse ? 2 : 1;
});
