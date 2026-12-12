/** These objects live only in the tab. Each click creates a new decision for
 * that person, even if the user chooses the same answer a second time. */
export interface PaymentDecision {
	participantId: string;
}

export function decidePayments(current: PaymentDecision[], ids: string[]): PaymentDecision[] {
	const next = new Map(current.map((choice) => [choice.participantId, choice]));
	for (const participantId of ids) next.set(participantId, { participantId });
	return [...next.values()];
}

/** A late answer can settle one choice while another person is still being edited. */
export function pendingDecisions(current: PaymentDecision[], sent?: PaymentDecision[]) {
	return sent ? current.filter((choice) => !sent.includes(choice)) : current;
}

export function decisionIds(choices: PaymentDecision[]) {
	return choices.map(({ participantId }) => participantId);
}
