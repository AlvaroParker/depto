import { apiRequest, type ApiResult } from "@/lib/api/client";
import type { EmailChangeResponse } from "@/lib/types/account-email";

const post = <T>(path: string, body?: unknown): Promise<ApiResult<T>> =>
	apiRequest<T>(path, {
		body: body === undefined ? undefined : JSON.stringify(body),
		method: "POST",
	});

export const requestPasswordRecovery = (identifier: string) =>
	post<null>("/api/account/recovery", { identifier });

export const checkPasswordReset = (token: string) =>
	post<{ username: string }>("/api/account/reset-password/check", { token });

export const resetPassword = (input: {
	newPassword: string;
	newPasswordConfirmation: string;
	token: string;
}) => post<null>("/api/account/reset-password", input);

export const verifyEmail = (token: string) =>
	post<{ email: string; username: string }>("/api/account/verify-email", { token });

export const sendEmailVerification = (email: string) =>
	post<null>("/api/profile/email/verification", { email });

export const changeEmail = (input: {
	currentPassword: string;
	email: string;
	previousEmail: string | null;
}) =>
	apiRequest<EmailChangeResponse>("/api/profile/email", {
		body: JSON.stringify(input),
		method: "PUT",
	});

export const endSession = (id: string) =>
	apiRequest<null>(`/api/profile/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });

export const endOtherSessions = () =>
	apiRequest<null>("/api/profile/sessions", { method: "DELETE" });
