# Telegram conversational ledger RPC

`TelegramExpenses` exposes additive Worker RPC methods used by the private Telegram bot. They are
not public HTTP or MCP endpoints. Every request uses a strict version-1 schema and resolves the
canonical Telegram user ID against an enabled account with at least one active household
membership. The household role does not matter: admins and members use the bot the same way.

## Households

Every expense, balance, and list request acts in exactly one household. Requests accept an optional
`householdId`:

- An account with one active household may omit it, so existing bots keep working unchanged.
- An account with several households must send it. Without it, or with a household the account no
  longer belongs to, the RPC records nothing and answers
  `{ kind: "household_required", households: [{ id, name }], version: 1 }`. Ask the person which
  household they mean and repeat the request with that `householdId`.
- A request never falls back to a different household.

`getTelegramExpenseContext` returns the selected `household: { id, name }`. Store it with the
conversation so later requests and retries reuse it. Retries are scoped to their household: the
same `updateId` replays only in the household where it was first recorded. Removing someone from a
household ends their bot access there on the next request. Privacy notice methods belong to the
account and do not take a household.

## Balance and conversational drill-down

`getTelegramBalance({ version: 1, telegramUserId })` returns both directional totals and
`debtsByParticipant`. Each participant row includes independent `amountOwedMinor` and
`amountDueToMeMinor` values plus their expense counts. Consumers can therefore answer who the caller
owes (or who owes the caller) by filtering the corresponding positive field without calculating or
netting balances.

To answer a follow-up about the expenses behind one row, pass that row's participant ID and the same
direction to `getTelegramDebtBreakdown`. Its `totalAmountMinor` and `totalExpenseCount` match the
selected directional fields in the balance row, while `expenses` supplies the individual names,
dates, and shares.

## Debt breakdown

`getTelegramDebtBreakdown` accepts:

```ts
{
	version: 1;
	telegramUserId: string;
	householdId?: string; // required when the account has several households
	counterpartyId: string;
	direction: "due_to_caller" | "owed_by_caller";
	page: number;
	pageSize: number; // 1-10
}
```

`due_to_caller` selects pending shares where the counterparty owes the caller.
`owed_by_caller` selects pending shares where the caller owes the counterparty. The directions are
reported independently and are never netted. Deleted expenses, non-pending shares, zero-value
shares, and shares outside that exact pair are excluded.

The successful read envelope contains `currency: "CLP"`, the counterparty, direction, exact
`totalAmountMinor`, `totalExpenseCount`, `page`, `pageSize`, `hasMore`, and the requested expense
slice. Each expense contains only `id`, `name`, `expenseDate`, and `shareAmountMinor`. The aggregate
covers every matching expense, regardless of the requested page.

## Privacy notice state

`getTelegramPrivacyNoticeState({ version: 1, telegramUserId })` returns the current policy version,
the account's acknowledged version, and whether the current notice is required.

`acknowledgeTelegramPrivacyNotice({ version: 1, telegramUserId, noticeVersion: 1 })` advances the
stored version monotonically. Repeating it is safe, and an older acknowledgement can never lower a
newer stored value. The bot must call it only after Telegram accepts the message containing the
notice; delivery retries can then repeat the acknowledgement safely.

Both methods use the existing read result envelope and return `invalid_request`, `unauthorized`, or
`storage_error` without exposing account or database details.

## Deployment order

1. Apply D1 migrations through `0023_household_memberships.sql`.
2. Deploy `depto` with the additive RPC methods.
3. Deploy `depto-tg` with the conversational tool loop. Before anyone joins a second household,
   teach the bot to handle `household_required` and to send `householdId`; single-household accounts
   need no bot change.

The existing `TelegramExpenses` methods keep their names and response shapes for single-household
accounts. Any method may answer `household_required` for an account with several households. The
Cloudflare service binding does not need to be regenerated or reconfigured.
