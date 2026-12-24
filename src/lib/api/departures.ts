import { type ApiResult, apiRequest } from "@/lib/api/client";
import type {
	ChargeAnswer,
	ChargeInput,
	Departure,
	DepartureDateInput,
	FormerTransferReview,
} from "@/lib/types/departure";
import type { BillChargeRequest } from "@/lib/types/household-bills";
import type { TransferApplicationPreview, VoidTransferReview } from "@/lib/types/transfer";

/**
 * Who is acting. Current members use the household they have open; someone who left uses a path
 * that only reaches their own remaining accounts.
 */
export type DepartureScope =
	{ departureId: string; kind: "member" } | { kind: "former"; participantId: string };

const formerPath = (participantId: string) => `/api/former/${encodeURIComponent(participantId)}`;

const scopePath = (scope: DepartureScope) =>
	scope.kind === "former"
		? formerPath(scope.participantId)
		: `/api/departures/${encodeURIComponent(scope.departureId)}`;

const send = <T>(path: string, body: unknown, method = "POST"): Promise<ApiResult<T>> =>
	apiRequest(path, { body: JSON.stringify(body), method });

export function setDeparture(
	person: { former: boolean; participantId: string },
	input: DepartureDateInput,
) {
	return person.former
		? send<{ departure: Departure }>(`${formerPath(person.participantId)}/departure`, input, "PUT")
		: send<{ departure: Departure }>(
				"/api/departures",
				{ ...input, participantId: person.participantId },
				"PUT",
			);
}

export const cancelDeparture = (departureId: string, version: number) =>
	send(`/api/departures/${encodeURIComponent(departureId)}/cancel`, { version });

export const issueStatement = (scope: DepartureScope, reviewToken: string) =>
	send<{ id: string; number: number }>(`${scopePath(scope)}/statements`, { reviewToken });

export const proposeCharge = (scope: DepartureScope, input: ChargeInput) =>
	send<{ chargeId: string }>(`${scopePath(scope)}/charges`, input);

/** Proposes a monthly bill, which waits for the agreement and keeps its expense. */
export const proposeBillCharge = (input: BillChargeRequest) =>
	send<{ chargeId: string }>("/api/household-bills/departure", input);

export function answerCharge(scope: DepartureScope, chargeId: string, answer: ChargeAnswer) {
	const id = encodeURIComponent(chargeId);
	return send(
		scope.kind === "former"
			? `${formerPath(scope.participantId)}/charges/${id}/answer`
			: `/api/departure-charges/${id}/answer`,
		{ answer },
	);
}

const agreementPath = (participantId: string, agreementId: string) =>
	`${formerPath(participantId)}/agreements/${encodeURIComponent(agreementId)}`;

/** Asks everyone in an applied agreement to undo it. */
export const requestUndo = (participantId: string, agreementId: string, idempotencyKey: string) =>
	send(`${agreementPath(participantId, agreementId)}/reversal`, { idempotencyKey });

/** Answers a request to undo an agreement, or withdraws one's own. */
export const answerUndo = (
	participantId: string,
	request: { id: string },
	decision: "agree" | "decline" | "withdraw" | "close",
) => send(`${agreementPath(participantId, request.id)}/decision`, { decision });

const transferPath = (participantId: string, transferId: string) =>
	`${formerPath(participantId)}/transfers/${encodeURIComponent(transferId)}`;

export const previewFormerTransfer = (
	participantId: string,
	input: { amountMinor: number; paidOn: string; paidToParticipantId: string },
) => send<FormerTransferReview>(`${formerPath(participantId)}/transfers/preview`, input);

export function recordFormerTransfer(
	participantId: string,
	transfer: {
		amountMinor: number;
		confirmationToken: string;
		idempotencyKey: string;
		paidOn: string;
		paidToParticipantId: string;
	},
	proof: File | null,
): Promise<ApiResult<{ id: string; replayed: boolean }>> {
	const body = new FormData();
	body.set("transfer", JSON.stringify(transfer));
	if (proof) body.set("proof", proof);
	return apiRequest(`${formerPath(participantId)}/transfers`, { body, method: "POST" });
}

export const previewFormerApplication = (participantId: string, transferId: string) =>
	send<TransferApplicationPreview>(
		`${transferPath(participantId, transferId)}/application/preview`,
		{},
	);

export const applyFormerTransfer = (
	participantId: string,
	transferId: string,
	confirmationToken: string,
) => send(`${transferPath(participantId, transferId)}/application`, { confirmationToken });

export const voidFormerTransfer = (
	participantId: string,
	transferId: string,
	activeAllocations: VoidTransferReview["activeAllocations"],
) => send(`${transferPath(participantId, transferId)}/void`, { activeAllocations });

export const formerProofUrl = (participantId: string, transferId: string, proofId: number) =>
	`${transferPath(participantId, transferId)}/proofs/${proofId}`;
