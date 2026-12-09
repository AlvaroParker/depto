import { apiRequest, type ApiResult } from "@/lib/api/client";
import type { HouseholdRole } from "@/lib/const/roles";
import type { BootstrapInput, ProfileInput, UserListResponse } from "@/lib/types/user";

export function bootstrapInstallation(
	input: BootstrapInput,
): Promise<ApiResult<{ householdId: string }>> {
	return apiRequest("/api/bootstrap", { body: JSON.stringify(input), method: "POST" });
}

export function deleteUser(id: string): Promise<ApiResult<null>> {
	return apiRequest<null>(`/api/admin/users/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function getUsers(): Promise<ApiResult<UserListResponse>> {
	return apiRequest<UserListResponse>("/api/admin/users");
}

export function updateProfile(input: ProfileInput): Promise<ApiResult<null>> {
	return apiRequest<null>("/api/profile", { body: JSON.stringify(input), method: "PATCH" });
}

export function updateUserRole(
	id: string,
	role: HouseholdRole,
): Promise<ApiResult<{ role: HouseholdRole; userId: string }>> {
	return apiRequest(`/api/admin/users/${encodeURIComponent(id)}/role`, {
		body: JSON.stringify({ role }),
		method: "PUT",
	});
}
