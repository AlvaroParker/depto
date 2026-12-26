# Product details on receipt lines

A receipt line can say what was bought: how much, in which package, which brand, and with which
codes. All of it is optional. None of it takes part in the division of the expense: `allocateReceipt`
copies the details and never reads them.

`src/lib/types/product.ts` defines the fields, and `src/lib/util/product-measure.ts` does the
arithmetic.

## Where they live

They are one `product` object inside the line, in the same JSON as the rest of the receipt:
`expenses.itemization` for recorded expenses and `expense_drafts.content` for drafts. There is no
migration. A line without details has no `product`, so lines saved before this keep their exact shape.

| Field                                 | Meaning                                                             |
| ------------------------------------- | ------------------------------------------------------------------- |
| `name`                                | Common name, the same in every shop, without brand or size          |
| `brand`                               | Brand                                                               |
| `gtin`                                | EAN, UPC or GTIN barcode: 8, 12, 13 or 14 digits with a valid check |
| `merchantCode`                        | The shop's own code. It means nothing in another shop               |
| `quantityMilli`, `quantityUnit`       | How much was bought                                                 |
| `packageSizeMilli`, `packageSizeUnit` | Content of each package                                             |
| `packageCount`                        | Packages inside each bought unit, such as 6 in a pack of 6          |
| `unitPriceMinor`                      | Unit price **as printed**, in whole pesos                           |

Some related facts already had a place and are not repeated here:

- The label on the line stays as the receipt printed it. `name` is the common one.
- The merchant belongs to the expense: `merchantName` and `merchantRut`.
- Discounts belong to the line: `originalAmountMinor`, `lineDiscountMinor` and `discountMinor`.

A charge, such as delivery, cannot have a `product`.

## Units

`un`, `kg`, `g`, `l`, `ml` and `m`. Quantities are whole **thousandths of their unit**, so nothing is
stored as a decimal:

- 2 units are `quantityMilli: 2000, quantityUnit: "un"`
- 0,345 kg are `345` in `kg`
- 500 g are `500000` in `g`

Units in `un` must be whole. An amount and its unit always go together.

`unitPriceMinor` is always per `un`, `kg`, `l` or `m`. Receipts print pesos per kilo even when the
weight is in grams, so for `g` it is per kilo and for `ml` per litre. It needs a quantity.

## Reported and calculated

Only what the receipt says is stored. What can be worked out is calculated on reading, by
`derivePrices`, and shown under another name («Sale a»), so one never passes for the other.

- **Reported:** quantity, package, printed unit price, codes and every peso amount of the line.
- **Calculated:** price per bought unit, and price per `un`, `kg`, `l` or `m` of content.

The printed price can disagree with the line because of an offer, rounding, or a typing error. The
editor points it out when the difference is more than one peso, and still lets the person save.

The arithmetic uses `BigInt`. Contents become billionths of the reference unit, which is exact for
every valid input, and the only division is the last one. It rounds to the nearest peso, and
`approximate` says whether anything was lost. Do not compare two rounded prices: compare
`amountA × contentB` with `amountB × contentA`.

## Editing

- Leaving out `product` keeps the stored one, found by the line's `id`. That protects the details from
  a page or a client older than them. `null` removes them.
- In MCP `itemEdits`, each field works the same way: omitted stays, `null` removes.
- When two people edit one draft, the amounts of a line and its details are compared apart. Quantity,
  its unit and the printed price move together, and so do the three package fields. Each other detail
  is on its own. If both changed the same thing, the editor asks which one to keep.
- `PRODUCT_PART_FIELDS` in `product.ts` holds those groups. A new detail has to be added there, or two
  people editing it would not see a conflict.
- Saving a recorded expense that someone else corrected meanwhile goes through the correction review,
  as before. Details the person did not touch keep the newer value.
- Changing only details never recalculates who owes what, even in old receipts whose shares were
  rounded in another way. `divisionKey` leaves them out when it decides whether the division changed.
- Changes are recorded in the expense history as `item_updated`.
- The editor never guesses an amount. A printed price such as `1.990,50` stays as written, keeps the
  details open and has to be fixed before saving. Writing a unit with a quantity or package size,
  such as `1 L`, changes the unit selector too. Ambiguous entries such as `2x500` stay visible
  and block saving until corrected or removed. Enter the package count and size separately.
- Inputs refuse unknown fields. Stored details are read loosely, so a field added later never breaks
  an older page.

## Product history

**Gastos → Productos** (`/expenses/products`) and MCP `get_product_history` share the same
read-only query in `src/lib/db/product-history.ts`. The active membership or OAuth grant determines
the household. The only source is the current JSON on active CLP expenses. Edits and restores
affect the next query. Drafts, deleted expenses, charges and earlier revisions never count.
No migration, backfill, new permission or price cache is needed.

Search matches a literal substring of the printed label, name, brand, GTIN or store code.
Case is folded, accents matter. A full GTIN also finds its zero-padded equivalents. Only lines
matching the search and inclusive local expense dates contribute. The report keeps at most the
newest 1,000 such lines, dropping any receipt split by that boundary. If truncated, narrow the
dates. The group list and individual line history have separate pages.

Products must agree on name, brand, package count, size and purchase dimension even with the
same identifier. A missing value stays separate from a known one. A GTIN takes precedence
over a merchant code. A merchant code needs the same RUT or, with explicit opt-in, the same
merchant name when both RUTs are absent. With that same option, products without either code
can match on a recorded common name. The product page offers the same search option in both
directions, even when all shops have a RUT. These suggestions last only for the query. A label alone
never establishes identity. Older lines still show the original expense and amounts.

Each expense counts once per group. The report gives purchase dates and distinct days. It
divides the sum of matching net amounts in a receipt by their combined quantity or content.
Missing measures, zero net lines and prices outside the safe integer range give no comparison.
The latest purchase is compared to the latest on a strictly earlier day. Within a day, entry
time and expense ID break ties. Change direction uses exact cross-products, even when the
displayed pesos agree. Percent magnitudes round to tenths. Merchant summaries show the latest
priced purchase for up to ten recent merchants. A RUT can include multiple branches.

### Price conventions

1. Leave out deleted expenses, and lines with `type: "charge"`. A missing `type` is a product.
2. Use a line only when `derivePrices` gives a price. Never assume that a missing quantity is 1.
3. Compare only prices of the same reference unit. Never turn litres into kilos.
4. Choose one amount and name it on screen:
   - `netAmountMinor` is the price paid for the product, with its own offer. It is the right one by
     default, and the one the interface uses.
   - `originalAmountMinor ?? netAmountMinor` is the price without the offer.
   - `finalAmountMinor` also has a part of the whole-receipt discount. A card discount would make
     every product in that purchase look cheaper, so do not use it to compare shops.
   - `unitPriceMinor` is what was printed. Show it, but do not mix it with calculated prices.
5. Identify a product by `gtin`, padded with zeros to 14 digits. Without one, use `merchantCode`
   together with the merchant. Names only suggest: two brands or sizes can share one, so show the
   brand and the content, and ask before joining them.
6. Identify a merchant by `merchantRut`. Without one, use `merchantName` folded with `foldText`, and
   treat it as a suggestion too. A RUT covers every branch, and prices may differ between them.
7. Show the date and the number of purchases behind a figure. One purchase is not a trend.

`search_expense_items` returns `product`, but it only searches the label.

```sql
SELECT e.id, e.expense_date, e.merchant_rut,
       i.value ->> '$.netAmountMinor' AS net_amount_minor,
       i.value ->  '$.product'        AS product
FROM expenses e, json_each(e.itemization, '$.items') i
WHERE e.household_id = ? AND e.deleted_at IS NULL AND e.expense_date >= ?
  AND COALESCE(i.value ->> '$.type', 'product') = 'product'
  AND i.value ->> '$.product.quantityMilli' IS NOT NULL
```

### JSON or a table

Keep the JSON as the only record, and read it with `json_each`. A table of lines would need its own
migration, a copy on every write path, and a way to notice when the two disagree.

As a rough local measure, with SQLite in Node and not D1, one home with 1.500 receipts of 40 detailed
lines took about 90 ms to filter one year and 470 ms to filter five. That is far more than a home
records, and the query only touches one home and one range of dates.

Add an indexed table only if a real query is slow in D1, or if a search has to cross homes or years by
barcode. Then it should be a projection that can be deleted and rebuilt from the JSON, written in the
same batch as the expense, and never read to calculate what anyone owes.

## Going back to the previous version

Use the receipt compatibility release as the oldest fallback once anyone has saved product details.
It can read these receipts and keeps the stored details when an older editor sends the same line
IDs without them. It does not validate these fields, so a draft containing them stays open until a
version with product support can publish it. An older client must keep the saved line IDs. Replacing
a line with a new one or explicitly removing it also removes its details.

Earlier Workers can silently drop the details on an edit or publication. Keep those versions out of
rotation after product entry is enabled. Neither version uses product details to divide a receipt.
