import { Err, Ok, type Result } from "ts-results";
import { householdRequestHeaders } from "@/lib/api/household-header";
import type { ApiError } from "@/lib/types/api";

export type ApiResult<T> = Result<T, ApiError>;

export function isApiError(value: unknown): value is ApiError {
	return (
		typeof value === "object" &&
		value !== null &&
		"message" in value &&
		typeof value.message === "string"
	);
}

export async function apiRequest<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
	try {
		const response = await fetch(path, {
			...init,
			credentials: "same-origin",
			headers: {
				...householdRequestHeaders(),
				...(init?.body && !(init.body instanceof FormData)
					? { "content-type": "application/json" }
					: {}),
				...init?.headers,
			},
		});
		const payload: unknown = response.headers.get("content-type")?.includes("application/json")
			? await response.json()
			: null;
		if (!response.ok) {
			const error = isApiError(payload)
				? payload
				: { message: "No pudimos completar la solicitud. Inténtalo nuevamente." };
			return Err({ ...error, httpStatus: response.status });
		}
		return Ok(payload as T);
	} catch {
		return Err({
			code: "NETWORK_ERROR",
			message: "No pudimos conectarnos. Revisa tu conexión e inténtalo nuevamente.",
		});
	}
}
