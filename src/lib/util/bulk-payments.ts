import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { BulkPaymentObligation, BulkPaymentPreview } from "@/lib/types/bulk-payment";
import type { UnappliedMoney } from "@/lib/types/transfer";

const CONFIRMATION_PATTERN = /^v1\.(\d{1,9})\.(\d{1,16})\.[A-Za-z0-9_-]{43}$/;

export interface BulkPaymentConfirmationInput {
	creditorId: string;
	debtorId: string;
	householdId: string;
	obligations: BulkPaymentObligation[];
	unapplied: UnappliedMoney | null;
}

/**
 * Derives the confirmation from what was reviewed, so the server never trusts client amounts.
 * Every payment raises the version of the expenses it touches, which means a paid snapshot can
 * never become payable again. That lets the confirmation double as the idempotency key. It also
 * carries the count and total, so a retry reports the original payment even if part of it was
 * reopened later.
 *
 * Include even an empty balance. A Worker without the ledger cannot verify it and must ask for
 * another review. The token format still lets either version replay a committed payment.
 */
export async function createBulkPaymentConfirmation({
	creditorId,
	debtorId,
	householdId,
	obligations,
	unapplied,
}: BulkPaymentConfirmationInput): Promise<string> {
	const reviewed = obligations
		.map((obligation) => [
			obligation.shareId,
			obligation.expenseId,
			obligation.expenseVersion,
			obligation.remainingMinor,
		])
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	const digest = await sha256Base64Url(
		JSON.stringify([
			householdId,
			debtorId,
			creditorId,
			reviewed,
			unapplied ? [unapplied.amountMinor, unapplied.transferIds] : null,
		]),
	);
	const total = obligations.reduce((sum, { remainingMinor }) => sum + remainingMinor, 0);
	if (!Number.isSafeInteger(total)) throw new Error("The bulk payment total is unsafe.");
	return `v1.${obligations.length}.${total}.${digest}`;
}

export function parseBulkPaymentConfirmation(
	confirmation: string,
): { amountMinor: number; expenseCount: number } | null {
	const match = CONFIRMATION_PATTERN.exec(confirmation);
	return match ? { amountMinor: Number(match[2]), expenseCount: Number(match[1]) } : null;
}

/** How the ledger names the transfer of a bulk payment, confirmed with or without a proof. */
const BULK_TRANSFER_KEY_PATTERN = /^ bulk:(.+?)(?:\.proof)?$/;

/**
 * The total confirmed for a bulk payment. Null when its currency is uncertain, the key predates
 * confirmations with a total, or it claims less than the `recordedMinor` that is still known.
 */
export function confirmedBulkTransferAmount(
	idempotencyKey: string | null,
	recordedMinor: number,
): number | null {
	if (!idempotencyKey) return null;
	const confirmation = BULK_TRANSFER_KEY_PATTERN.exec(idempotencyKey)?.[1];
	const confirmed = confirmation ? parseBulkPaymentConfirmation(confirmation) : null;
	return confirmed &&
		Number.isSafeInteger(confirmed.amountMinor) &&
		confirmed.amountMinor >= recordedMinor
		? confirmed.amountMinor
		: null;
}

/** Whether both reviews warn about the same transfers and amount. */
export function sameUnappliedMoney(
	left: UnappliedMoney | null | undefined,
	right: UnappliedMoney | null | undefined,
): boolean {
	return (
		left?.amountMinor === right?.amountMinor &&
		left?.transferIds.join() === right?.transferIds.join()
	);
}

export function bulkPaymentChangedMessage(preview?: BulkPaymentPreview): string {
	if (!preview)
		return "No registramos el pago. Solicita una nueva revisión con permiso para leer gastos.";
	const { name } = preview.paidToParticipant;
	return preview.confirmationToken
		? `No registramos el pago. Desde tu revisión cambiaron los gastos con ${name} o el dinero que ya le transferiste. Revisa el detalle y confirma otra vez.`
		: `No registramos el pago porque ya no tienes gastos pendientes con ${name}.`;
}
