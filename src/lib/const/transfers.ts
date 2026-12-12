/** Something reviewed is different now, so nothing was written. */
export const TRANSFER_CHANGED_CODE = "TRANSFER_CHANGED";
/** The same form already recorded a transfer with other data. */
export const TRANSFER_CONFLICT_CODE = "TRANSFER_CONFLICT";
/** A deleted expense still holds the money. */
export const TRANSFER_HELD_CODE = "TRANSFER_HELD";
export const INSUFFICIENT_BALANCE_CODE = "INSUFFICIENT_BALANCE";
export const SELECTION_UNAVAILABLE_CODE = "SELECTION_UNAVAILABLE";

/** How many expenses one request may choose. Without a selection there is no limit. */
export const MAX_SELECTED_EXPENSES = 100;
export const TRANSFERS_PAGE_SIZE = 20;
