import "server-only";

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { parseRegistrationMode, type RegistrationMode } from "@/lib/const/registration";

export interface AppBindings {
	APP_BASE_URL: string;
	DB: D1Database;
	/** Request-local delivery of authorized archives in the compiled Worker. */
	deliverExport?: (response: Response) => void;
	MCP_FILE_ALLOWED_HOSTS?: string;
	RECEIPTS: R2Bucket;
	REGISTRATION_MODE?: string;
	RESEND_API_KEY: string;
	RESEND_FROM_EMAIL: string;
}

export function getBindings(): AppBindings {
	const { env } = getCloudflareContext();
	return {
		APP_BASE_URL: env.APP_BASE_URL,
		DB: env.DB,
		deliverExport: (env as AppBindings).deliverExport,
		MCP_FILE_ALLOWED_HOSTS:
			"MCP_FILE_ALLOWED_HOSTS" in env ? String(env.MCP_FILE_ALLOWED_HOSTS) : undefined,
		RECEIPTS: env.RECEIPTS,
		REGISTRATION_MODE: env.REGISTRATION_MODE,
		RESEND_API_KEY: env.RESEND_API_KEY,
		RESEND_FROM_EMAIL: env.RESEND_FROM_EMAIL,
	};
}

export function getDatabase(): D1Database {
	return getBindings().DB;
}

export function getRegistrationMode(): RegistrationMode {
	return parseRegistrationMode(getBindings().REGISTRATION_MODE);
}
