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
Totals are compared in CLP. The same number in another currency is not the same total, but an exact
fiscal match is reported in any currency. Each match says its `currency`.

- **Where it runs.** Publishing a draft always checks, in the app and through MCP. `POST /api/expenses` checks when the request
  carries `idempotencyKey` or `acknowledgedDuplicates`, as the browser form does. Clients that send
  neither keep the earlier behavior. `create_expense` in MCP does not change.
- **Deliberate repeats.** The answer is `409 POSSIBLE_DUPLICATE` with the matches. The client repeats
  the request with what the person reviewed in `acknowledgedDuplicates`: the `expenseId`, `version`,
  and `reason` of each match. The write stops again for a match that is not on that list, that was
  edited since, or that now matches for another reason, such as the same folio.
- **Concurrency.** The check is a statement inside the transaction that creates the expense. When two
  people record the same purchase at once, the second one sees the first.
- **Retries.** The idempotency record is read before anything else, so a retry gets its own expense
  back instead of finding it as a duplicate. The form keeps its key and its reviewed matches while
  the content stays the same, and starts over after any edit. If the read after a commit fails,
  the server looks up that key again. Only a rejected amount check can start duplicate discovery.
  After an unconfirmed save, retry without editing. A retry of a purchase that was subsequently
  deleted returns `409 EXPENSE_DELETED` and leaves it deleted. A published draft keeps its
  original result with a null expense in this case. Its review page explains the deletion.
- **People.** The review uses household namesake numbers and labels former members. It names the
  person who recorded the purchase separately when their participant ID differs from the payer’s.
  When someone leaves during creation, the refusal identifies the people to review. An
  `unavailable` object carries the affected recipient IDs and payer ID when known. The form
  uses its own labels for those IDs so a departure cannot renumber the people in the message.
  A failed read alone cannot establish that the purchase was rejected.

## Corrections

`POST /api/expenses/:id/review` with `{ action: "correct", changes, openedVersion }` returns the
reviewed `version`, the facts before and after, the affected `people`, the stored `attachment`, and
the `input` to save. The client sends that `input` to `PATCH /api/expenses/:id` with
`expectedVersion`.

- **Only what changed.** `changes.details` holds the descriptive fields the person edited.
  `changes.division` holds the total, payer, people, and split, always together. The server applies
  them to the current expense, so saving a new name never restores an old total.
- **Receipt lines.** `division.opened` is the receipt as the person opened it. When the expense
  changed since `openedVersion`, only the lines, discount, people, and payer they edited replace the
  stored ones. Lines are matched by ID. The total becomes the sum of the result. Swapping
  products at the same price still requires review. Repeated names use the editor's separate
  product and charge numbers. The review distinguishes additions and removals and shows both
  positions for a changed line that moved. A line using the default group names its members.
- **Competing edits.** Where both people changed the same thing, the review lists it under "Cambios
  que reemplazas" and the button says "Guardar mi versión". Names, prices, offers, charges, and the
  people of each line are compared, even when every total stays the same. Assignments are
  compared by ID. Namesakes keep the editor's numbers throughout the review. Repeated
  products and charges show their local positions when merging moves them.
- **Corrections that no longer fit.** When the expense changed since `openedVersion` and the
  correction is refused, the answer is `409 VERSION_CONFLICT` with the stored expense in `before`.
  The dialog links to it and offers to load it. Without `openedVersion` the original refusal is
  returned.
- **Same engine.** `previewExpenseUpdate` computes the shares and balances for the web and MCP.
  `updateExpense` keeps each payment up to the revised amount between the same people.
  A surplus becomes credit. Only new debt can use existing credit. The web review sends
  `expectedCredits` so a purchase made during review cannot silently change the result.
- **Net balance.** What a person is owed minus what they owe, over every active expense of the
  household. Former members are included.
- **When it asks.** The form opens the review when shares, balances, payments, the total, the payer, or
  the split change, when a file would be replaced, and whenever the expense changed since the page
  was opened. Other edits save directly, still against the version on screen.
- **Stale reviews.** Recording a payment changes the version. If the write answers
  `409 VERSION_CONFLICT`, the client requests a new review, shows what changed, and asks again.
  Closing a review accepts nothing. The next one is compared with the opened version again.
  Opaque upload IDs distinguish replacements even when the name and size match. The review
  names the current share proof if the correction would remove it. Proofs on separate transfers
  stay with those transfers.
- **Lost answers.** The form says when it cannot confirm a save. A retry reviews the stored expense
  first, including from inside the dialog. A correction that went through is applied only once.
  Returning to the original value is an edit if the unanswered attempt changed it. The form
  resends those fields. For a receipt, `division.opened.revisit` names the affected `lineIds`
  and flags changes to the `discount`, default `participants` and `payer`. A payer-only retry
  keeps the current recorded shares. When the attempt added the first receipt, the form sets
  `revisit.firstReceipt` and compares later edits against those attempted lines. The review
  shows changes to the recipients even when their totals stayed the same. If the stored
  receipt shares no line IDs with any unanswered attempt, the person must reopen it before editing.
  The form keeps this evidence even if the person tried saving a plain split in between.
  A recheck can fail and be retried. It never authorizes a pending upload on its own.
- **Departures during review.** If a new payer or recipient leaves before confirmation, the
  write fails with `400 PARTICIPANT_UNAVAILABLE`. The app requests a new review. When the
  person is still unavailable, the editor shows which selection or product needs changing.
- **Repeated gestures.** A new decision needs its own confirmation. Updated evidence receives
  keyboard focus. A double click or a second tap at the same spot within half a second cannot
  confirm the next decision, even when a different dialog opens there.
- **Permissions.** Any member can correct an expense. Only an admin, in the app, can recalculate an
  open one. Someone who left keeps their part, but cannot be added to an expense.

## Receipt files

A correction never carries the file. The browser uploads it afterwards to
`PUT /api/expenses/:id/receipt` with `x-receipt-replaces`: the `id` of the stored file the person
reviewed, or `none`. That ID is a hash, so storage keys stay on the server. The version is not used
here, because a payment recorded during the upload would stop it for no reason.

- **Nothing newer is lost.** The write checks the stored file in the same statement that replaces it.
  If it is another one, the answer is `409 RECEIPT_CHANGED` with the current file and the person
  decides again. Focus returns to the file comparison each time, so pressing Enter again cannot
  confirm a new file. The answer to a saved correction is never used to update what was reviewed.
- **Cleanup.** The previous object is deleted only after D1 confirms that nothing uses it. If D1 does
  not say whether the write happened, both objects stay and the answer is
  `503 RECEIPT_UNCONFIRMED`. That can leave an unused object behind. `RECEIPT_NOT_SAVED` refers
  only to the current attempt. An earlier upload may still have succeeded. Declining an attachment
  clears the selected file so another save cannot upload it.
- **Delayed writes.** An expense receipt or payment proof can still become referenced after a
  database timeout. Keep the upload through an uncertain outcome, even if the first read finds
  no reference. A definite refusal, including a membership rejection, allows cleanup. An
  unanswered write that never commits can leave an unused private object.
- **Other clients.** Without the header, the upload replaces any file, as before. MCP and the files
  attached while creating an expense do not change.

## Deletions

`{ action: "delete" }` returns the version and the affected people. `DELETE /api/expenses/:id?version=`
deletes only that version. Repeating the same request after it went through answers `204` again.
An expense with payments requires the reviewed version and either `payments=credit` or
`payments=cancel`. Both preserve receipts and history. The first saves the paid portion for
future debt to the same person. The second excludes it from credit even after restoration.
An expense without payments can still be deleted without a version.

Expenses in another currency are read-only. `softDeleteExpense` refuses them for REST, with or
without `version`, and for MCP, with `UNSUPPORTED_CURRENCY`. They can still be read.

Both review actions require a browser session.

## Building on reviews

- A form calls `useCorrectionReview(expense, names).submit(input, file, selection)` and renders
  `CorrectionDialog`. Send a complete `ExpenseInput` with `itemization` only when receipt lines
  changed. The local `selection` keeps blank rows so review labels match the editor.
- A review that uses `ReviewActions` shares its opener's `useReviewTrigger` through `ReviewTaps`.
  Remember the opening click so a second tap in the same spot cannot confirm the action.
- Any screen that attaches a file to an expense uses `useReceiptUpload` and
  `ReceiptReplacementDialog`.
- Any screen that creates a purchase uses `useDuplicateReview` and `DuplicateDialog`.
- A new server entry point calls `createReviewedExpenseForActor`.
