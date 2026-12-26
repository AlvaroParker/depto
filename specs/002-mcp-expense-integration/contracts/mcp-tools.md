# MCP Streamable HTTP and Tool Contract

## Upgrade to 2.8.0

Refresh the connector to discover `get_product_history` (43 tools). It reads the same expense
details as `get_expense` under the existing household-bound `expenses:read` grant. No migration,
new scopes or write permissions are needed.

## Upgrade to 2.7.0

Receipt lines accept and return an optional `product`, in expenses, in drafts and in
`search_expense_items`. There is no migration. Discovery still lists 42 tools, with the same scopes.

Refresh the connector. Clients validating against cached 2.6.0 definitions may reject `product` in a
result, and cannot send it. Clients that never send it keep working: the details of an existing line
are kept. If the Worker is rolled back, see
[going back](../../../docs/grocery-lines.md#going-back-to-the-previous-version).

## Upgrade to 2.6.0

Apply `0038_monthly_budgets.sql` before deploying the Worker. Discovery lists 42 tools.
`get_monthly_budget` requires the new `budgets:read` scope. The other 41 tools keep their inputs,
outputs and scopes.

Existing clients and grants keep their permissions. No other scope includes `budgets:read`, and a
refresh cannot add it. Register a client with it in `scope`, request it at `/oauth/authorize` and
obtain consent for one household. If the Worker is rolled back, connections that already accepted
the scope stop working until it is rolled forward. Other connections are unaffected.

### `get_monthly_budget`

Requires only `budgets:read`. Read-only, non-destructive, idempotent. Supply `month` (YYYY-MM) and
`scope` (`personal` or `household`). The OAuth grant determines both the household and caller.
No owner selector, mutation, edit revision, file metadata or provider account details are exposed.

Returns the consented `household` and a `report`. The report includes Santiago's `today`,
`historical`, CLP `totals`, `categories` and `commitments`. `otherCurrencyCount` is the number of
purchases that month in another currency. No amount includes them, so mention it when it is not
zero. A category's `remainingMinor` subtracts recorded consumption from `limitMinor`.
Both are null without a limit. Negative remaining means over budget. `expectedMinor` sums the
original bill estimates, or null if incomplete. `projectedMinor` adds `additionalMinor` to
`actualMinor`. Personal amounts use allocated consumption. Reimbursements do not change them.

Commitment `expectedMinor` and `invoiceMinor` are whole-house amounts. `estimatedShareMinor`
uses the saved bill division and the invoice when available, otherwise the estimate.
An invalid division leaves the personal share unconfirmed. Only `projection: included` contributes
to the additional amount. Linked expenses count on their expense date. Historical periods add
nothing. With `incomplete: true`, explain any `review` (possible unconfirmed matches) or
`unknown` (missing amount or split) rows before quoting the partial projection. Never describe
an estimate as a payable balance. See [monthly budgets](../../../docs/monthly-budgets.md).

Errors use `INSUFFICIENT_SCOPE`, `FORBIDDEN` when the connection lost its household while reading,
and `TEMPORARILY_UNAVAILABLE` when storage failed or a bill changed during the read. Retry the last
one unchanged.

## Upgrade to 2.5.0

Adds no migration. Discovery lists 41 tools. The four new ones only read, and each has its own
permission:

| Tool                                              | Scope                    |
| ------------------------------------------------- | ------------------------ |
| [`list_household_bills`](#list_household_bills)   | `bills:read`             |
| [`preview_reimbursement`](#preview_reimbursement) | `reimbursements:preview` |
| [`get_settlement_plan`](#get_settlement_plan)     | `settlements:read`       |
| [`get_monthly_statement`](#get_monthly_statement) | `statements:read`        |

`record_bill_observation` now also returns `reviewUrl`. Refresh the connector, because clients
validating against a cached 2.4.0 definition may reject that field. The other 36 tools are unchanged.

**Existing connections.** Clients and grants keep exactly their permissions. No earlier scope
includes a new one, the new ones do not include each other, and a refresh cannot add them. To use
one, register a client that lists it in `scope`, together with every other scope the assistant still
needs. Then request the same `scope` at `/oauth/authorize`, where the person approves each
permission and chooses the household.

**Rollback.** Version 2.4.0 does not recognize the new scopes. If the Worker is rolled back,
connections that accepted any of them stop working until it is rolled forward or the person connects
again. Other connections are unaffected.

An assistant that only handles bills should:

1. Register a client with `"scope": "bills:read bills:observe offline_access"` and the
   `authorization_code` and `refresh_token` grant types. Leave out `offline_access` when the
   connection does not need to renew itself.
2. Request the same `scope` at `/oauth/authorize`. The person sees each permission and chooses the
   household.
3. Disconnect the previous application in **Ajustes → Aplicaciones conectadas** if it was replaced.

The client is part of the identity of a notice. A newly registered client does not recognize
notices sent by the previous one, so send only invoices that are still missing. A client already
registered for both scopes keeps that identity when it is authorized again.

### `list_household_bills`

Requires only `bills:read`. Read-only and idempotent. Lists the recurring bills that apply to one
billing month in the household of the grant, sorted by due date. It never saves anything.

```json
{ "month": "2026-12", "page": 1, "pageSize": 25 }
```

Every field is optional. `month` defaults to the current month in Chile and `pageSize` accepts up
to 100. Unknown fields are rejected, including any household ID.

```json
{
	"household": { "id": "house-1", "name": "Casa Ñuñoa" },
	"month": "2026-12",
	"bills": [
		{
			"ruleId": "agua",
			"label": "Agua",
			"providerName": "Aguas del Valle",
			"dueDate": "2027-01-04",
			"expectedAmountMinor": 20000,
			"actualAmountMinor": null,
			"status": "expected"
		}
	],
	"page": 1,
	"pageSize": 25,
	"total": 1,
	"reviewUrl": "https://depto.example/households/open?household=house-1&next=%2Fhousehold%2Fbills%3Fmonth%3D2026-12"
}
```

| Field                 | Meaning                                                                                                          |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `ruleId`              | Stable ID of the recurring bill. Unique only within its household. Use it to follow the same bill across months. |
| `label`               | Name the household gave the bill. It tells two accounts with the same provider apart.                            |
| `providerName`        | Provider recorded for that month, or `null`.                                                                     |
| `dueDate`             | Calendar date, or `null`. It may fall in another month.                                                          |
| `expectedAmountMinor` | Estimate in integer CLP, or `null`.                                                                              |
| `actualAmountMinor`   | Invoice saved by the household in integer CLP, or `null`. Zero is a real amount.                                 |
| `status`              | `expected` while the invoice is missing, `received` once someone in the household has saved it.                  |

The response leaves out customer numbers, payment links, files, the responsible person, splits,
provider payments, linked expenses, reimbursements and paused rules without activity that month.
It also leaves out notices waiting for review, so a bill can stay `expected` after a successful
submission. Keep the notice key and version to know what was already sent.

`reviewUrl` is for a person to open in a browser. It selects the household of the grant before
showing the page, asks for sign-in when needed and carries no credentials. Someone who does not
belong to that household gets the household chooser instead.

### Errors of the bill tools

| Code                      | When                                                                                  | What to do                                                           |
| ------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `INSUFFICIENT_SCOPE`      | The grant lacks the permission of that tool.                                          | Request consent for the scope in `mcp/www_authenticate`.             |
| `OBSERVATION_CONFLICT`    | Changed data for a stored version, a skipped version or a connection that just ended. | Retry unchanged data as is. Send a correction with the next version. |
| `FORBIDDEN`               | The connection lost its household while listing.                                      | Ask the person to connect again.                                     |
| `TEMPORARILY_UNAVAILABLE` | Storage failed.                                                                       | Retry with the same key and version.                                 |

Invalid or unknown fields return a tool error before anything runs. A revoked or expired token, a
disabled account, a former member or a closed household receives HTTP 401.

### `preview_reimbursement`

Requires only `reimbursements:preview`. Read-only and idempotent. Calculates what a payment made
outside Depto by the connected person would cover. It records nothing, so it needs no confirmation,
and it returns nothing that could confirm a payment.

```json
{
	"paidToParticipantId": "participant-camila",
	"amountMinor": 5000,
	"expenseIds": ["gas", "agua"],
	"paidOn": "2026-12-01"
}
```

`paidToParticipantId` and `amountMinor`, a positive whole number of Chilean pesos, are required.
`expenseIds` is optional. When present, the payment covers only those expenses, in that order. When
omitted, it covers the oldest first. `paidOn` only helps find a similar payment already recorded.
Participant IDs come from `get_settlement_plan`, `get_monthly_statement` or
`get_expense_reference_data`.

`preview` contains:

- `allocations`, in the order they would apply, each with `expenseId`, `name`, `expenseDate`,
  `owedMinor`, `amountMinor` and `remainingMinor`. Use the optional `purchaseNumber` to distinguish
  purchases with the same name and date. Only the ID identifies the purchase when recording a payment.
- If a share names an inconsistent creditor, the tool returns `CREDITOR_CONFLICT`. Check the
  original purchase and its transfers before paying it.
- `hasPendingAgreementPayment`, when true, asks the payer to check the agreement in Depto and their
  bank before paying again. The preview permission does not disclose the agreement.
- `remainingDebtMinor`, everything the person would still owe to that recipient.
- `amountDueToMeMinor`, what the recipient owes in the other direction. It is never subtracted.
- `unappliedMinor`, money already sent to that recipient that covers no expense. It is never
  subtracted. Suggest applying it in Depto before recording another payment.
- `similarTransfers`, payments of the same amount to that recipient around the same day. Ask whether
  it is the same payment before recording another one.

The result describes the debts at that moment and does not reserve anything. Recording the payment
later applies it to the debts that exist then. `record_reimbursement` still needs
`reimbursements:write` and the person's instruction.

### `get_settlement_plan`

Requires only `settlements:read`. Read-only and idempotent. Takes no input. It explains who owes
whom in the household and how the household could simplify those debts.

- `obligations` are the debts in force, by pair and without any netting. They are the source of
  truth. Suggestions never change them.
- `suggestions` are optional. An `offset` cancels crossed debts without moving money, and
  `paymentMinor` is `null`. A `payment` replaces a chain of debts with one transfer from `payerId` to
  `recipientId`.
- Each suggestion has `routes`. A route lists the original `obligations`, expense by expense, an
  `explanation` in Spanish, and the people in `requiresAgreementFrom`. Nothing changes until all of
  them accept it in Depto. A redirected payment additionally requires confirmation by the sender.
  Each payment is for its own exact amount, even when two have the same recipient.
  Every required signer sees `agreementStatus` for an open agreement matching the exact current
  route. It is `awaiting_agreement` until everyone accepts and `awaiting_payment` while a unanimously
  accepted redirect awaits the payer's confirmation. Stale or unmatched terms give `null`.
  Only the payer can propose a redirect. Any signer can propose an offset.
  `overlapsOpenAgreement` warns a potential proposer when another open agreement reserves a
  required expense. Callers outside the route see `null` and `false` respectively, even when an
  agreement exists.
- `directAfterSuggestions` is what people would still pay each other if every suggestion were applied.
- `excluded` are debts involving someone who cannot take part. As on the web, these debts suspend
  all suggestions. Other obligations are listed unchanged under `directAfterSuggestions`.
- `callerUnapplied` are the connected person's own transfers, sent or received, that cover no
  expense. Other people's transfers are never included.

For every pair, the suggested amounts plus `directAfterSuggestions` plus `excluded` add up to
`obligations`. There is no tool to propose, accept, pay or undo an agreement. Those actions only
exist in the web app, at `reviewUrl`, and the response contains no token or agreement ID.

### `get_monthly_statement`

Requires only `statements:read`. Read-only and idempotent. Returns the connected person's own
statement for one month. `month` (`YYYY-MM`) is optional and defaults to the current month in Chile.
Nobody else can be selected.

- `basis` is always `current_restated`: figures are recalculated with today's data and are not a
  snapshot of what was known that month.
- `owed` and `due` are the two directions, and they are not netted. Each has `opening`,
  `incurredMinor`, `appliedMinor`, `offsetMinor`, `redirectedMinor` and `closing`.
- A balance is `{amountMinor, minimumMinor, maximumMinor}`. When `amountMinor` is `null`, some
  payments have no known date. State the range instead of choosing a figure.
- `offsetMinor` is the reduction without a payment. `redirectedMinor` is the reduction of each
  obligation through a payment made to a different person. Count cash once, at the two endpoints.
  `explanation` separates payments made this month from amounts applied to debts this month.
- `sent` and `received` describe money. Only `datedMinor` belongs to the month. `undatedMinor`
  includes undated payments recorded that month in Santiago. The recording date cannot establish
  when money changed hands. Earlier balances can still be uncertain. `heldMinor` and
  `unappliedMinor` describe the current amounts across all months.
- `transfers` lists each transfer once. `shownBecause` gives the reasons, and only `paid_in_month`
  counts as money of this month. `evidence` separates recorded payments from reconstructed ones.
- `counterparties` has the same figures for each person and the expenses behind them. Use the
  optional household `purchaseNumber` alongside the name and date to distinguish repeated purchases
  across balance lines, purchases, allocations and agreements.
- `agreements` lists agreements applied or undone during the month with only the caller's lines.
  `redirectRole` is null for a noncash offset. Reversed agreements are historical only.
  For each debt, `counted` identifies which part of the balance includes each application.
  In `changes`, `revertedMinor` identifies removed credit beyond documented releases and does
  not establish a refund. The balances already reflect the applicable agreements and corrections.

The three tools return `household` and `reviewUrl`. As with bills, the link opens the household of
the grant, whichever one the browser used last. They leave out files, proof IDs, notes, emails and
other people's transfers. Use `expenses:read` tools for expense details.

### Errors of the preview, settlement and statement tools

| Code                      | Tools     | When                                                                                                  |
| ------------------------- | --------- | ----------------------------------------------------------------------------------------------------- |
| `INSUFFICIENT_SCOPE`      | All       | The grant lacks the permission of that tool. Request consent for the scope in `mcp/www_authenticate`. |
| `UNSUPPORTED_CURRENCY`    | All       | A debt or expense that the figures need is not in CLP. No partial result is returned.                 |
| `TEMPORARILY_UNAVAILABLE` | All       | Storage failed or the debts changed while reading. Retry.                                             |
| `CREDITOR_CONFLICT`       | All       | A disputed debt prevents a reliable calculation. Review the purchase and its payments in Depto.       |
| `INVALID_TARGET`          | Preview   | The recipient is the connected person or does not belong to the household.                            |
| `SELECTION_UNAVAILABLE`   | Preview   | One of `expenseIds` is not pending with that person.                                                  |
| `INSUFFICIENT_BALANCE`    | Preview   | The amount exceeds the debt, or the selected expenses. `availableMinor` is the most it could cover.   |
| `FORBIDDEN`               | Statement | The connection lost its household while reading. Ask the person to connect again.                     |

Invalid or unknown fields, including a household or a participant to read as, return a tool error
before anything runs.

## Upgrade to 2.4.0

Apply `0035_household_bills.sql` and `0036_bill_observations.sql` before the new Worker.
Discovery now lists 37 tools. Existing clients and grants retain their permissions. To opt in,
register a client explicitly requesting `bills:observe`, request that scope at authorization
and obtain consent for one household. A refresh cannot add this scope.

### `record_bill_observation`

Requires only `bills:observe`. This is an idempotent, non-destructive write. It queues an
unverified invoice for a person in Casa to review. It cannot query bills or expenses, set a
rule, attach a file, fetch a URL, record a payment or change a reimbursement.

```json
{
	"idempotencyKey": "water:invoice-0042",
	"version": 1,
	"providerName": "Aguas del Valle",
	"reference": "Boleta 0042",
	"month": "2026-12",
	"amountMinor": 22410,
	"dueDate": "2027-01-04"
}
```

Required fields are a stable per-invoice source key (1–180 characters), provider name
(1–120 characters) and nonnegative integer CLP amount. Optional fields are a plain text
reference (1–120 characters), suggested billing month (`YYYY-MM`), due date (`YYYY-MM-DD`)
and positive integer version (defaults to 1). Omit unknown fields. Do not send credentials,
URLs or files. The server derives the household, account, client and grant.

Success returns only `{observationId, version, replayed, reviewUrl}`. Show `reviewUrl` to the
person. It opens the suggested month at **Avisos por revisar** in the household of the grant. Reuse the same key and version on
retry, even after reconnecting the same client. A correction sends the full replacement with
the same key and the next consecutive version. Changed data at an existing version or a gap
returns `OBSERVATION_CONFLICT`. Replaying a prior version returns its original receipt without
reopening it or disclosing the review. See [review semantics](../../../docs/household-bills.md).

## Upgrade to 2.3.0

Apply D1 migration `0030` before deploying the Worker. Refresh cached 2.2.0 tool definitions to
accept the new response fields. The 36 tools keep their scopes. The migration reconstructs
older payments where possible and marks their `evidence` separately from `recorded` transfers.

- Every payment is now a transfer. `get_expense` lists in `reimbursements` those made by marking a
  share, paying a reviewed set, or creating an expense with paid shares, not only exact amounts.
  `source`, `evidence`, `paidOn`, `voidedAt`, and `releaseReason` describe each one.
- Reopening a share or replacing a payment proof preserves earlier files. `previousPaymentProofs`
  lists those no share shows anymore. Household members can use `read_expense_file` with `proofId`
  on that original expense. A proof attached directly to a transfer is available only to its payer
  and recipient while they are active members. Applying the transfer elsewhere does not move the
  original expense's proofs.
- For `set_my_payment_status` and `mark_my_payment_paid_with_proof`, read the caller's share with
  `get_expense` and send `shareId`, `expectedRemainingMinor` and `paymentReview`. A stale review returns
  `SHARE_CHANGED` without changing the payment. See [reviewed shares](#reviewed-shares).
- `get_my_debt_breakdown` adds `shareId` to each expense, so it can be sent back when paying it.
- `record_reimbursement` accepts `paidOn`, the day the money moved, through today in Santiago. Send
  it only when the user states it. Retry with the same date or with no date if it was omitted.
  The stored date is checked separately so the previous Worker can still recognize the request.
  `remainingMinor` is the historical balance just after payment. `appliedMinor` and `heldMinor` are
  the current amounts applied to active expenses and reserved for deleted expenses respectively.
- Before a new `record_reimbursement`, read `get_my_debt_breakdown` with `direction: owed_by_caller`.
  If `unappliedMinor` is positive, show it and ask whether the user made a separate transfer. Only
  then copy it to `confirmedUnappliedMinor`. Omitting the field confirms zero. A mismatch returns
  `CONFIRMATION_REQUIRED` without recording the payment. Check the balance again with `expenses:read`
  before reconfirming. A committed retry does not need the acknowledgment.
- Retries of `record_reimbursement` and `pay_all_my_debt` return the original payment even after all
  of it was reopened, with `unappliedMinor` and `voidedAt` describing what became of it. When
  `unsupportedCurrency` is true, preserve the historical numbers without displaying them as pesos.
- `preview_pay_all_my_debt` includes `unapplied`. When present, show that money to the payer and
  confirm this is a separate transfer before sending `confirmedSeparateTransfer: true` with
  `pay_all_my_debt`. A change to the unused amount or the transfers it came
  from invalidates a pending confirmation. Replays still use the original token.
- `pay_all_my_debt` adds `evidence`, `recordedMinor`, `appliedMinor`, and `heldMinor`. For a payment
  older than `0030`, `recordedMinor` can be less than the confirmed `amountPaidMinor`. A historical
  payment linked to a non-CLP expense, including a possible earlier allocation missing from the
  surviving record, returns `unsupportedCurrency: true`. Its stored numbers
  may combine different currencies. Never present them as pesos or add them to CLP totals.
- `get_my_debt_breakdown` adds `unappliedMinor`: transfers in that direction that no expense uses
  now. It is informational and never subtracted from the debt.
- `get_my_balance` and `get_my_debt_breakdown` count only CLP. When two people also have a pending
  debt in another currency, in either direction, they add `unsupportedCurrency: true`. Transfers
  linked to an expense in another currency are left out of `unappliedMinor`. See
  [payment currency](#payment-currency).

## Upgrade to 2.2.0

Version 2.2.0 adds seven tools for [expense drafts and saved splits](#expense-drafts) and the scopes
`drafts:read` and `drafts:write`. It adds no migration of its own. The drafts and split presets
migrations must already be applied. `initialize` reports `serverInfo.version` as `2.2.0`, and
`tools/list` returns 36 tools. The 29 earlier tools keep their inputs and scopes.

- **Refresh the connector** after deployment. `get_expense_reference_data.capabilities` gains
  `canReadDrafts`, `canWriteDrafts` and `canPublishDrafts`, which a client validating against a cached
  2.1.0 schema may reject.
- **Existing connections cannot see drafts.** They keep the scopes their owner accepted. To use
  drafts, the person connects again and accepts the new permissions. `list_split_presets` works
  at once with `expenses:read`.
- **Registration.** A client registered for all four earlier scopes can request the draft scopes
  without registering again. A client registered for fewer must register again. See
  [draft permissions](oauth.md#draft-permissions).
- **Rollback.** Prefer rolling forward. Earlier versions do not recognize the draft scopes, so on
  the previous Worker:
  - Connections and registrations without draft scopes keep working.
  - An access token with a draft scope gets `503`, and refreshing it returns `invalid_scope`. A
    refresh that names only earlier scopes works, but its replacement refresh token keeps that
    narrower set even after rolling forward. Obtain fresh consent to restore draft permissions.
  - A client registered on 2.2.0 with a draft scope cannot open the consent screen, whatever it asks
    for. Omitting `scope` at registration includes them. It must register again to start a new
    connection. Tokens it already holds without draft scopes still work.
  - Drafts are kept. Rolling forward restores the registrations, and any connection that was not
    replaced meanwhile.
  - The previous Worker can accept a reported net as the final price when both the printed
    price and discount were cleared. If such drafts exist, roll forward before resuming
    draft publication so the missing amounts still require review.
- **Receipts with charges.** Once a draft or expense includes a `charge`, the oldest safe Worker
  is `a41b2700`. Older Workers drop the line type and can redistribute the receipt discount
  across charges when publishing a draft or changing only an expense description. Deploying a
  newer version afterwards cannot recover the original split automatically.

## Upgrade to 2.1.0

Refresh the connector's tool definitions after deployment. Clients validating against cached
2.0.0 schemas may reject `household` on reference data, balances, payment reviews, debt details
and reports, or `householdRole` and `capabilities` on reference data. This also affects the
`household` returned with `BULK_PAYMENT_CHANGED` when the connection has `expenses:read`.
`initialize` now reports `serverInfo.version` as `2.1.0`. All 29 tools retain their scopes.
Existing grants keep their consented household and need no migration or new consent.

## Upgrade to 2.0.0

Version 2.0.0 adds no migration. `pay_all_my_debt` now requires the `confirmationToken` from the
new `preview_pay_all_my_debt`, and its output replaces `alreadyPaid` with `replayed`. Refresh the
connector after deployment: calls from a cached 1.3.0 definition fail validation and pay nothing.
The preview requires `expenses:read`. A connection with only `reimbursements:write` cannot
obtain its own confirmation. Request read consent before using this workflow on that connection.
The `initialize` response reports `serverInfo.version` as `2.0.0`, and `tools/list` returns 29
tools.

## Upgrade to 1.3.0

Apply D1 migrations `0017` through `0022` in order before deploying the Worker. After
deployment, refresh the connector.

## Endpoint

`POST /mcp` accepts Streamable HTTP JSON-RPC. The server is stateless and JSON-response-only. Each request constructs, connects, handles, and closes its own server/transport. `GET /mcp` and `DELETE /mcp` return `405` with `Allow: POST`. Unauthenticated POST returns the OAuth bearer challenge.

`Host` must equal the configured application host. A supplied `Origin` must equal the configured origin; an omitted Origin is allowed.

## Common result

Every success returns concise Spanish `content` and typed `structuredContent`. Expected validation, authorization, conflict, and financial-rule failures are tool results with `isError: true`, not uncaught protocol errors. Private object keys, credentials, authorization headers, and temporary URLs are absent.

Each tool publishes `securitySchemes` and its `_meta` mirror with the required OAuth scope. Missing scopes return `_meta["mcp/www_authenticate"]` with `insufficient_scope`, a description, the resource metadata URL and `scope`. From 2.2.0 that list holds every scope the person already accepted for this connection, including `offline_access`, plus the missing ones. A new consent replaces the previous one, so request the whole list. Earlier versions named only the missing scope. Output schemas accept either the concrete success object or `{code, message, issues?: [{path, message}]}`; clients can validate business failures as well as success.

## Tools

### `get_expense_reference_data`

- Scope: `expenses:read`
- Annotation: read-only, non-destructive, idempotent
- Input: `{}`
- Output: `household: {id, name}`, `householdRole` (`admin` or `member`), `callerParticipant`
  (the caller's participant in that household), active `participants`, `categories`, `currencies`,
  `splitModes`, `fileLimits`, and `capabilities`.
- `capabilities.canReadExpenses`, `canWriteExpenses`, and `canWriteReimbursements` reflect the
  access token's `expenses:read`, `expenses:write`, and `reimbursements:write` scopes, respectively.
  `canReadDrafts`, `canWriteDrafts` and `canPublishDrafts` reflect the
  [draft scope combinations](#expense-drafts).
  The flags describe connection permissions. Each tool still checks its expense, share, and payment
  rules. `canRecalculateOpenSplits` is `false` for MCP because financially recalculating an existing
  open split requires an administrator signed in to the web app. A connected participant with
  `reimbursements:write` can still use `update_my_open_share_amount` for their own pending share.
- The household comes from OAuth consent. Its current name and the caller's active membership role
  are resolved on each call, so renames and role changes appear on the same connection. Browser
  household selection only affects the web app. Membership removal ends access to that household.
- `get_my_balance`, `preview_pay_all_my_debt`, `get_my_debt_breakdown`, `get_expense_report`,
  `get_expense_comparison`, `get_expense_trends` and `get_my_spending_report` also return the
  same top-level `household` object alongside the requested figures. Use its ID when several
  houses have the same name.

### `get_my_balance`

- Scope: `expenses:read`
- Annotation: read-only, non-destructive, idempotent
- Input: `{}`
- Output: the consented `household`, personal dashboard totals and per-participant debts.

### `list_expenses`

- Scope: `expenses:read`
- Annotation: read-only, non-destructive, idempotent
- Input: `q?`, `kind?`, `payer?`, `pending?: all|true|false|mine`, `page?`, `pageSize?`, inclusive `dateFrom?` and `dateTo?` (`YYYY-MM-DD`).
- Output: current ordering, filtering, and pagination result.

### `get_expense`

- Scope: `expenses:read`
- Annotation: read-only, non-destructive, idempotent
- Input: `expenseId`
- Output: complete expense, shares, reimbursement state, receipt metadata, and proof metadata.

### `get_product_history`

Read-only, idempotent and non-destructive. Requires `expenses:read`. The grant determines the
household. The tool rejects a household selector.

- Search by optional literal `q` (label, common name, brand, GTIN or store code), inclusive
  `dateFrom` and `dateTo` (YYYY-MM-DD), and one-based `page`. Results are groups of matching
  lines, 12 per page. Only set `matchNames: true` if the user explicitly opts into suggested
  product and merchant matches for this query. No links are saved.
- Repeat the filters with a result's `source` (expenseId and itemId) to read its summary,
  20 original lines per page and the latest comparable purchase at each of up to 10 recent
  merchants. Use `expenseId` with `get_expense`. A missing source gives no results.
- `truncated` means the newest 1,000 matching lines could not cover all purchases. Restrict dates
  before drawing conclusions. `lineCount` counts search matches retained across groups. `total`
  counts groups in search and lines in detail. Merchant totals exclude unassigned purchases.
- Prices use CLP after product offers and before any receipt discount. `change` compares the
  latest purchase with the last one on an earlier day, using exact quantities. A null price or
  change is unavailable. Never infer missing quantities or current offers. See
  [product history](../../../docs/grocery-lines.md#product-history) for matching and rounding.

### `create_expense`

- Scope: `expenses:write`
- Annotation: not read-only, non-destructive, idempotent
- Input: every existing creation field; `participantIds` as share recipients; equal/custom/open split inputs; explicit allocations; initially paid participants; optional `sendEmailNotifications` (defaults to `true`); optional `receipt`; required `idempotencyKey`. An active payer may be outside equal/custom recipients; open requires a payer share.
- Output: created/original expense, `replayed`, notification status, and optional receipt warning.
- Email goes only to active participants in the split whose current address is verified. A new or
  changed address receives no expense details until its owner verifies it.
- Each person in `initialPaidParticipantIds` records a new transfer to the payer. Leave any already
  recorded payment off the list so the debtor can apply that transfer to the pending share.
- File metadata: `_meta["openai/fileParams"]` declares a concrete `receipt` object with required `download_url` and `file_id`, optional `mime_type` and `file_name`. `receiptInline` supports base64 separately.
- Retrying with the same financial input and key can recover a missing receipt; it never overwrites an existing receipt or creates another expense. The expense response includes committed receipt metadata.

An unanswered expense or payment write returns `TEMPORARILY_UNAVAILABLE` and may still commit.
Retry `create_expense` with the same key and the same data. For changes to an existing record,
check the current expense, payment and receipt before deciding whether to retry.

If an upload times out, the file may still be saved. For `create_expense`, the expense is
already recorded and the response includes a warning. For `attach_expense_receipt` and
`mark_my_payment_paid_with_proof`, an unanswered write returns `TEMPORARILY_UNAVAILABLE`.
Check the expense, payment and file in Depto before replacing anything. To retry
`record_reimbursement`, send the original data and idempotency key.

An individual proof is tied to the share, creditor, amount, balance, payment status and previous
file seen before the upload. If any of these change, `PAYMENT_CHANGED` requires a new review.
The web proof endpoint also checks the optional `x-payment-review` sent by the editor and
returns `PAYMENT_PROOF_UNCONFIRMED` if storage cannot confirm the result.

### Payment currency

Expense edit previews, updates, deletions, and individual status, proof, and open-share changes
require a CLP expense. An edit never converts the recorded currency, even when only the name changes. Bulk reviews,
bulk payments, and `record_reimbursement` require all pending balances between the two
participants to be in CLP, in both directions, even with an explicit `expenseIds` selection.
Otherwise the tool returns `UNSUPPORTED_CURRENCY` without a preview or changes. Ask the
installation administrator to review the currency. Previously recorded bulk payments and
exact reimbursements still replay with their original confirmation or idempotency key.

If a new payment returns `REDIRECT_REVIEW_REQUIRED`, the caller already has an approved
payment to review in **Simplificar deudas**. Ask them to confirm what happened there
before recording anything else for either recipient. Never submit a second payment to
get around this review. Retrying a confirmed request with the original inputs, proof and
key still recovers its first result.

### `set_my_payment_status`

- Scope: `reimbursements:write`
- Annotation: not read-only, potentially destructive when reverting, idempotent
- Input: `expenseId`, `status: paid|pending`, and the [reviewed share](#reviewed-shares). Reopening a payment while expecting a positive amount returns `SHARE_CHANGED`, because a paid share owes zero.
- Output: resolved caller share and updated state. Pending releases the payment from the expense. The transfer and its proof stay in the expense's history, and the released money lowers no debt. Marking the same amount paid again reuses fully available funds only when reopening was the last release. A simultaneous or later manual release, correction or void prevents automatic reuse. So does editing an open share's amount after reopening it, even if the amount is changed back.

#### Reviewed shares

Read the caller's share in `get_expense`. Send its `id` as `shareId`, its `remainingMinor` as
`expectedRemainingMinor`, and its `paymentReview` unchanged. Show the recipient and the effect
of changing status. `paymentEffect.kind` identifies a new payment (`record`), reusing previously
recorded money (`reuse`), or freeing money from the expense (`release`). `amountMinor` is the
amount this action affects. Attaching a proof to an already paid share changes only its proof.

Older clients can omit the three inputs on an unchanged debt. Require a fresh `shareId` after
the caller's share was replaced, even if it had no payments. After a partial payment or an edit
to an open amount, send the current review or the explicit remaining amount. A status retry with
the same share ID and the requested status already in effect leaves that payment untouched.
After any proof attachment or release, a correction documented before migration `0030`, or
when recording a new payment with unapplied money available, `paymentEffect.requiresReview`
is true and the current `paymentReview` is required. A matching
share ID and balance alone cannot identify a corrected payment. A changed expense description
alone does not invalidate a review.

After `SHARE_CHANGED` or `PAYMENT_CHANGED`, read the expense again and ask for confirmation
before sending the new values. The former covers an outdated review on arrival. The latter
can occur while acquiring a file. The write checks the share, payment, proof and availability
of reusable money in the same transaction. Reading the updated review requires `expenses:read`.
A connection with only `reimbursements:write` cannot recover from this error alone.

### `mark_my_payment_paid_with_proof`

- Scope: `reimbursements:write`
- Annotation: not read-only, replaces the proof the share shows, not idempotent (each upload creates new metadata). Replaced proofs are kept.
- Input: `expenseId`, exactly one of `proof` or `proofInline`, and the [reviewed share](#reviewed-shares). Send zero as `expectedRemainingMinor` to replace the proof of a share already paid. Without it, the amount owed when the call starts is used. The share must still owe exactly that when the proof is saved. A share reopened during the upload is not paid again, and one paid during the upload keeps its own proof.
- After an uncertain result, read the expense before retrying. If the first call succeeded, the share is paid and a retry with the earlier positive amount returns `SHARE_CHANGED`.
- Output: resolved share, paid state, and safe proof metadata.
- File metadata: `_meta["openai/fileParams"]` declares the proof descriptor fields.

### `update_my_open_share_amount`

- Scope: `reimbursements:write`
- Annotation: not read-only, non-destructive, idempotent
- Input: `expenseId`, non-negative integer `amountMinor`
- Output: updated caller pending share and recalculated payer remainder.

### `preview_pay_all_my_debt`

- Scope: `expenses:read`
- Annotation: read-only, non-destructive, idempotent
- Input: `paidToParticipantId`
- Output: `{household, preview}`. The preview contains `paidToParticipant`, `expenseCount`, `totalAmountMinor`, every `obligation` (`expenseId`, `shareId`, `name`, `expenseDate`, `remainingMinor`, `expenseVersion`), and `confirmationToken`. The token is `null` when the caller owes that person nothing. The separate `amountDueToMeMinor` shows debt in the opposite direction and never reduces the amount to record.
- Show the household, recipient, total, and expenses to the user before paying.

### `pay_all_my_debt`

- Scope: `reimbursements:write`
- Annotation: not read-only, non-destructive, idempotent
- Input: `paidToParticipantId`, `confirmationToken` from the approved preview, and at most one of `proof` or `proofInline`.
- For a new payment when the preview includes `unapplied`, show the unused money and ask if the user made another transfer. Send `confirmedSeparateTransfer: true` only after confirmation. Otherwise the tool returns `CONFIRMATION_REQUIRED` without saving the payment or proof. Recorded retries still work with just the original recipient and token.
- Output: `{payment, replayed}`. It marks exactly the previewed shares as paid and does not transfer money.
- Before attaching a proof, tell the payer that everyone in the household can read it on each covered expense. It stays visible in the payment history when a share reopens or its proof is replaced. A file attached directly to a transfer is visible only to the payer and recipient.
- The payment compares the household, both people, every share, its remaining amount, and its expense version with the live debt in the same transaction that records it. An edit, partial or full payment, deletion, or new obligation rejects the whole payment with `BULK_PAYMENT_CHANGED`, even when the total is unchanged. Nothing is paid and no proof is kept.
- `BULK_PAYMENT_CHANGED` includes the consented `household` and a refreshed `preview` when the connection also has `expenses:read`. Show them and ask the user to confirm again before sending the new token.
- Retry an uncertain result with the same token. A recorded payment returns `replayed: true` and no new debt is paid. `proofAttached` describes the original submission. A retry neither attaches nor replaces a proof. This holds even after every share in the payment was reopened: `unappliedMinor` says how much of it no longer pays anything. A payment made before migration `0030` is found if any of its shares was still paid when that migration was applied.
- `amountPaidMinor` and `paidExpenseCount` are always what was confirmed. `recordedMinor` is what Depto can account for, divided into `appliedMinor`, `heldMinor` (kept by deleted expenses), and `unappliedMinor` unless the payment was voided. `evidence: reconstructed_unverified` means an older payment is only partly known. Report both amounts and do not guess what happened to the difference.

## Additional tools

| Tool                     | Scope            | Input / behavior                                                                                                                                                                                                                                                 |
| ------------------------ | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `update_expense`         | `expenses:write` | `expenseId`, expense fields, `resetPaidReimbursements=false`. Financially recalculating an existing open split requires an administrator's web session. Explicitly confirm any released amounts. Their transfers and proofs remain in the ledger.                |
| `delete_expense`         | `expenses:write` | `expenseId`; soft-deletes the expense and removes it from balances.                                                                                                                                                                                              |
| `attach_expense_receipt` | `expenses:write` | `expenseId`, exactly one of `receipt`/`receiptInline`; replaces an existing receipt.                                                                                                                                                                             |
| `remove_expense_receipt` | `expenses:write` | `expenseId`; detaches the receipt with best-effort object cleanup.                                                                                                                                                                                               |
| `read_expense_file`      | `expenses:read`  | `expenseId`, `kind` (`receipt`, `payment_proof`, or `reimbursement_proof`), `shareId` or `proofId` for a payment proof, `reimbursementId` for a transfer's; returns private image content or embedded PDF resource plus safe metadata, never public object URLs. |
| `get_my_debt_breakdown`  | `expenses:read`  | `counterpartyId`, `direction` (`due_to_caller` or `owed_by_caller`), page/pageSize; caller-bound debt details (with `shareId`) and totals.                                                                                                                       |
| `get_expense_report`     | `expenses:read`  | Required inclusive `dateFrom`/`dateTo`, optional `kind`/`payer`; household spending grouped by category/payer in integer CLP.                                                                                                                                    |

Expense edits/deletions and receipt replacement/removal declare destructive behavior. File reads, debt details and reports are read-only. File replacement declares non-idempotence because each upload creates new metadata. Access follows the existing household visibility rules.

## Spending insights

The [spending-insights specification](../../003-mcp-spending-insights/spec.md) adds three
tools. All three require `expenses:read` and are read-only,
non-destructive, and idempotent. Inputs use inclusive `YYYY-MM-DD` **expense dates**,
with ordered ranges spanning at most 60 calendar months. All three include only active CLP
expenses. Personal reimbursement amounts reflect money currently applied to those expenses.
Released payments do not count until they are applied again. Unsafe integer aggregates
return a business error.

Resolve relative dates using the user's timezone. Specify whether a comparison uses complete
calendar months or month-to-date. Every period reports `dateFrom`, `dateTo`, `dayCount`, and
`coversFullMonths`. This last field describes calendar coverage, not whether every bill has
been entered. Empty results indicate no recorded expenses; they do not prove no spending occurred.

### `get_expense_comparison`

- Input: `period: {dateFrom, dateTo}`, `baseline: {dateFrom, dateTo}`, optional `kind` and
  `payer` IDs from `get_expense_reference_data`. Both filters apply to both periods.
- Output: `{household, comparison}`. The comparison contains `currency`, echoed `filters`, both periods with
  `totalAmountMinor` and `expenseCount`, `sameDayCount`, and `change: {amountMinor, percent}`.
- `amountMinor` is period minus baseline. `percent` is that difference divided by the baseline
  times 100, rounded to two decimal places, or **null whenever the baseline is zero**.
- `categories` includes categories appearing in either period, with `kindId`, `kindName`,
  `periodAmountMinor`, `baselineAmountMinor`, and `change`. Ordered by absolute peso change,
  with category ID as tie-breaker. Category changes reconcile to the overall change.
- Periods may have unequal lengths or overlap; dates and day counts are never silently changed.
  Use `list_expenses` with the returned dates, payer filter, and category ID to inspect the
  exact expenses behind a contribution; follow pagination for the complete list.

Example: «¿Cómo variaron los gastos comunes en septiembre respecto a agosto?»

```json
{
	"period": { "dateFrom": "2026-09-01", "dateTo": "2026-09-30" },
	"baseline": { "dateFrom": "2026-08-01", "dateTo": "2026-08-31" },
	"kind": "kind-common-expenses"
}
```

### `get_expense_trends`

- Input: `dateFrom`, `dateTo`, optional `kind` and `payer`.
- Output: `{household, trends}`. Trends include period metadata, `currency`, `filters`, `totalAmountMinor`,
  `expenseCount`, and chronological `months`.
- Each month contains `month` (`YYYY-MM`), period metadata, totals/counts, and `categories`
  (`kindId`, `kindName`, `amountMinor`, `expenseCount`). Boundary months are clipped to the
  requested dates; empty months have zero totals and an empty category array.

Example: «Muéstrame la evolución de los gastos comunes de abril a septiembre»

```json
{ "dateFrom": "2026-04-01", "dateTo": "2026-09-30", "kind": "kind-common-expenses" }
```

### `get_my_spending_report`

- Refresh cached tool definitions after installing the support for agreements in `0032`.
  During rollback an earlier Worker can omit both offset fields from the report and its
  categories. Refresh the connection before interpreting missing values.
- Input: `dateFrom`, `dateTo`, optional `kind`. Report identity always comes from the OAuth
  actor, never from a supplied participant ID.
- Output: `{household, report}`. The report includes period metadata, `participantId`, `currency`, `filters`, totals,
  `expenseCount`, and `categories` containing the same totals/counts by category.
- `allocatedAmountMinor`: all of the caller's current shares, including settled and unpaid.
- `paidUpfrontAmountMinor`: full expenses initially paid by the caller, including expenses
  where the payer has no allocated share. Each expense is counted once.
- `reimbursedAmountMinor` and `receivedReimbursementsAmountMinor` count money currently
  applied to the caller's debts and receivables, including partial payments. For an
  agreed payment from A to C through B, A sees the payment against the first purchase,
  C sees the receipt against the last purchase, and B sees only the two offsets. The
  date and category of those purchases can differ.
- `offsetToPayAmountMinor` and `offsetToReceiveAmountMinor` count how much active agreements
  reduced what the caller owed and was owed without moving money. The two amounts may differ
  within a category or date range. Undoing an agreement removes its effects from the
  affected purchases. A payment left unapplied is still in transfer history.
- `pendingToPayAmountMinor` / `pendingToReceiveAmountMinor`: currently pending shares in
  those directions. Zero-value shares do not add debt.
- `expenseCount`: expenses with a caller share or paid upfront by the caller, counted once.
- `dateBasis: "expense_date"` and `reimbursementBasis: "current_status"`: a September expense
  reimbursed in October appears as paid in September's report. This is not cash flow during
  September or a reconstruction of balances as of September 30. Open splits use current
  allocations, which may still change.

Example: «¿Cuánto me correspondió pagar en septiembre y cuánto sigo debiendo?»

```json
{ "dateFrom": "2026-09-01", "dateTo": "2026-09-30" }
```

## Expense drafts

A [draft](../../../docs/expense-drafts.md) is an unfinished expense. It never changes balances or
reports. These tools call the same services as the web app, so access, versions, allocation,
duplicate checks and publication behave the same. The household always comes from the connection, and
no tool accepts one.

| Tool                    | Scopes                                          | Input                                                                                        |
| ----------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `list_split_presets`    | `expenses:read`                                 | Optional `amountMinor`, `kindId`, `merchantName`, `expenseDate`, `name`, payer and `ruleKey` |
| `list_expense_drafts`   | `drafts:read`                                   | `page?`, `pageSize?`                                                                         |
| `get_expense_draft`     | `drafts:read`                                   | `draftId`                                                                                    |
| `create_expense_draft`  | `drafts:read`, `drafts:write`                   | `content`, `idempotencyKey`, optional `receipt` or `receiptInline`                           |
| `update_expense_draft`  | `drafts:read`, `drafts:write`                   | `draftId`, `version` and one kind of change                                                  |
| `discard_expense_draft` | `drafts:read`, `drafts:write`                   | `draftId`, `version`                                                                         |
| `publish_expense_draft` | `drafts:read`, `drafts:write`, `expenses:write` | `draftId`, `version`, `acknowledgedDuplicates?`                                              |

A tool requires every scope listed. Writing needs `drafts:read` because each write returns the draft.
When one is missing, request the whole list in the [challenge](#common-result).

### Content and result

`content` holds the [draft fields](../../../docs/expense-drafts.md#content). It may be incomplete, and
only the fields sent are replaced. `itemization` replaces the whole list of lines, so keep the `id` of
each existing line. A line can carry its own discount (`originalAmountMinor`, `lineDiscountMinor`), be
a charge (`type: "charge"`), name its own `participantIds`, or describe its
[`product`](../../../docs/grocery-lines.md). Omitting `product` keeps the stored one, and `null`
removes it. When replacing the product on an existing line, send the new details or `null`
so the old barcode and measurements do not follow the new product.

Creating, reading and updating return:

- `household` and `draft`, with its `version`, `content`, people, receipt metadata and `reviewUrl`.
- `draft.canDiscard` is true only for an open draft that both the connected person and the current
  token can discard. A read-only connection always receives false.
- `review`: the exact shares that publishing would record, or the `issues` that prevent it. It is
  `null` for a closed draft.
- `possibleDuplicates`: similar expenses, when the draft is ready and the connection has
  `expenses:read`. Reading them here does not acknowledge them.

`reviewUrl` opens the draft in Depto. The link asks the person to sign in, selects the draft's
household, and grants no access by itself. After publication it opens the expense.

### Creating and changing

- A new draft is always private. Repeat an uncertain creation with the same `idempotencyKey` and
  `content` to get the same draft with `replayed: true`. The same key with other content returns
  `IDEMPOTENCY_CONFLICT` with the existing draft.
- Creating with a receipt stores the draft first. The answer always carries the current draft, even
  when the same request was sent twice at once. An open draft carries a `warning` if the receipt
  is missing, different, or could not be verified. A retry can compare inline bytes with the saved
  object. It never downloads a remote descriptor again after the draft changes. Show the warning
  and inspect the saved receipt before publishing. Repeating the same call attaches the file only
  while nobody has changed the draft. After that, use `update_expense_draft`.
- `update_expense_draft` accepts one kind of change per call: `content` and/or `visibility`, a new
  receipt, or `removeReceipt: true`.
- Only the creator can change `visibility`. `household` lets every member see, edit and publish the
  draft. Share it only when the user asks.
- For a manual split, supply at most one amount per person in `shareAllocations`. Omit a person
  whose amount is unknown. An explicit zero means they pay nothing.
- Only the creator can discard a draft, or also an admin once it is shared. This erases its content
  and its receipt.
- Every change names the `version` the user was looking at. If it is no longer current, nothing
  changes and `DRAFT_VERSION_CONFLICT` returns the current `draft`.
- After a lost answer or `TEMPORARILY_UNAVAILABLE`, repeat the same call with the same `version`. If
  the first attempt was stored, the repetition returns `DRAFT_VERSION_CONFLICT`. Compare the fields
  of the returned draft with what was sent. If it already holds the change, continue from its
  `version` without sending it again. Otherwise review it with the user.
- For a receipt upload, matching names, types and sizes cannot confirm which file was saved.
  Ask the user to inspect the attachment at `draft.reviewUrl` before replacing it or publishing.
  A stale update leaves the current file alone and does not fetch a remote descriptor again.
- `initialPaidParticipantIds` says who already paid their part to the payer. Publishing creates
  a new transfer for each mark. Omit payments already recorded and apply them after publication.
  When the draft has
  receipt lines before or after the change, and the change moves a marked part or the payer, send the
  list again. Otherwise `PAYMENT_CONFIRMATION_REQUIRED` names each person in `issues` and nothing
  changes. Ask the user, then repeat the call with everyone who has paid, including those whose part
  stays the same, or `[]`.

### Publishing

Publication records exactly the reviewed version, once. Concurrent calls and retries with the same
version return the same `expenseId`, with `replayed: true` for all but the first. `expense` is included
only with `expenses:read`. Emails follow the draft's `sendEmailNotifications`, which defaults to true.
Only verified current addresses qualify, just as for direct creation. Delivery is best effort.
If the write succeeds but its response is lost, a replay can recover the
purchase without sending email. Replays never trigger a second notification.

A draft that looks like an expense already recorded returns `POSSIBLE_DUPLICATE` and stays open. With
`expenses:read` the answer lists the `duplicates`. Show them to the user. If it is another purchase,
publish again with `acknowledgedDuplicates` containing the `expenseId`, `reason` and `version` from
each confirmed match. New matches, changes to the expense or a different matching reason stop
publication again. Without `expenses:read` the answer gives no details of the other expenses,
only `reviewUrl` and a challenge for that scope.

### Errors

| Code                            | Extra field                | Meaning                                                                  |
| ------------------------------- | -------------------------- | ------------------------------------------------------------------------ |
| `DRAFT_NOT_FOUND`               |                            | Missing, private to someone else, or from another household              |
| `DRAFT_VERSION_CONFLICT`        | `draft`                    | Someone changed it. Review the attached draft first                      |
| `DRAFT_ALREADY_PUBLISHED`       | `expenseId`                | Already recorded from another version                                    |
| `DRAFT_DISCARDED`               |                            | Discarded                                                                |
| `IDEMPOTENCY_CONFLICT`          | `draft`                    | The key already created a draft with other content                       |
| `PAYMENT_CONFIRMATION_REQUIRED` | `draft`, `issues`          | The change moves a part marked as paid. Confirm or clear it              |
| `POSSIBLE_DUPLICATE`            | `duplicates?`, `reviewUrl` | Similar expenses nobody has reviewed                                     |
| `FORBIDDEN`                     |                            | Only the creator, or an admin for a shared draft, can do it              |
| `VALIDATION_ERROR`              | `issues`                   | Invalid content, or not ready to publish                                 |
| `INVALID_FILE`                  |                            | The receipt is not a readable JPG, PNG, WebP or PDF                      |
| `TEMPORARILY_UNAVAILABLE`       |                            | Storage failed and the change may have been stored. Repeat the same call |

### `list_split_presets`

Returns the household's [saved splits](../../../docs/split-presets.md). With `amountMinor`, each one
includes an `allocation` with exact peso shares, or an `allocationError`. `available: false` marks a
split that names someone who left. `suggestion` gives the split that fits the purchase and the reason,
or `null`. Nothing is applied until the shares are sent.

The member names are display labels. They distinguish people with the same name and identify
former members. Match people by `participantId` when copying a split or confirming who paid.

To use a split, ask for the same `amountMinor` as the expense and copy the three fields of its
`allocation` together, into a draft's `content` or the input of `create_expense`:

- `participantIds`: who shares it.
- `splitMode`: always `custom`.
- `shareAllocations`: the list of `{ participantId, shareAmountMinor }`. It is this list, not the
  whole `allocation` object.

Receipt lines decide the split themselves, so a draft that has them also needs `itemization: null`.
If the total changes later, ask for the allocation again.

### Example

«Guarda esta boleta como borrador y divídela entre todos»

```json
{
	"idempotencyKey": "boleta-18442",
	"content": {
		"name": "Compra semanal",
		"amountMinor": 11500,
		"expenseDate": "2026-09-12",
		"kindId": "kind-supermarket",
		"paidByParticipantId": "participant-ana",
		"participantIds": ["participant-ana", "participant-bruno"],
		"itemization": {
			"discountMinor": 500,
			"items": [
				{
					"label": "Café en oferta",
					"originalAmountMinor": 6000,
					"lineDiscountMinor": 1000,
					"netAmountMinor": 5000
				},
				{
					"label": "Té",
					"netAmountMinor": 4000,
					"participantIds": ["participant-bruno"]
				},
				{ "label": "Despacho", "netAmountMinor": 3000, "type": "charge" }
			]
		}
	}
}
```

Category and people IDs come from `get_expense_reference_data`. Show `review.shares`,
`possibleDuplicates` and `reviewUrl`. Once the user approves, call
`publish_expense_draft` with the `version` they saw.

### Limits

- The tools return receipt metadata, not the file. Open a draft's receipt through `reviewUrl`. After
  publication, `read_expense_file` returns it.
- `POSSIBLE_DUPLICATE` tells a connection without `expenses:read` that a similar expense exists, but
  nothing else about it.

## Files

Generic clients send `{ "base64": "...", "mimeType": "...", "filename": "..." }` in the separate `receiptInline` or `proofInline` parameter. ChatGPT descriptors use `{ "download_url": "https://...", "file_id": "...", "mime_type": "...", "file_name": "..." }`; the last two fields are optional and `filename` remains an optional compatibility alias. Missing names get a safe MIME-derived name. Receipts allow JPEG/PNG/WebP/PDF; proofs allow JPEG/PNG/WebP; decoded/downloaded size is at most 10,485,760 bytes. MIME signatures are checked before storage. Downloads have a 20-second total deadline and a trusted-host allowlist, private/reserved-IP checks and at most three validated redirects. `MCP_FILE_ALLOWED_HOSTS` replaces the default `oaiusercontent.com` allowlist; include that zone when adding trusted file providers for other clients. Client schemas must be refreshed after upgrading from the original file union.

Reference: [OpenAI file descriptors and tool metadata](https://developers.openai.com/plugins/reference), [OAuth challenges](https://developers.openai.com/plugins/build/auth).

## Gastos con líneas de recibo

`preview_expense_split` recibe `amountMinor`, los `participantIds` predeterminados e
`itemization: { items, discountMinor? }`. Cada línea tiene `label`, `netAmountMinor` después de
descuentos propios y, opcionalmente, `id` y `participantIds` para sustituir los predeterminados.
El resultado debe sumar exactamente el total del recibo.

Hay tres datos opcionales más por línea:

- **Descuento propio.** `originalAmountMinor` es el precio impreso y `lineDiscountMinor` su
  descuento. Van juntos, y el primero menos el segundo debe dar `netAmountMinor`. Sin descuento se
  omiten los dos.
- **Cargo.** `type: "charge"` marca despacho, propina u otro cargo. Se reparte como cualquier línea,
  pero no recibe descuento global. Si un cargo tiene rebaja, va como su descuento propio.
- **Detalles del producto.** `product` guarda lo que dice la boleta: `name`, `brand`, `gtin`,
  `merchantCode`, `quantityMilli` con `quantityUnit`, `packageSizeMilli` con `packageSizeUnit`,
  `packageCount` y `unitPriceMinor`. Las cantidades van en milésimas de su unidad: 2 unidades son
  `2000` y 0,345 kg son `345`. No cambia importes ni partes, y un cargo no lo admite. No calcules ni
  supongas datos: omite los que no aparecen. Al editar una línea guardada, omitir `product` conserva
  el que tenía y `null` lo quita. En `itemEdits` pasa lo mismo con cada campo.
  [Unidades y reglas para comparar precios](../../../docs/grocery-lines.md).

`discountMinor` es el descuento global del recibo. Se prorratea solo entre los productos, según su
importe neto, mediante restos mayores, y los empates se resuelven por orden de línea. No puede
superar la suma de los productos. Cada línea se reparte después en pesos enteros. Los pesos que
sobran van a quien lleva menos acumulado en el recibo y, si hay empate, por ID ascendente.

Las líneas guardadas antes de estos campos conservan su forma: solo el importe neto, sin `type`.

`create_expense` y `update_expense` aceptan la misma división y guardan sus partes como montos
personalizados. `get_expense` devuelve los IDs persistentes, el descuento asignado y el importe
final por línea. Conserva el ID al editar una línea existente. Las compras anteriores mantienen
su división original.

`preview_expense_update` y `update_expense` reciben el ID del gasto y los campos que cambian.
`itemEdits: [{ id, participantIds }]` modifica solo esa línea. Usa `participantIds: null` en una
línea para restablecer los participantes predeterminados. La previsualización devuelve la
versión, las partes antes y después y los pagos o comprobantes afectados. Explica la deuda
actual (`remainingBeforeMinor`), la que quedará (`remainingAfterMinor`) y cuánto del dinero
ya registrado dejará de aplicarse al gasto (`releasedMinor`). Envía esa versión en
`expectedVersion` al aplicar la edición. Si cambió el gasto, un pago o un comprobante, vuelve a
previsualizar. Las partes cuyo importe y beneficiario se conservan mantienen su ID y su pago.
Cuando una parte cambia y se libera dinero, la transferencia queda registrada. Ese dinero no cubre
otra deuda hasta que vuelva a aplicarse. No registres de nuevo la misma transferencia.

`create_expense`, `get_expense` y `update_expense` admiten `merchantName`, `merchantRut`,
`receiptType` y `folio`. `find_duplicate_expenses` busca coincidencias activas por identidad
fiscal normalizada, por comercio/fecha/total o solo por fecha/total. Devuelve el motivo, el ID, la
moneda y la versión para revisar cada candidato. El total se busca en CLP: el mismo número en otra
moneda no coincide, pero una identidad fiscal exacta sí, en cualquier moneda. Los candidatos débiles requieren comprobación humana. Un gasto que no
registra comercio no se descarta: si su nombre no coincide, aparece como coincidencia de
fecha/total.

`search_expense_items` busca texto literal en etiquetas de líneas guardadas. Admite filtros por
fecha, comercio y participante, y paginación. Devuelve el ID del gasto y de la línea, sus
importes antes y después del descuento global, los detalles del producto y las partes individuales.
Los detalles no entran en la búsqueda. Usa `get_expense`
para abrir el gasto y `read_expense_file` para ver el archivo si existe.

`record_reimbursement` registra un importe exacto entre el usuario conectado y otro participante.
Si queda dinero sin aplicar, confirma que el usuario hizo otra transferencia y envía el monto
ya revisado en `confirmedUnappliedMinor`. Si cambia, vuelve a consultar y pide confirmación.
Con `expenseIds` asigna en el orden indicado. Sin selección usa primero los gastos más antiguos.
Rechaza la operación completa si excede el saldo elegible. Devuelve lo aplicado y lo pendiente por
parte, además del saldo total con esa persona al registrar el pago. Repite la misma clave en
reintentos. La confirmación conserva el reparto original, incluso si se reabrió una parte o se
aplicó el dinero a otro gasto. `get_expense` devuelve las transferencias aplicadas, con el ID para `read_expense_file`
de tipo `reimbursement_proof`. Los saldos y los informes reconocen pagos parciales. `paidAt` es el
momento en que se registró el pago, y `paidOn`, el día en que se movió el dinero si el usuario lo
indicó. [El registro de transferencias](../../../docs/transfer-ledger.md) explica la diferencia
entre liberar y anular un pago.

`get_expense_history` muestra eventos del gasto, sus participantes, líneas, comprobantes de
pago y transferencias en orden descendente. Cada evento incluye actor, hora y valores anteriores
y nuevos. Funciona también después de la eliminación lógica. Usa `nextBeforeEventId` como
`beforeEventId` para continuar. En gastos anteriores a la migración solo se conoce el creador y
la fecha de creación hasta que se registren nuevos cambios.

`list_expenses` con `state: "deleted"` localiza gastos eliminados y su fecha de eliminación.
`restore_expense` acepta un ID y `previewOnly` opcional. Devuelve el total que vuelve a los
gastos activos y cada deuda pendiente que se reincorpora al saldo. `inactiveParticipantIds` lista
al pagador o deudores desactivados cuyas deudas vuelven a contar. Un segundo intento sobre un
gasto activo tiene impacto cero. Los pagos, comprobantes, líneas e historial permanecen en el gasto.
Si un gasto eliminado se registró en otra moneda, tanto la vista previa como la restauración
devuelven `UNSUPPORTED_CURRENCY`. El historial se puede consultar y el gasto sigue eliminado.
`state` solo existe en MCP. La API REST y la lista principal de la web muestran únicamente gastos
activos. La web lista los eliminados en **Gastos eliminados** y, a diferencia de `restore_expense`,
exige la versión revisada y comprueba quiénes ya no participan en la casa. Si cambia el gasto o
ese grupo de personas, la web pide otra revisión, incluso si ya pagaron su parte.

`configure_expense_expectation` crea o reemplaza una regla con un ID estable, nombre, mes inicial
y uno o más criterios de coincidencia. `intervalMonths` indica cada cuántos meses se espera.
Por ejemplo, una regla bimestral iniciada en `2026-01` vence en enero, marzo y mayo. Un día 31
se ajusta al último día de meses más cortos. El importe previsto es orientativo.

`list_expected_expenses` recibe, por ejemplo, `month: "2026-03"`. Devuelve cada regla vigente
y hasta diez IDs de gastos candidatos. Distingue una coincidencia única de varias compras o
reglas superpuestas. Las reglas se guardan separadas del libro de gastos y nunca crean compras.
