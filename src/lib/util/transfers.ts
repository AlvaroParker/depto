import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { TransferLine, UnappliedMoney } from "@/lib/types/transfer";

type TransferConfirmation = {
	creditorId: string;
	debtorId: string;
	expenseIds?: string[];
	householdId: string;
	lines: TransferLine[];
} & (
	| { transferId: string; availableMinor: number }
	| {
			transferId: null;
			amountDueToMeMinor: number;
			totalAmountMinor: number;
			paidOn?: string;
			similarIds: string[];
			unapplied: UnappliedMoney | null;
	  }
);

/**
 * Derives a confirmation from what was reviewed, so the server never trusts client amounts. Paying
 * a share raises its expense's version, so a confirmation that was used can never match again.
 *
 * `transferId` is null for a new transfer, and names the transfer whose released money is applied
 * otherwise. That keeps one kind of confirmation from standing in for the other.
 */
export async function createTransferConfirmation(input: TransferConfirmation): Promise<string> {
	const { creditorId, debtorId, expenseIds, householdId, lines, transferId } = input;
	const reviewed = lines.map((line) => [
		line.shareId,
		line.expenseId,
		line.expenseVersion,
		line.owedMinor,
		line.amountMinor,
	]);
	const consequences =
		input.transferId === null
			? [
					input.totalAmountMinor,
					input.amountDueToMeMinor,
					input.paidOn,
					input.similarIds,
					input.unapplied,
				]
			: input.availableMinor;
	const digest = await sha256Base64Url(
		JSON.stringify([
			"transfer",
			householdId,
			debtorId,
			creditorId,
			transferId,
			expenseIds,
			reviewed,
			consequences,
		]),
	);
	return `t1.${digest}`;
}
