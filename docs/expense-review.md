# Expense reviews

Depto shows what a write would do before it happens in three cases: a purchase that looks already
recorded, a correction that moves money, and a deletion. A review never writes. The write that
follows names what was reviewed, and D1 refuses it when that is no longer true.

## Similar expenses

`findDuplicateExpenses` in `src/lib/db/duplicate-expenses.ts` finds the matches. MCP uses the same
query through `find_duplicate_expenses`. Only facts that both expenses record are compared, so a
missing folio never counts as a difference.

| Confidence | When                                                        |
| ---------- | ----------------------------------------------------------- |
| High       | Same RUT, document type, and folio                          |
| Medium     | Same day and total, plus the same merchant, RUT, or name    |
| Low        | Same day and total, and nothing known that tells them apart |

Two receipts with different folios, or two expenses that name different merchants, are not reported.

- **Where it runs.** Publishing a draft always checks. `POST /api/expenses` checks when the request
  carries `idempotencyKey` or `acknowledgedDuplicateIds`, as the browser form does. Clients that send
  neither keep the earlier behavior. `create_expense` in MCP does not change.
- **Deliberate repeats.** The answer is `409 POSSIBLE_DUPLICATE` with the matches. The client repeats
  the request with the reviewed IDs in `acknowledgedDuplicateIds`. A match that was not on that list
  stops the write again.
- **Concurrency.** The check is a statement inside the transaction that creates the expense. When two
  people record the same purchase at once, the second one sees the first.
- **Retries.** The idempotency record is read before anything else, so a retry gets its own expense
  back instead of finding it as a duplicate. The form keeps its key and its reviewed IDs while the
  content stays the same, and starts over after any edit.

## Corrections

`POST /api/expenses/:id/review` with `{ action: "correct", changes }` returns the reviewed `version`,
the facts before and after, the affected `people`, and the `input` to save. The client sends that
`input` to `PATCH /api/expenses/:id` with `expectedVersion`.

- **Only what changed.** `changes.details` holds the descriptive fields the person edited.
  `changes.division` holds the total, payer, people, and split, always together. The server applies
  them to the current expense, so saving a new name never restores an old total.
- **Same engine.** `previewExpenseUpdate` computes the shares and reversed payments. It is the plan
  `updateExpense` executes and the one MCP previews.
- **Net balance.** What a person is owed minus what they owe, over every active expense of the
  household. Former members are included.
- **When it asks.** The form opens the review when shares, balances, payments, the total, the payer, or
  the split change, and whenever the expense changed since the page was opened. Other edits save
  directly, still against the version on screen.
- **Stale reviews.** Recording a payment changes the version. If the write answers
  `409 VERSION_CONFLICT`, the client requests a new review, shows what changed, and asks again.
- **Permissions.** Any member can correct an expense. Only an admin, in the app, can recalculate an
  open one. Someone who left keeps their part, but cannot be added to an expense.

## Deletions

`{ action: "delete" }` returns the version and the affected people. `DELETE /api/expenses/:id?version=`
deletes only that version. Repeating it after it went through answers `204` again. Without `version`
the route works as before. Payments, receipts, and history stay stored, and payments stop counting.

Both review actions require a browser session.

## Building on reviews

- A form calls `useCorrectionReview(expense).submit(input)` with a complete `ExpenseInput` and renders
  `CorrectionDialog`. Send `itemization` only when the receipt lines changed.
- Any screen that creates a purchase uses `useDuplicateReview` and `DuplicateDialog`.
- A new server entry point calls `createReviewedExpenseForActor`.
