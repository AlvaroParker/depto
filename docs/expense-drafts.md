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
- **Similar expenses.** A draft that looks like a purchase already recorded stays open until the
  person reviews the match. See [expense reviews](expense-review.md).
- **Payment marks.** "Ya pagó" refers to a part, as it was, and to whoever paid the expense. With
  receipt lines before or after a save, a mark never follows another amount or payer by itself. The
  save must send `initialPaidParticipantIds` again, to confirm or clear it. Otherwise nothing changes
  and the answer names each person. While the lines do not add up, any change to the division asks.
  Without lines, changing the total or the split keeps the marks.
- **Closed drafts.** A published or discarded draft never changes again. Database triggers enforce
  this.
- **People.** A draft keeps naming someone who left the household, but cannot be published until that
  person is removed from it.
- **Files.** The private R2 object belongs to the draft until publication hands it to the expense,
  without a copy. Replacing, removing, or discarding deletes an object only after D1 confirms that no
  draft or expense uses it. If that check fails, the file stays. If an upload's database write
  times out, its new object may still be committed later. Keep it even when an immediate read finds
  no reference. This can leave an unused object after a failed write. The editor compares opaque
  upload IDs to distinguish replacements with identical file names and sizes.

## Editing on the web

During a rollback from the product editor, the older web editor can save unrelated changes such
as the description. If a draft contains product details, wait for the newer editor before changing
its receipt lines or publishing. The older version cannot validate those details and keeps the
draft open. A client correcting a line must preserve its ID. Removing a line also removes its details.

- **Unsaved edits.** Links ask before dropping them. Back and Forward ask too when the browser lets a
  page stop them, which needs a recent interaction. Otherwise the edits stay in the memory of that tab
  and the editor brings them back when the person returns. They are never written to browser storage,
  they belong to one account and household, and reloading, closing the tab, or signing out erases them.
- **Two people editing.** A save that names an old version is compared with what both started from.
  What only one person changed is kept. Where both changed the same thing, the person chooses.
  `draft-content.ts` decides what counts as the same thing. Amounts written by hand only add up for
  one total and one group of people, so the total, the people, and the split are chosen together. In
  an open account, who paid is part of that choice too. Saved manual amounts, including zero,
  stay fixed even if they happen to match an equal split. A receipt line for "Todos" means the
  people its author was looking at. If the two versions divide between different people, a changed
  line for everyone and those people are one choice, and so is switching to or from receipt lines.
  Lines that name their own people are still combined. A choice that covers a whole split lists the
  lines, discount, amount, and people that differ. Restoring a removed line puts it back in its
  original place because receipt order breaks rounding ties. If either editor reordered lines
  or inserted one in the middle, the whole receipt stays together. When the order differs,
  each choice shows which positions differ and, for complete receipts, the resulting shares.
  When another division hides lines, this tab remembers who "Todos" meant. If those people change,
  returning to the products asks whether to keep the original people or use the current selection.
  Only an explicit choice applies the new group to those lines.
- **Who already paid.** A mark says that someone paid their part, as it was, to whoever paid the
  expense. Once anyone is marked in either version and the amounts, the split, or the payer differ,
  all of it is one choice. Edits recovered after leaving the page follow the same rule. Within one
  form, changing the total keeps the marks and shows the new amount next to each one. With receipt
  lines, or when switching to or from them, a share can change without anyone looking at it. There a
  mark is cleared when that person's amount changes, they stop having a share, or someone else is the
  payer. The form says who has to be confirmed again, and why.
- **Pasted lines.** Text left in the "Pegar líneas" panel stops every save until it is added or
  discarded, even with the panel closed. It stays in the memory of the tab like other unsaved edits,
  and never goes into a draft or an expense. A trailing unfinished product can wait in that panel.
  If there are products after it, correct it first to preserve the order used for rounding.
  Only a plain offer belongs to the preceding product automatically. Coupons and promotions with
  additional wording, including loyalty points, wait for clarification. Write "Oferta -500" under
  the product or "Descuento -500" for the whole receipt.
- **Lines behind another split.** Lines, a receipt discount, or unreadable amounts written before
  choosing another split wait in "Por productos", and Back brings them back there. They stay in the
  memory of the tab and are never sent while another split is chosen. Saving asks before leaving them
  out, and then drops them. They also survive a choice between two versions, unless the chosen one has
  its own receipt. That asks first.
- **The file.** It is saved as soon as it is chosen, apart from the other fields. Replacing or
  removing a stored file asks first, because the old one is deleted.

## Repeating a request

An answer can be lost after the server did the work. What is safe to repeat depends on the request.

| Request            | Repeating it                                                                        |
| ------------------ | ----------------------------------------------------------------------------------- |
| Create, with a key | Returns the same draft, as it is now. Other content with that key is a conflict     |
| Save, share, file  | `409 DRAFT_VERSION_CONFLICT` with the current draft, even if it holds what was sent |
| Publish            | Returns the same expense                                                            |
| Discard            | `204` again                                                                         |

Each successful change answers with the version it wrote, read in the same transaction, so a later
change by someone else never appears in it.

The web editor sends a random `editId` (UUID) with a content save. A retry on the same version
can reuse that ID while it retains the original payment decisions. Rebuilding those decisions,
even with the same amounts, starts a new attempt. The tab remembers which choices went
with each ID until the version is resolved. Only the account that wrote the current version can
see its `lastEditId`. A retry can continue on the next version only when that ID matches one of
these attempts. Equal values alone could reflect a decision made in another tab.
Sharing or changing a receipt clears the ID. If the user reverted everything, the editor sends an
empty versioned patch. That either supersedes an outstanding request or lets the editor reconcile
the version already saved. Discarding edits in the form follows the same rule. If a later revision
has replaced the ID, the editor asks about conflicting changes to any field in the unanswered save,
including changes undone locally. The same comparison applies when returning to the form.
If a retry confirms an earlier save, further comparisons and attachment changes use that
confirmed revision, even if the next request is interrupted. This keeps a collaborator's
later reversal visible, including when they restored the value the editor started with.
If a merge or discard is interrupted, the form shows the submitted choice. Editing, retrying and
returning through Back all start from that choice. A payment decision includes the amount and who
owes whom, even when the person chooses to leave it pending. Choosing the stored option still checks
the draft version, even if the content patch is empty. A later change to the amount, creditor or
payment status requires another choice. The editor checks the combined amounts too. For example,
a change to the discount can affect a product assigned in the other version. An independent rename
on either side stays with the same product, including a name filled in on a priced line. If a
single competing save won the version, an interrupted rename can join the updated prices.
An unanswered name restored locally still needs review. A receipt-wide discount of zero and
no receipt-wide discount have the same effect. A missing line discount can still need an answer.
Changing an option in the editor clears the answer to that question. Other answers remain
selected. A reorder still needs review when it conflicts with
another line edit, since the order can move a rounding peso. Only a confirmed content save settles
the payment choices in that attempt. A file change or a version refusal leaves those choices open.
An editor that has already closed can receive a response but cannot send a
follow-up write over the returning editor's decision.
Discard restores the saved version shown in the editor. If a fresh read has already confirmed
an earlier save, that confirmed version is the one the user can return to.
Other clients can omit the ID and handle every conflict explicitly.

**The first save.** The web form keeps one key until it leaves the page, and its fields stay closed
while the draft and its file are being saved. A retry attaches the chosen file only to a draft nobody
has touched: version 1, private, open, and without a file. If the person wrote something else before
retrying, that is first saved on version 1, which the server applies or refuses as a whole. A draft
that was edited, shared, given a file, or closed in the meantime is left as it is. The form explains
it, links to it, and can save what is written as a separate draft.

## HTTP API

These routes require a browser session. Bearer tokens are refused. Connected assistants use the
[MCP draft tools](../specs/002-mcp-expense-integration/contracts/mcp-tools.md#expense-drafts), which
need their own permissions.

| Request                                                            | Result                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------ |
| `GET /api/expense-drafts`                                          | `{ drafts }`, open drafts the person can resume        |
| `POST /api/expense-drafts` `{ content, idempotencyKey? }`          | `201 { draft }`, or `200` when repeated                |
| `GET /api/expense-drafts/:id`                                      | `{ draft, review }`; a closed draft has no review      |
| `PATCH /api/expense-drafts/:id` `{ content, version, editId? }`    | `{ draft }`                                            |
| `DELETE /api/expense-drafts/:id?version=`                          | `204`                                                  |
| `PUT /api/expense-drafts/:id/visibility` `{ version, visibility }` | `{ draft }`; visibility is `private` or `household`    |
| `POST /api/expense-drafts/:id/publish` `{ version }`               | `201 { expense, expenseId, replayed }`, `200` repeated |
| `GET /api/expense-drafts/:id/receipt`                              | The private file                                       |
| `PUT /api/expense-drafts/:id/receipt?version=`                     | `{ draft }`; same body and headers as expense files    |
| `DELETE /api/expense-drafts/:id/receipt?version=`                  | `{ draft }`                                            |

Publishing also accepts `acknowledgedDuplicates`, the similar expenses the person has reviewed, each
with its `expenseId`, `version`, and `reason`. See [Expense reviews](expense-review.md).

`review` is either `{ ready: true, shares }`, with the exact amounts publishing would record, or
`{ ready: false, errors }`, with Spanish messages by field.

| Status | Code                            | Extra field       | Meaning                                                   |
| ------ | ------------------------------- | ----------------- | --------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`              | `errors`          | Invalid content, or not ready to publish                  |
| 404    | `DRAFT_NOT_FOUND`               |                   | Missing, or not visible to this person                    |
| 409    | `DRAFT_VERSION_CONFLICT`        | `draft`           | Someone changed it; the current draft is attached         |
| 409    | `DRAFT_ALREADY_PUBLISHED`       | `expenseId`       | Published from another version                            |
| 409    | `DRAFT_DISCARDED`               |                   | Discarded                                                 |
| 409    | `IDEMPOTENCY_CONFLICT`          | `draft`           | The creation key was already used with other content      |
| 409    | `PAYMENT_CONFIRMATION_REQUIRED` | `draft`, `errors` | The save moves a part marked as paid; confirm or clear it |
| 409    | `POSSIBLE_DUPLICATE`            | `duplicates`      | Similar expenses nobody has reviewed; still open          |

## Content

`ExpenseDraftPatchSchema` in `src/lib/types/expense-draft.ts` defines the content. Every field is
optional and may be incomplete. A save replaces only the top-level fields it sends, so an editor
never erases a field it does not know. Unknown fields are refused. The web editor sends the payment
marks along with any change to the division, because the form has already shown them next to the new
amounts.

The editor shows the merchant RUT, document type and folio when provided. You can correct or clear
them under “Datos de la boleta o factura”. They help identify duplicate expenses. An invalid RUT
can be saved in a draft but prevents publication. In a manual split an empty amount is unfinished.
Enter zero explicitly for a person who owes nothing. Entering the total later preserves those
zeros. Supply at most one amount per person. If an older draft has conflicting amounts, the
editor shows the saved values and leaves that person's amount blank for an explicit choice.
Saving unrelated fields keeps the stored division. Resolve the conflicting entries before
replacing the list of amounts. Selecting someone again before saving restores their amount.
Once you save their removal, adding them back leaves their amount blank. Choosing a split
before entering the total also leaves amounts blank until there is a total to divide.
If you save the unfinished split, supply each missing amount when you resume it.

`itemization` holds the receipt lines and `discountMinor`, an optional discount for the whole receipt.
When there are lines, they decide the split, and `splitMode` and `shareAllocations` are ignored. Each
line has:

- `id`: stable from the first time it is saved.
- `label` and `netAmountMinor`: the name, and the price after the line's own discount.
- `originalAmountMinor` and `lineDiscountMinor`: the printed price and the line's own discount. Only
  discounted lines carry them.
- `type: "charge"`: delivery, tip, or another charge. It is split like a product, but the
  whole-receipt discount does not lower it.
- `product`: quantity, package, brand and codes. See [grocery-lines.md](grocery-lines.md). Leaving it
  out keeps the stored one, and `null` removes it.
- `participantIds`: only when the line is not for everyone.

Any of these may be missing or not add up until the draft is published. A printed price alone
counts as a started line. Complete the line or remove it before publishing. The printed price
minus the line discount must equal the net amount. Editing the printed price alone keeps a
separately reported net amount until you enter the missing discount. Enter zero to confirm
there was no discount. For an ordinary price, send only `netAmountMinor`. An explicit
`originalAmountMinor: null` with a reported net means the printed price is still missing.

A line without an ID keeps the ID of an identical stored line when one exists. Repeated IDs are refused.

Nobody can start as paid with $0. An equal split can produce that by itself, when the total has fewer
pesos than people. `review` and publishing then return an `initialPaidParticipantIds` error that
names each person. If someone was marked paid before their share was assigned, an unrelated
edit keeps the mark visible. Remove it or review that person's payment when assigning their share.

## Building on drafts

**The receipt editor** is `ReceiptEditor` in `src/components/expenses/`, shown by `ExpenseFields` when
the split is "Por productos". New expenses, drafts, and saved expenses share it. `receipt-lines.ts` in
`src/lib/util/` holds its rules, and `receipt-text.ts` reads pasted lines and documents their format.
All amounts come from `allocateReceipt`, the same engine that records the expense.

When two people edit one draft, the editor combines independent changes by line `id`. Conflicting
edits to the same line, including removal versus editing, and competing receipt-wide discounts
require an explicit choice. A changed line without `participantIds` belongs with the people of its
own version, so both are chosen together when those people differ. Payment selections stay with the split they were confirmed against.

The product details of a line are compared apart from the rest of it, so one person can write the
price while another adds the barcode. [Which details go together](grocery-lines.md#editing).

A new field per line must be added to `DraftItemSchema` and to `ExpenseItemSchema`. `allocateReceipt`
has to write it in the same key order as the schema, or the expense history shows edits nobody made.

Update `sameLineContent` in `src/lib/util/draft-lines.ts` too, so retries compare every part of the line.

**Other entry points** call the functions in `src/lib/services/expense-drafts.ts` with an
authenticated actor, as the MCP tools in `src/lib/mcp/draft-tools.ts` do. They check membership
themselves, but the caller must check its own scopes:

- `createDraftForActor`, `saveDraftForActor`, `discardDraftForActor`. A save can also change who sees
  the draft, in the same version.
- `attachDraftReceipt`, `removeDraftReceipt`
- `reviewExpenseDraft`, `findDraftDuplicates`, `publishDraftForActor`. `findDraftDuplicates` returns
  other expenses, so the caller needs permission to read them.

Repeating a save against an older version returns the current draft, including the IDs assigned
to any new lines. An identical patch from another editor is also a conflict.

`findExpenseDraft`, `listExpenseDrafts`, and `setExpenseDraftVisibility` are in
`src/lib/db/expense-drafts.ts`.

A tool that saves should return the whole current draft on `version_conflict`, and let the caller
compare it before trying again. It should not repeat the same patch on the newer version by itself.

**Links.** `expenseDraftReviewUrl(appBaseUrl, householdId, draftId)` returns a stable link for use
outside the app. It selects the draft's household and opens the review page. After publication the
same link opens the expense. The link grants no access by itself.
