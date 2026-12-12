# Expense drafts

A draft is an expense someone has not finished yet. It lives in `expense_drafts`, outside the ledger
tables, so balances, payments, reports, and expense history cannot read it. Publishing turns it into
a normal expense exactly once.

## Rules

- **Access.** The creator sees the draft. Once shared, every active member of the household can see,
  edit, and publish it. Anyone else gets the same `404` as for a draft that does not exist. Someone
  who leaves the household or whose account is disabled loses access on the next request.
- **Sharing and discarding.** Only the creator changes who can see a draft. The creator can discard
  it, and so can an admin once it is shared.
- **Versions.** Saving, sharing, changing the file, publishing, and discarding all name the version
  the person was looking at. If it is no longer current, nothing changes and the answer carries the
  current draft.
- **Publishing.** The expense, its shares, its receipt lines, its file, and the closed draft commit
  in one D1 batch. It uses the same validation, allocation, and idempotency record as any new
  expense. Repeating the request with the same version returns the same expense. Notification emails
  are sent only by the attempt that created it.
- **Closed drafts.** A published or discarded draft never changes again. Database triggers enforce
  this.
- **People.** A draft keeps naming someone who left the household, but cannot be published until that
  person is removed from it.
- **Files.** The private R2 object belongs to the draft until publication hands it to the expense,
  without a copy. Replacing, removing, or discarding deletes an object only after D1 confirms that no
  draft or expense uses it. If that check fails, the file stays.

## Editing on the web

- **Unsaved edits.** Links ask before dropping them. Back and Forward ask too when the browser lets a
  page stop them, which needs a recent interaction. Otherwise the edits stay in the memory of that tab
  and the editor brings them back when the person returns. They are never written to browser storage,
  they belong to one account and household, and reloading, closing the tab, or signing out erases them.
- **Two people editing.** A save that names an old version is compared with what both started from.
  What only one person changed is kept. Where both changed the same thing, the person chooses.
  `draft-content.ts` decides what counts as the same thing. Amounts written by hand only add up for
  one total and one group of people, so the total, the people, and the split are chosen together. In
  an open account, who paid is part of that choice too.
- **The file.** It is saved as soon as it is chosen, apart from the other fields. Replacing or
  removing a stored file asks first, because the old one is deleted.

## HTTP API

These routes require a browser session. Bearer tokens are refused.

| Request                                                            | Result                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------ |
| `GET /api/expense-drafts`                                          | `{ drafts }`, open drafts the person can resume        |
| `POST /api/expense-drafts` `{ content, idempotencyKey? }`          | `201 { draft }`, or `200` when repeated                |
| `GET /api/expense-drafts/:id`                                      | `{ draft, review }`; a closed draft has no review      |
| `PATCH /api/expense-drafts/:id` `{ content, version }`             | `{ draft }`                                            |
| `DELETE /api/expense-drafts/:id?version=`                          | `204`                                                  |
| `PUT /api/expense-drafts/:id/visibility` `{ version, visibility }` | `{ draft }`; visibility is `private` or `household`    |
| `POST /api/expense-drafts/:id/publish` `{ version }`               | `201 { expense, expenseId, replayed }`, `200` repeated |
| `GET /api/expense-drafts/:id/receipt`                              | The private file                                       |
| `PUT /api/expense-drafts/:id/receipt?version=`                     | `{ draft }`; same body and headers as expense files    |
| `DELETE /api/expense-drafts/:id/receipt?version=`                  | `{ draft }`                                            |

`review` is either `{ ready: true, shares }`, with the exact amounts publishing would record, or
`{ ready: false, errors }`, with Spanish messages by field.

| Status | Code                      | Extra field | Meaning                                              |
| ------ | ------------------------- | ----------- | ---------------------------------------------------- |
| 400    | `VALIDATION_ERROR`        | `errors`    | Invalid content, or not ready to publish             |
| 404    | `DRAFT_NOT_FOUND`         |             | Missing, or not visible to this person               |
| 409    | `DRAFT_VERSION_CONFLICT`  | `draft`     | Someone changed it; the current draft is attached    |
| 409    | `DRAFT_ALREADY_PUBLISHED` | `expenseId` | Published from another version                       |
| 409    | `DRAFT_DISCARDED`         |             | Discarded                                            |
| 409    | `IDEMPOTENCY_CONFLICT`    | `draft`     | The creation key was already used with other content |

## Content

`ExpenseDraftPatchSchema` in `src/lib/types/expense-draft.ts` defines the content. Every field is
optional and may be incomplete. A save replaces only the top-level fields it sends, so an editor
never erases a field it does not know. Unknown fields are refused.

`itemization` holds the receipt lines: a label, an amount, the people who share it, and an optional
discount for the whole receipt. Lines get a stable `id` the first time they are saved. When there are
lines, they decide the split and `splitMode` and `shareAllocations` are ignored.

## Building on drafts

**An editor for receipt lines** can send `{ itemization }` with `PATCH` and leave the other fields
alone. Until it merges line by line, `compareDrafts` treats all the lines as one value. `ExpenseFields` already shows a summary of the lines where the editor would go. A new field per
line, such as the original price, must first be added to `DraftItemSchema` and to the expense
itemization schema.

**Other entry points**, such as MCP tools, should call the functions in
`src/lib/services/expense-drafts.ts` with an authenticated actor. They check membership themselves,
but the caller must check its own scopes:

- `createDraftForActor`, `saveDraftForActor`, `discardDraftForActor`
- `attachDraftReceipt`, `removeDraftReceipt`
- `reviewExpenseDraft`, `publishDraftForActor`

`findExpenseDraft`, `listExpenseDrafts`, and `setExpenseDraftVisibility` are in
`src/lib/db/expense-drafts.ts`.

**Links.** `expenseDraftReviewUrl(appBaseUrl, householdId, draftId)` returns a stable link for use
outside the app. It selects the draft's household and opens the review page. After publication the
same link opens the expense. The link grants no access by itself.
