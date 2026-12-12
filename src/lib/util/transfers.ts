import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { TransferLine } from "@/lib/types/transfer";

/**
 * Derives a confirmation from what was reviewed, so the server never trusts client amounts. Paying
 * a share raises its expense's version, so a confirmation that was used can never match again.
 *
 * `transferId` is null for a new transfer, and names the transfer whose released money is applied
 * otherwise. That keeps one kind of confirmation from standing in for the other.
 */
export async function createTransferConfirmation({
	creditorId,
	debtorId,
	householdId,
	lines,
	transferId,
}: {
	creditorId: string;
	debtorId: string;
	householdId: string;
	lines: TransferLine[];
	transferId: string | null;
}): Promise<string> {
	const reviewed = lines.map((line) => [
		line.shareId,
		line.expenseId,
		line.expenseVersion,
		line.owedMinor,
		line.amountMinor,
	]);
	const digest = await sha256Base64Url(
		JSON.stringify(["transfer", householdId, debtorId, creditorId, transferId, reviewed]),
	);
	return `t1.${digest}`;
}
