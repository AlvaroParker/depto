import type { ExpenseSummary } from "@/lib/types/expense";
import type { Participant } from "@/lib/types/participant";

export interface PersonalDashboardSummary {
	view: "personal";
	participantId: string;
	amountOwedMinor: number;
	owedExpenseCount: number;
	amountDueToMeMinor: number;
	dueToMeExpenseCount: number;
	spentSoFarMinor: number;
	expectedSpendMinor: number;
	debtsByParticipant: PersonalDebtByParticipant[];
	recentExpenses: ExpenseSummary[];
}

export interface PersonalDebtByParticipant {
	participant: Participant;
	amountOwedMinor: number;
	amountDueToMeMinor: number;
	amountOwedExpenseCount: number;
	amountDueToMeExpenseCount: number;
}
