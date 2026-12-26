import "server-only";

import type { HouseholdFacts } from "@/lib/db/notification-facts";
import type { NoticeSection } from "@/lib/email/household-notice";
import { noticeText } from "@/lib/email/household-notice";
import type { NotificationKind } from "@/lib/const/notifications";
import type { MonthlyBill } from "@/lib/types/household-bills";
import { santiagoDate } from "@/lib/types/household-bills";
import type { StoredNotificationSettings } from "@/lib/types/notifications";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { addDays, santiagoDayStart, weekStart } from "@/lib/util/santiago";

/** Keeps a summary short. The rest is one tap away in the application. */
const MAX_LINES = 8;

/** An upcoming due date may be up to this many days late if earlier runs failed. */
const DUE_CATCH_UP_DAYS = 2;

/** A Monday reminder may still go out on the next two days if Monday's runs failed. */
const WEEKLY_CATCH_UP_DAYS = 2;

export interface NotificationDigest {
	/** Every fact the summary covers, including the ones beyond the visible lines. */
	keys: string[];
	sections: NoticeSection[];
}

interface Notice {
	keys: string[];
	line: string;
	month?: string;
	/** Where this one notice is handled, used when it is the only one of its kind. */
	path?: string;
}

const monthFormat = new Intl.DateTimeFormat("es-CL", {
	month: "long",
	timeZone: "UTC",
	year: "numeric",
});

/** Bills are for whoever pays them or shares them, not for the whole household. */
function concerns(bill: MonthlyBill, participantId: string) {
	return (
		bill.responsibleId === participantId || bill.proposal.participantIds.includes(participantId)
	);
}

function section(
	kind: NotificationKind,
	notices: Notice[],
	content: Omit<NoticeSection, "kind" | "lines">,
): NoticeSection[] {
	if (!notices.length) return [];
	const lines = notices.slice(0, MAX_LINES).map(({ line }) => line);
	const hidden = notices.length - lines.length;
	if (hidden) lines.push(hidden === 1 ? "Y uno más." : `Y ${hidden} más.`);
	const path = (notices.length === 1 && notices[0].path) || content.path;
	return [{ ...content, kind, lines, path }];
}

async function dueNotices(
	facts: HouseholdFacts,
	participantId: string,
	leadDays: number,
	isNew: (key: string) => boolean,
): Promise<Notice[]> {
	const first = addDays(facts.today, -DUE_CATCH_UP_DAYS);
	const last = addDays(facts.today, leadDays);
	return (await facts.bills()).flatMap((bill) => {
		const { dueDate } = bill;
		if (bill.paidOn || !dueDate || dueDate < first || dueDate > last) return [];
		const key = `bill_due:${bill.month}:${bill.ruleId}:${dueDate}`;
		if (!concerns(bill, participantId) || !isNew(key)) return [];
		const amount = bill.actualAmountMinor ?? bill.expectedAmountMinor;
		const amountText =
			amount === null
				? "monto por confirmar"
				: `${formatMoney(amount)}${bill.actualAmountMinor === null ? " estimado" : ""}`;
		return [
			{
				keys: [key],
				line: `${noticeText(bill.label)}: vencimiento ${formatExpenseDate(dueDate)}, ${amountText}.`,
				month: bill.month,
			},
		];
	});
}

async function correctionNotices(
	facts: HouseholdFacts,
	recipient: { participantId: string; userId: string },
	since: string,
	isNew: (key: string) => boolean,
): Promise<Notice[]> {
	const { participantId, userId } = recipient;
	const notices: Notice[] = [];
	for (const expense of await facts.corrections()) {
		const corrections = expense.corrections
			.map((correction) => ({
				...correction,
				key: `expense_corrected:${expense.id}:${correction.occurredAt}`,
			}))
			.filter(
				(correction) =>
					correction.actorUserId !== userId &&
					correction.occurredAt >= since &&
					isNew(correction.key),
			);
		if (!corrections.length) continue;
		// Several edits become one line with the net result since the last summary.
		const share = expense.shares.get(participantId) ?? null;
		const moved = corrections.find(({ previousShares }) => previousShares.has(participantId));
		const previousShare = moved ? (moved.previousShares.get(participantId) ?? null) : share;
		const edited = corrections.find(({ previousTotalMinor }) => previousTotalMinor !== null);
		const previousPayer = edited?.previousPayerId ?? expense.payerId;
		const previousTotal = edited?.previousTotalMinor ?? expense.totalMinor;
		const previousDeleted = edited?.previousDeleted ?? expense.deleted;
		const paid = expense.payerId === participantId || previousPayer === participantId;
		if (share === null && previousShare === null && !paid) continue;

		const changes: string[] = [];
		if (expense.deleted !== previousDeleted) {
			changes.push(expense.deleted ? "se eliminó" : "se restauró");
		}
		if (!expense.deleted) {
			if (share === null && previousShare !== null) changes.push("ya no participas");
			else if (share !== null && previousShare === null) {
				changes.push(`ahora participas con ${formatMoney(share)}`);
			} else if (share !== null && previousShare !== null && share !== previousShare) {
				changes.push(`tu parte cambió de ${formatMoney(previousShare)} a ${formatMoney(share)}`);
			}
			if (previousPayer !== expense.payerId) {
				changes.push(
					expense.payerId === participantId
						? "ahora figura que pagaste tú"
						: `ahora figura que pagó ${noticeText(expense.payerName)}`,
				);
			}
			if (paid && previousTotal !== expense.totalMinor) {
				changes.push(
					`el total cambió de ${formatMoney(previousTotal)} a ${formatMoney(expense.totalMinor)}`,
				);
			}
		}
		if (!changes.length) continue;
		notices.push({
			keys: corrections.map(({ key }) => key),
			line: `${noticeText(expense.name)}: ${changes.join("; ")}.`,
			path: expense.deleted ? undefined : `/expenses/${encodeURIComponent(expense.id)}`,
		});
	}
	return notices;
}

/** Everything new for one member, read only from their household and limited to what is theirs. */
export async function buildNotificationDigest(
	facts: HouseholdFacts,
	recipient: { participantId: string; userId: string },
	settings: StoredNotificationSettings,
	sentKeys: ReadonlySet<string>,
): Promise<NotificationDigest> {
	const { participantId } = recipient;
	const isNew = (key: string) => !sentKeys.has(key);
	const { kinds, since } = settings;
	const sections: NoticeSection[] = [];
	const keys: string[] = [];
	const add = (
		kind: NotificationKind,
		notices: Notice[],
		content: Omit<NoticeSection, "kind" | "lines">,
	) => {
		keys.push(...notices.flatMap((notice) => notice.keys));
		// A December bill received in January still belongs in December's inbox.
		for (const [month, group] of Map.groupBy(notices, (notice) => notice.month)) {
			if (!month) {
				sections.push(...section(kind, group, content));
				continue;
			}
			const period = monthFormat.format(new Date(month + "-01T00:00:00Z"));
			sections.push(
				...section(kind, group, {
					heading: content.heading + " · " + period,
					action: content.action + " de " + period,
					path: "/household/bills?month=" + month,
				}),
			);
		}
	};

	if (kinds.bill_due) {
		add("bill_due", await dueNotices(facts, participantId, settings.leadDays, isNew), {
			action: "Ver cuentas",
			heading: "Vencimientos próximos",
			path: "/household/bills",
		});
	}
	if (kinds.bill_observed) {
		const received = (await facts.observations()).filter(
			({ id, receivedAt }) => receivedAt >= since.bill_observed && isNew(`bill_observed:${id}`),
		);
		const line =
			received.length === 1
				? "Llegó un aviso de boleta. Compruébalo antes de guardarlo."
				: `Llegaron ${received.length} avisos de boletas. Compruébalos antes de guardarlos.`;
		add(
			"bill_observed",
			received.length ? [{ keys: received.map(({ id }) => `bill_observed:${id}`), line }] : [],
			{ action: "Revisar avisos", heading: "Boletas por revisar", path: "/household/bills#avisos" },
		);
	}
	if (kinds.bill_increase) {
		const notices = (await facts.billIncreases()).flatMap(
			({ actualMinor, bill, recordedAt, usualMinor }): Notice[] => {
				const key = `bill_increase:${bill.month}:${bill.ruleId}:${actualMinor}`;
				if (!concerns(bill, participantId) || recordedAt < since.bill_increase || !isNew(key)) {
					return [];
				}
				const percent = Math.round((actualMinor / usualMinor - 1) * 100);
				return [
					{
						keys: [key],
						line: `${noticeText(bill.label)}: ${formatMoney(actualMinor)}, un ${percent} % más que lo habitual (${formatMoney(usualMinor)}).`,
						month: bill.month,
					},
				];
			},
		);
		add("bill_increase", notices, {
			action: "Ver cuentas",
			heading: "Alzas inusuales",
			path: "/household/bills",
		});
	}
	if (kinds.expense_missing) {
		const enabledOn = santiagoDate(new Date(since.expense_missing));
		const notices = (await facts.missingExpenses()).flatMap(({ bill, from }): Notice[] => {
			const key = `expense_missing:${bill.month}:${bill.ruleId}`;
			if (!concerns(bill, participantId) || from < enabledOn || !isNew(key)) return [];
			const period = monthFormat.format(new Date(`${bill.month}-01T00:00:00Z`));
			return [
				{
					keys: [key],
					line: `${noticeText(bill.label)}: sin gasto asociado para ${period}.`,
					month: bill.month,
				},
			];
		});
		add("expense_missing", notices, {
			action: "Revisar cuentas",
			heading: "Gastos recurrentes sin registrar",
			path: "/household/bills",
		});
	}
	if (kinds.reimbursement) {
		const monday = weekStart(facts.today);
		const mondayStart = santiagoDayStart(monday);
		const key = `reimbursement:${monday}`;
		if (
			facts.today <= addDays(monday, WEEKLY_CATCH_UP_DAYS) &&
			santiagoDate(new Date(since.reimbursement)) <= monday &&
			isNew(key)
		) {
			const balances = await facts.pendingReimbursements(participantId, mondayStart);
			const notices = balances.flatMap(
				({ dueMinor, name, owedMinor, unsupported, redirected }): Notice[] => {
					if (unsupported)
						return [
							{
								keys: [key],
								line: `Hay saldos en otra moneda con ${noticeText(name)}. Revisa el detalle en la aplicación.`,
							},
						];
					return [
						...(redirected && owedMinor
							? [
									{
										keys: [key],
										line: `Tienes un pago acordado que afecta tu saldo con ${noticeText(name)}. Revísalo antes de transferir.`,
										path: "/settlements",
									},
								]
							: []),
						...(owedMinor && !redirected
							? [{ keys: [key], line: `Debes ${formatMoney(owedMinor)} a ${noticeText(name)}.` }]
							: []),
						...(dueMinor
							? [{ keys: [key], line: `${noticeText(name)} te debe ${formatMoney(dueMinor)}.` }]
							: []),
					];
				},
			);
			add("reimbursement", notices, {
				action: "Ver saldos",
				heading: "Reembolsos pendientes",
				path: "/",
			});
		}
	}
	if (kinds.expense_corrected) {
		const notices = await correctionNotices(facts, recipient, since.expense_corrected, isNew);
		add("expense_corrected", notices, {
			action: "Ver gastos",
			heading: "Correcciones de gastos",
			path: "/expenses",
		});
	}
	return { keys: [...new Set(keys)], sections };
}
