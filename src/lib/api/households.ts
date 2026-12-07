import { apiRequest, type ApiResult } from "@/lib/api/client";
import type { HouseholdRole } from "@/lib/const/roles";
import type {
	CreatedHouseholdInvitation,
	HouseholdInvitationSummary,
	HouseholdMembership,
	HouseholdSummary,
} from "@/lib/types/household";

export function createHousehold(
	name: string,
): Promise<ApiResult<{ household: HouseholdMembership }>> {
	return apiRequest("/api/households", { body: JSON.stringify({ name }), method: "POST" });
}

export function selectHousehold(
	householdId: string,
): Promise<ApiResult<{ household: HouseholdMembership }>> {
	return apiRequest("/api/households/current", {
		body: JSON.stringify({ householdId }),
		method: "PUT",
	});
}

export function leaveHousehold(
	householdId: string,
): Promise<ApiResult<{ householdClosed: boolean }>> {
	return apiRequest("/api/households/leave", {
		body: JSON.stringify({ householdId }),
		method: "POST",
	});
}

export function renameHousehold(name: string): Promise<ApiResult<{ household: HouseholdSummary }>> {
	return apiRequest("/api/admin/household", { body: JSON.stringify({ name }), method: "PATCH" });
}

export function acceptInvitation(
	token: string,
): Promise<ApiResult<{ household: HouseholdMembership }>> {
	return apiRequest("/api/invitations/accept", { body: JSON.stringify({ token }), method: "POST" });
}

export function registerWithInvitation(input: {
	displayName: string;
	email: string;
	password: string;
	passwordConfirmation: string;
	token: string;
	username: string;
}): Promise<ApiResult<{ household: HouseholdMembership }>> {
	return apiRequest("/api/invitations/register", { body: JSON.stringify(input), method: "POST" });
}

export function listInvitations(): Promise<
	ApiResult<{ invitations: HouseholdInvitationSummary[] }>
> {
	return apiRequest("/api/admin/invitations");
}

export function createInvitation(
	role: HouseholdRole,
): Promise<ApiResult<{ invitation: CreatedHouseholdInvitation }>> {
	return apiRequest("/api/admin/invitations", { body: JSON.stringify({ role }), method: "POST" });
}

export function revokeInvitation(id: string): Promise<ApiResult<null>> {
	return apiRequest(`/api/admin/invitations/${encodeURIComponent(id)}`, { method: "DELETE" });
}
