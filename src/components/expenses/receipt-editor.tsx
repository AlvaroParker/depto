"use client";

import {
	ChevronUp,
	CircleAlert,
	CircleCheck,
	ClipboardPaste,
	FileUp,
	Plus,
	ScanEye,
	Trash2,
	Truck,
	Undo2,
	UsersRound,
} from "lucide-react";
import {
	type ClipboardEvent,
	type Dispatch,
	type KeyboardEvent,
	type Ref,
	type SetStateAction,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { PeoplePicker } from "@/components/expenses/people-picker";
import { LINE_GRID, ReceiptLineRow } from "@/components/expenses/receipt-line-row";
import {
	type OriginalPlace,
	type ReceiptOriginal,
	ReceiptOriginalView,
} from "@/components/expenses/receipt-original";
import { type PastedReceipt, ReceiptPaste } from "@/components/expenses/receipt-paste";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { MoneyInput } from "@/components/ui/money-input";
import { RECEIPT_CONTENT_TYPES } from "@/lib/const/receipts";
import type { DraftItem, DraftItemization } from "@/lib/types/expense-draft";
import type { Participant } from "@/lib/types/participant";
import { cn } from "@/lib/util/cn";
import { formatMoney } from "@/lib/util/format";
import {
	amountFieldId,
	blankLine,
	describeProblems,
	firstUnreadableDetail,
	isBlankLine,
	isCharge,
	lineProblems,
	MAX_RECEIPT_LINES,
	RECEIPT_DISCOUNT_ID,
	type ReceiptTotals,
	unfinishedDiscount,
	type UnreadableAmounts,
	unreadableFields,
} from "@/lib/util/receipt-lines";
import { PASTE_SEPARATOR } from "@/lib/util/receipt-text";

const WIDE = "(min-width: 80rem)";

function useWideScreen(): boolean {
	return useSyncExternalStore(
		(notify) => {
			const query = window.matchMedia?.(WIDE);
			query?.addEventListener("change", notify);
			return () => query?.removeEventListener("change", notify);
		},
		() => window.matchMedia?.(WIDE).matches ?? false,
		() => false,
	);
}

/** "Ana", "Ana R." when there is another Ana, or "2 personas": short enough to never be cut. */
function summarizePeople(ids: string[] | undefined, participants: Participant[]): string {
	if (!ids) return "Todos";
	const people = participants.filter((person) => ids.includes(person.id));
	if (people.length === 0) return "Nadie";
	if (people.length > 1) return `${people.length} personas`;
	const [{ id, name }] = people;
	const shortName = name.replace(/ \(ya no está en la casa\)$/, " (salió)");
	if (shortName !== name) return shortName;
	if (/\(\d+\)$/.test(name)) return name;
	const others = participants.filter((other) => other.id !== id);
	const words = name.split(/\s+/);
	const [first] = words;
	if (others.every((other) => other.name.split(/\s+/)[0] !== first)) return first;
	const initial = (of: string[]) => (of.length > 1 ? `${of[0]} ${of.at(-1)![0]}.` : of[0]);
	const short = initial(words);
	return others.some((other) => initial(other.name.split(/\s+/)) === short) ? name : short;
}

function countLines(count: number): string {
	return count === 1 ? "1 línea" : `${count} líneas`;
}

function hasUnreadable(lineId: string, unreadable: UnreadableAmounts): boolean {
	return (
		unreadable[amountFieldId(lineId, "price")] !== undefined ||
		unreadable[amountFieldId(lineId, "discount")] !== undefined ||
		firstUnreadableDetail(lineId, unreadable) !== undefined
	);
}

/** The people are chosen above, with the rest of the expense. */
function choosePeople() {
	const group = document.getElementById("participantIds");
	group?.querySelector<HTMLElement>("input:not(:disabled)")?.focus({ preventScroll: true });
	group?.scrollIntoView({ block: "center" });
}

/** Moves to another line by its id once it is on the page. */
interface FocusRequest {
	cell: "label" | "price" | "product";
	id: string;
}

export interface ReceiptEditorHandle {
	/** `false` when something keeps the receipt from being saved. It says what and goes there. */
	check: (options?: { allowUnfinished: boolean }) => boolean;
}

export interface PendingPaste {
	/** The panel takes the focus when it opens, unless the person is only coming back to it. */
	focus?: boolean;
	open: boolean;
	text: string;
}

interface ReceiptEditorProps {
	amountMinor: number;
	error?: string;
	itemization: DraftItemization;
	onAmountChange: (amountMinor: number) => void;
	onAttach?: (file: File) => void;
	onChange: (update: (current: DraftItemization) => DraftItemization) => void;
	onPasteChange: Dispatch<SetStateAction<PendingPaste>>;
	onUnreadable: (field: string, text: string | undefined) => void;
	original: ReceiptOriginal | null;
	participantIds: string[];
	participants: Participant[];
	paste: PendingPaste;
	/** What each person owed before this edit. */
	previousShares?: Record<string, number>;
	ref?: Ref<ReceiptEditorHandle>;
	totals: ReceiptTotals;
	unreadable: UnreadableAmounts;
}

export function ReceiptEditor({
	amountMinor,
	error,
	itemization,
	onAmountChange,
	onAttach,
	onChange,
	onPasteChange: setPaste,
	onUnreadable,
	original,
	participantIds,
	participants,
	paste,
	previousShares,
	ref,
	totals,
	unreadable,
}: ReceiptEditorProps) {
	const { discountMinor, items } = itemization;
	const root = useRef<HTMLDivElement>(null);
	const toolbar = useRef<HTMLDivElement>(null);
	const summary = useRef<HTMLDivElement>(null);
	const current = useRef({ items, unreadable });
	const rangeStart = useRef<string | null>(null);
	const [originalPlace, setOriginalPlace] = useState<OriginalPlace>();
	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
	// Amounts recovered from before are already known to be wrong.
	const [flagged, setFlagged] = useState<ReadonlySet<string>>(
		() =>
			new Set(
				items
					.filter((item) => hasUnreadable(item.id!, unreadable) || unfinishedDiscount(item))
					.map(({ id }) => id!),
			),
	);
	// When a receipt comes back, keep its details open through the first valid keystroke.
	const [openDetails, setOpenDetails] = useState<ReadonlySet<string>>(
		() => new Set([...flagged].filter((id) => firstUnreadableDetail(id, unreadable))),
	);
	const [focus, setFocus] = useState<FocusRequest | null>(null);
	const [removed, setRemoved] = useState<Array<{ index: number; item: DraftItem }>>([]);
	const [picker, setPicker] = useState<{
		anchor: HTMLElement;
		bulk: boolean;
		ids: string[];
	} | null>(null);
	/** Where the keyboard continues once the picker closes. */
	const afterPicker = useRef<HTMLElement | null>(null);
	const [originalOpen, setOriginalOpen] = useState(false);
	const [peopleOpen, setPeopleOpen] = useState(false);
	const [announcement, setAnnouncement] = useState("");
	const wide = useWideScreen();

	useEffect(() => {
		current.current = { items, unreadable };
	}, [items, unreadable]);

	const products = items.filter((item) => !isCharge(item));
	const charges = items.filter(isCharge);
	const written = items.filter((item) => !isBlankLine(item, unreadable));
	const unfinished = written.filter((item) => lineProblems(item, unreadable).length > 0);
	const chosen = written.filter((item) => selected.has(item.id!));
	const chosenIds = new Set(chosen.map((item) => item.id!));
	const difference = BigInt(amountMinor) - totals.sumMinor;
	const unreadableDiscount = unreadable[RECEIPT_DISCOUNT_ID];
	const [discountLeft, setDiscountLeft] = useState(unreadableDiscount !== undefined);
	const unreadableAmount = unreadableFields(itemization, unreadable, "money").length > 0;
	const nobodyShares = written.length > 0 && participantIds.length === 0;
	// Dividing without this discount would contradict the receipt.
	const discountInvalid = totals.discountExceedsProducts || unreadableDiscount !== undefined;
	const checkPrices = unfinished.some(unfinishedDiscount);
	const sharesUnknown = discountInvalid || totals.exceedsLimit || checkPrices;
	const showShares = !unreadableAmount && totals.sharesComplete;
	const discountMistaken = discountLeft && unreadableDiscount !== undefined;
	const balanced =
		written.length > 0 &&
		amountMinor > 0 &&
		difference === 0n &&
		unfinished.length === 0 &&
		!unreadableAmount &&
		!nobodyShares &&
		!totals.discountExceedsProducts;
	const status =
		written.length === 0
			? "Agrega la primera línea"
			: checkPrices
				? "Revisa los precios y descuentos"
				: totals.exceedsLimit
					? "La suma supera el máximo por gasto"
					: totals.discountExceedsProducts
						? "El descuento supera los productos"
						: amountMinor === 0
							? "Falta el total de la boleta"
							: difference > 0
								? `Faltan ${formatMoney(difference)} por anotar`
								: difference < 0
									? `Las líneas superan el total por ${formatMoney(-difference)}`
									: unreadableAmount
										? "Hay montos por corregir"
										: nobodyShares
											? "Falta elegir a las personas"
											: unfinished.length > 0
												? "Hay líneas por corregir"
												: "Cuadra con el total";

	// Read out the result once the person pauses, not on every digit.
	const spoken = sharesUnknown
		? `${status}.`
		: `${status}. Las líneas suman ${formatMoney(totals.sumMinor)}.`;
	const firstStatus = useRef(spoken);
	useEffect(() => {
		if (firstStatus.current === spoken) return;
		firstStatus.current = "";
		const timer = setTimeout(() => setAnnouncement(spoken), 1500);
		return () => clearTimeout(timer);
	}, [spoken]);

	const goToLine = useCallback((id: string, cell: string) => {
		const line = root.current?.querySelector(`[data-line="${CSS.escape(id)}"]`);
		const control = line?.querySelector<HTMLElement>(
			cell === "product" ? '[data-detail][aria-invalid="true"]' : `[data-cell="${cell}"]`,
		);
		control?.focus();
	}, []);

	useEffect(() => {
		if (focus) goToLine(focus.id, focus.cell);
	}, [focus, goToLine]);

	const toggleDetails = useCallback((id: string, open: boolean) => {
		setOpenDetails((before) => {
			const next = new Set(before);
			if (open) next.add(id);
			else next.delete(id);
			return next;
		});
		// Closing from inside would leave the focus nowhere.
		if (!open)
			root.current
				?.querySelector<HTMLElement>(`[data-line="${CSS.escape(id)}"] [data-details-button]`)
				?.focus();
	}, []);

	const showProblems = useCallback(() => {
		const { items: lines, unreadable: texts } = current.current;
		const broken = lines.filter(
			(item) => !isBlankLine(item, texts) && lineProblems(item, texts).length > 0,
		);
		setFlagged(new Set(broken.map((item) => item.id!)));
		if (broken.length === 0) return false;
		const [problem] = lineProblems(broken[0], texts);
		if (problem === "product") {
			toggleDetails(broken[0].id!, true);
			setFocus({ cell: problem, id: broken[0].id! });
		} else goToLine(broken[0].id!, problem);
		return true;
	}, [goToLine, toggleDetails]);

	const flagAmounts = useCallback((id: string) => {
		if (hasUnreadable(id, current.current.unreadable))
			setFlagged((before) => new Set(before).add(id));
	}, []);
	// The message makes the line taller. Waiting keeps a button below from moving while it is pressed.
	const leaveAmount = useCallback((id: string) => setTimeout(flagAmounts, 250, id), [flagAmounts]);
	const pendingPaste = Boolean(paste.text.trim());
	// What a blocked save reported. Any change to the receipt clears it.
	const situation = JSON.stringify([amountMinor, discountMinor, items, pendingPaste]);
	const [blocked, setBlocked] = useState<{ message: string; situation: string } | null>(null);
	const shownError = blocked?.situation === situation ? blocked.message : error;

	function check({ allowUnfinished } = { allowUnfinished: false }): boolean {
		const block = (message: string, target?: string) => {
			setBlocked({ message, situation });
			if (target) root.current?.querySelector<HTMLElement>(target)?.focus();
			return false;
		};
		setBlocked(null);
		if (pendingPaste) {
			// A closed panel takes the focus by itself once it is back on the page.
			if (!paste.open) setPaste((before) => ({ ...before, focus: true, open: true }));
			return block(
				"Tienes líneas pegadas sin agregar. Agrégalas o descártalas.",
				"[data-paste-text]",
			);
		}
		if (allowUnfinished) return true;
		if (written.length === 0)
			return block("Agrega al menos una línea o elige otra división.", '[data-cell="label"]');
		if (showProblems()) return block("Termina las líneas marcadas antes de guardar.");
		if (totals.discountExceedsProducts)
			return block("Revisa el descuento de la boleta.", "#receipt-discount");
		if (totals.exceedsLimit)
			return block(
				"La suma supera el máximo por gasto. Revisa los precios y descuentos.",
				'[data-cell="price"]',
			);
		if (difference !== 0n)
			return block("Las líneas deben sumar el total de la boleta.", "[data-use-sum]");
		if (nobodyShares) {
			choosePeople();
			return block("Elige entre quiénes se divide la boleta.");
		}
		return true;
	}
	useImperativeHandle(ref, () => ({ check }));

	// The review page sends people here to finish the lines.
	useEffect(() => {
		if (window.location.hash !== "#itemization") return;
		const timer = setTimeout(() => {
			if (!showProblems()) root.current?.scrollIntoView({ block: "start" });
		});
		return () => clearTimeout(timer);
	}, [showProblems]);

	const changeItems = useCallback(
		(update: (items: DraftItem[]) => DraftItem[]) =>
			onChange((receipt) => ({ ...receipt, items: update(receipt.items) })),
		[onChange],
	);

	const editLine = useCallback(
		(id: string, change: (item: DraftItem) => DraftItem) =>
			changeItems((lines) => lines.map((line) => (line.id === id ? change(line) : line))),
		[changeItems],
	);

	const selectLine = useCallback((id: string, checked: boolean, range: boolean) => {
		// A checkbox can itself be the anchor when the picker was opened with Enter.
		// Changing the selection cancels that assignment, including on the anchor.
		setPicker(null);
		const lines = current.current.items.filter(
			(item) => !isBlankLine(item, current.current.unreadable),
		);
		const order = [...lines.filter((item) => !isCharge(item)), ...lines.filter(isCharge)].map(
			(item) => item.id!,
		);
		const from = range && rangeStart.current ? order.indexOf(rangeStart.current) : -1;
		const to = order.indexOf(id);
		const affected = from < 0 ? [id] : order.slice(Math.min(from, to), Math.max(from, to) + 1);
		rangeStart.current = id;
		setRemoved([]);
		setSelected((before) => {
			const next = new Set(before);
			for (const line of affected)
				if (checked) next.add(line);
				else next.delete(line);
			return next;
		});
	}, []);

	const removeLines = useCallback(
		(ids: string[]) => {
			const before = current.current.items;
			const gone = before.flatMap((item, index) =>
				ids.includes(item.id!) ? [{ index, item }] : [],
			);
			changeItems((lines) => lines.filter((line) => !ids.includes(line.id!)));
			setSelected(new Set());
			const worthUndoing = gone.filter(
				({ item }) => !isBlankLine(item, current.current.unreadable),
			);
			setRemoved(worthUndoing);
			if (worthUndoing.length)
				setAnnouncement(`Quitaste ${countLines(worthUndoing.length)}. Puedes deshacerlo.`);
			// The button that had the focus is gone. The next one like it does not open a phone keyboard.
			const next = before[gone.at(-1)!.index + 1] ?? before[gone[0].index - 1] ?? null;
			if (ids.length === 1 && next) goToLine(next.id!, "remove");
			else root.current?.querySelector<HTMLElement>("[data-select-all]")?.focus();
		},
		[changeItems, goToLine],
	);
	const removeLine = useCallback((id: string) => removeLines([id]), [removeLines]);

	const togglePicker = useCallback((anchor: HTMLElement, ids: string[], bulk: boolean) => {
		afterPicker.current = anchor;
		setPicker((open) => (open?.anchor === anchor ? null : { anchor, bulk, ids }));
	}, []);
	const openLinePicker = useCallback(
		(id: string, anchor: HTMLElement) => togglePicker(anchor, [id], false),
		[togglePicker],
	);
	const closePicker = useCallback(() => setPicker(null), []);

	// Closing the picker leaves the focus nowhere, unless the click that closed it took it elsewhere.
	// The browser moves the focus after reporting the press, so this waits for it.
	useEffect(() => {
		if (picker) return;
		const timer = setTimeout(() => {
			if (document.activeElement === document.body)
				afterPicker.current?.focus({ preventScroll: true });
			afterPicker.current = null;
		});
		return () => clearTimeout(timer);
	}, [picker]);

	/** Between the bars that stay over the lines. The chosen-lines bar itself is always in sight. */
	const visibleArea = useCallback(() => {
		const { clientHeight } = document.documentElement;
		if (!picker || toolbar.current?.contains(picker.anchor))
			return { bottom: clientHeight, top: 0 };
		return {
			bottom: Math.min(
				clientHeight,
				summary.current?.getBoundingClientRect().top ?? Number.POSITIVE_INFINITY,
			),
			top: Math.max(0, toolbar.current?.getBoundingClientRect().bottom ?? 0),
		};
	}, [picker]);

	// The totals float over the lines, so they step aside as soon as someone goes back to them.
	useEffect(() => {
		if (!peopleOpen) return;
		const closeFromOutside = (event: Event) => {
			if (!summary.current?.contains(event.target as Node)) setPeopleOpen(false);
		};
		const closeWithEscape = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape") return;
			setPeopleOpen(false);
			summary.current?.querySelector<HTMLElement>("[data-people-toggle]")?.focus();
		};
		document.addEventListener("pointerdown", closeFromOutside);
		document.addEventListener("focusin", closeFromOutside);
		document.addEventListener("keydown", closeWithEscape);
		return () => {
			document.removeEventListener("pointerdown", closeFromOutside);
			document.removeEventListener("focusin", closeFromOutside);
			document.removeEventListener("keydown", closeWithEscape);
		};
	}, [peopleOpen]);

	function undoRemoval() {
		changeItems((lines) => {
			const restored = [...lines];
			for (const { index, item } of removed)
				restored.splice(Math.min(index, restored.length), 0, item);
			return restored;
		});
		setAnnouncement(
			removed.length === 1 ? "La línea volvió a la boleta." : "Las líneas volvieron a la boleta.",
		);
		setRemoved([]);
		setFocus({ cell: "label", id: removed[0].item.id! });
	}

	function addLine(charge: boolean) {
		const existing = items.findLast((item) => isCharge(item) === charge);
		if (existing && isBlankLine(existing, unreadable))
			return setFocus({ cell: "label", id: existing.id! });
		if (items.length >= MAX_RECEIPT_LINES) return;
		const line = blankLine(charge);
		changeItems((lines) => [...lines, line]);
		setRemoved([]);
		setFocus({ cell: "label", id: line.id! });
	}

	function assignPeople(people: string[] | undefined) {
		if (!picker) return;
		const { anchor, bulk, ids } = picker;
		changeItems((lines) =>
			lines.map((line) => (ids.includes(line.id!) ? { ...line, participantIds: people } : line)),
		);
		setPicker(null);
		if (!bulk) return;
		setSelected(new Set());
		setAnnouncement(`${countLines(ids.length)} con personas asignadas.`);
		// The toolbar goes back to its first state, without the button that opened this.
		if (toolbar.current?.contains(anchor))
			afterPicker.current = toolbar.current.querySelector<HTMLElement>("[data-select-all]");
	}

	function moveToGroup() {
		const toCharge = chosen.some((item) => !isCharge(item));
		const type = toCharge ? ("charge" as const) : undefined;
		changeItems((lines) =>
			lines.map((line) => (chosenIds.has(line.id!) ? { ...line, type } : line)),
		);
		setSelected(new Set());
		setAnnouncement(
			`${countLines(chosen.length)} en ${toCharge ? "los cargos" : "los productos"}.`,
		);
		root.current?.querySelector<HTMLElement>("[data-select-all]")?.focus();
	}

	function addPasted({ discountMinor: discount, items: lines, totalMinor }: PastedReceipt) {
		onChange((receipt) => ({
			discountMinor: discount ? (receipt.discountMinor ?? 0) + discount : receipt.discountMinor,
			items: [...receipt.items.filter((item) => !isBlankLine(item, unreadable)), ...lines],
		}));
		if (totalMinor) onAmountChange(totalMinor);
		setRemoved([]);
		setAnnouncement(`Agregaste ${countLines(lines.length)}.`);
	}

	function pasteInto(event: ClipboardEvent<HTMLElement>) {
		const target = event.target as HTMLElement;
		if (target instanceof HTMLTextAreaElement) return;
		const text = event.clipboardData.getData("text/plain");
		// A spreadsheet also puts a picture of the cells in the clipboard, so the text goes first.
		if (/\S[^\n]*\n[^\n]*\S/.test(text) && target.dataset.cell === "label") {
			event.preventDefault();
			setPaste((before) => ({
				focus: true,
				open: true,
				text: [before.text, text].filter((part) => part.trim()).join(PASTE_SEPARATOR),
			}));
			return;
		}
		const image = Array.from(event.clipboardData.files).find((file) =>
			file.type.startsWith("image/"),
		);
		if (text || !image) return;
		event.preventDefault();
		if (onAttach) {
			setBlocked(null);
			onAttach(image);
		} else
			setBlocked({
				message:
					"No se adjuntó la imagen. Termina el guardado o resuelve los cambios pendientes y vuelve a pegarla.",
				situation,
			});
	}

	function handleKeys(event: KeyboardEvent<HTMLElement>) {
		const target = event.target as HTMLElement;
		if (!(target instanceof HTMLInputElement) || event.nativeEvent.isComposing) return;
		// Enter moves through the receipt. It never sends the form.
		if (event.key === "Enter") event.preventDefault();
		const { cell } = target.dataset;
		const id = target.closest<HTMLElement>("[data-line]")?.dataset.line;
		const line = items.find((item) => item.id === id);
		if (!cell || !line || event.altKey || event.ctrlKey || event.metaKey) return;
		const group = isCharge(line) ? charges : products;
		const index = group.indexOf(line);
		if (event.key === "ArrowUp" || event.key === "ArrowDown") {
			const next = group[index + (event.key === "ArrowDown" ? 1 : -1)];
			if (!next) return;
			event.preventDefault();
			goToLine(next.id!, cell);
			return;
		}
		if (event.key !== "Enter") return;
		if (cell === "select") {
			// The bar with the same action is at the top, far from a line at the end of the receipt.
			if (selected.has(line.id!))
				togglePicker(
					target,
					chosen.map((item) => item.id!),
					true,
				);
			return;
		}
		// Moving on from an amount that cannot be read would leave the mistake behind.
		if (unreadable[target.id] !== undefined) {
			flagAmounts(line.id!);
			setAnnouncement(describeProblems(line, unreadable));
			return;
		}
		if (cell === "label") goToLine(line.id!, "price");
		else if (group[index + 1]) goToLine(group[index + 1].id!, "label");
		else addLine(isCharge(line));
	}

	const row = (item: DraftItem, index: number) => (
		<ReceiptLineRow
			detailsOpen={openDetails.has(item.id!)}
			flagged={flagged.has(item.id!)}
			item={item}
			key={item.id}
			number={index + 1}
			onAmountLeft={leaveAmount}
			onDetails={toggleDetails}
			onEdit={editLine}
			onPeople={openLinePicker}
			onRemove={removeLine}
			onSelect={selectLine}
			onUnreadable={onUnreadable}
			peopleNames={
				item.participantIds
					? participants
							.filter((person) => item.participantIds?.includes(person.id))
							.map((person) => person.name)
							.join(", ") || "nadie"
					: "todos"
			}
			peopleSummary={summarizePeople(item.participantIds, participants)}
			pickerOpen={picker?.bulk === false && picker.ids[0] === item.id}
			selected={chosenIds.has(item.id!)}
			selectionHintId="receipt-selection-hint"
			unreadable={hasUnreadable(item.id!, unreadable) ? unreadable : undefined}
		/>
	);

	const sharing = participants.filter(
		(person) =>
			participantIds.includes(person.id) ||
			previousShares?.[person.id] ||
			items.some((item) => item.participantIds?.includes(person.id)),
	);
	const pickerLines = items.filter((item) => picker?.ids.includes(item.id!));
	const peopleKeys = new Set(
		pickerLines.map((item) => item.participantIds && [...item.participantIds].sort().join()),
	);
	const defaultNames = useMemo(
		() =>
			participants
				.filter((person) => participantIds.includes(person.id))
				.map((person) => person.name)
				.join(", ") || "Nadie elegido todavía",
		[participantIds, participants],
	);
	// The smallest three-column summary leaves about 6rem per person. Longer
	// amounts need the full-width list, including the old share when editing.
	const showInline =
		sharing.length <= 3 &&
		sharing.every(
			({ id }) =>
				formatMoney(totals.shares[id] ?? 0).length <= 11 &&
				formatMoney(previousShares?.[id] ?? 0).length <= 9,
		);
	const onlyCharges = chosen.length > 0 && chosen.every(isCharge);
	// The first thing to fix, next to the status. Choosing it goes there.
	const pendingFix = unfinished.length
		? `${countLines(unfinished.length)} sin terminar`
		: discountInvalid
			? "Revisar el descuento"
			: nobodyShares
				? "Elegir personas"
				: null;
	function goToFix() {
		if (unfinished.length) showProblems();
		else if (discountInvalid) document.getElementById(RECEIPT_DISCOUNT_ID)?.focus();
		else choosePeople();
	}

	return (
		<div
			className="grid min-w-0 scroll-mt-4 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_18.5rem] 2xl:grid-cols-[minmax(0,1fr)_25rem]"
			id="itemization"
			onKeyDown={handleKeys}
			onPaste={pasteInto}
			ref={root}
		>
			<section
				aria-labelledby="receipt-lines-title"
				className="border-line bg-paper shadow-card @container min-w-0 overflow-clip rounded-[1.75rem] border"
			>
				<h2 className="sr-only" id="receipt-lines-title">
					Líneas de la boleta
				</h2>
				<p hidden id="receipt-selection-hint">
					Presiona Enter para asignar personas a las líneas seleccionadas.
				</p>
				<div
					className="bg-paper border-line-strong sticky top-0 z-20 border-b px-2 pt-1.5 sm:px-4 [@media(max-height:30rem)]:static"
					ref={toolbar}
				>
					<div className="flex min-h-13 items-center gap-1">
						<label className="grid size-11 shrink-0 cursor-pointer place-items-center @xl:w-9">
							<input
								aria-label={chosen.length ? "Quitar la selección" : "Seleccionar todas las líneas"}
								checked={chosen.length > 0}
								className="accent-accent size-4.5 cursor-pointer"
								data-select-all
								disabled={written.length === 0}
								onChange={() => {
									setPicker(null);
									setRemoved([]);
									setSelected(chosen.length ? new Set() : new Set(written.map((item) => item.id!)));
								}}
								ref={(input) => {
									if (input)
										input.indeterminate = chosen.length > 0 && chosen.length < written.length;
								}}
								type="checkbox"
							/>
						</label>
						<p className="min-w-0 flex-1 truncate px-1 text-sm">
							{chosen.length ? (
								<strong>
									{chosen.length}
									<span className="@max-md:sr-only">
										{chosen.length === 1 ? " seleccionada" : " seleccionadas"}
									</span>
								</strong>
							) : removed.length ? (
								<>
									<span className="@max-[20rem]:sr-only">Quitaste </span>
									<span aria-hidden className="@[20rem]:hidden">
										−
									</span>
									{removed.length}
								</>
							) : (
								<strong>{countLines(written.length)}</strong>
							)}
						</p>
						{chosen.length ? (
							<>
								<Button
									aria-expanded={Boolean(picker?.bulk)}
									aria-haspopup="dialog"
									className="shrink-0 px-4"
									onClick={(event) =>
										togglePicker(
											event.currentTarget,
											chosen.map((item) => item.id!),
											true,
										)
									}
								>
									<UsersRound aria-hidden size={16} />
									<span className="@max-[16rem]:sr-only">
										Asignar<span className="@max-xl:sr-only"> personas</span>
									</span>
								</Button>
								<Button
									className="@max-lg:size-11 @max-lg:shrink-0 @max-lg:p-0 @lg:px-3"
									onClick={moveToGroup}
									title={onlyCharges ? "Pasar a productos" : "Pasar a cargos"}
									variant="ghost"
								>
									<Truck aria-hidden size={17} />
									<span className="@max-lg:sr-only">
										{onlyCharges ? "Es producto" : "Es cargo"}
									</span>
								</Button>
								<Button
									className="@max-lg:size-11 @max-lg:shrink-0 @max-lg:p-0 @lg:px-3"
									onClick={() => removeLines(chosen.map((item) => item.id!))}
									title="Quitar seleccionadas"
									variant="ghost"
								>
									<Trash2 aria-hidden size={17} />
									<span className="@max-lg:sr-only">Quitar</span>
								</Button>
							</>
						) : (
							<>
								{removed.length ? (
									<Button
										className="shrink-0 px-3 @max-md:size-11 @max-md:p-0"
										onClick={undoRemoval}
										title="Deshacer"
										variant="ghost"
									>
										<Undo2 aria-hidden size={16} />
										<span className="@max-md:sr-only">Deshacer</span>
									</Button>
								) : null}
								{original && !wide ? (
									<Button
										className="min-w-11 shrink-0 px-2 @max-[21rem]:px-1 @sm:px-3"
										onClick={() => setOriginalOpen(true)}
										variant="ghost"
									>
										<ScanEye aria-hidden size={17} />
										<span
											className={removed.length ? "@max-[34rem]:sr-only" : "@max-[20rem]:sr-only"}
										>
											Original
										</span>
									</Button>
								) : null}
								<Button
									aria-expanded={paste.open}
									className="min-w-11 shrink-0 px-2 @max-[21rem]:px-1 @sm:px-3"
									onClick={() =>
										setPaste((before) => ({ ...before, focus: true, open: !before.open }))
									}
									variant="ghost"
								>
									<span className="relative">
										<ClipboardPaste aria-hidden size={17} />
										{/* Closed with text inside. The mark takes no room, so nothing moves. */}
										{pendingPaste && !paste.open ? (
											<span
												aria-hidden
												className="bg-pending-strong ring-paper absolute -top-1 -right-1 size-2 rounded-full ring-2"
											/>
										) : null}
									</span>
									<span
										className={removed.length ? "@max-[20rem]:sr-only" : "@max-[14rem]:sr-only"}
									>
										Pegar<span className="@max-lg:sr-only"> líneas</span>
										{pendingPaste && !paste.open ? (
											<span className="sr-only">, hay texto sin agregar</span>
										) : null}
									</span>
								</Button>
							</>
						)}
					</div>
					<div
						aria-hidden
						className={cn(LINE_GRID, "text-ink-muted hidden pb-1.5 text-xs @[39rem]:grid")}
					>
						<span className="col-start-2 px-2">Nombre</span>
						<span className="px-2 text-right">Precio</span>
						<span className="px-2 text-right">Descuento</span>
						<span className="px-2">Para</span>
					</div>
				</div>

				<div className="px-2 pb-5 sm:px-4">
					{paste.open ? (
						<ReceiptPaste
							capacity={MAX_RECEIPT_LINES - written.length}
							currentDiscountMinor={unreadableDiscount === undefined ? (discountMinor ?? 0) : null}
							currentTotalMinor={amountMinor}
							focusOnMount={Boolean(paste.focus)}
							onAdd={addPasted}
							onClose={() => setPaste({ open: false, text: "" })}
							onTextChange={(text) => setPaste((before) => ({ ...before, text }))}
							participants={participants}
							text={paste.text}
						/>
					) : null}

					{products.length ? (
						<ol aria-label="Productos">{products.map(row)}</ol>
					) : (
						<p className="text-ink-muted px-2 py-5 text-sm leading-6">
							Escribe cada producto con su precio o pega varias líneas de una vez.
						</p>
					)}
					<div className="border-line border-t pt-1">
						<Button
							className="text-accent-strong hover:text-accent-strong px-3"
							disabled={items.length >= MAX_RECEIPT_LINES}
							onClick={() => addLine(false)}
							variant="ghost"
						>
							<Plus aria-hidden size={17} /> Agregar producto
						</Button>
					</div>

					<h3 className="mt-5 px-2 text-sm font-semibold">Cargos</h3>
					<p className="text-ink-muted mb-1 px-2 text-xs leading-5">
						Despacho, propina u otros. No reciben el descuento de la boleta.
					</p>
					{charges.length ? (
						<ol aria-label="Cargos" className="border-line border-t">
							{charges.map(row)}
						</ol>
					) : null}
					<div className="border-line border-t pt-1">
						<Button
							className="text-accent-strong hover:text-accent-strong px-3"
							disabled={items.length >= MAX_RECEIPT_LINES}
							onClick={() => addLine(true)}
							variant="ghost"
						>
							<Plus aria-hidden size={17} /> Agregar cargo
						</Button>
					</div>

					<dl className="border-line-strong mt-6 grid gap-2 border-t px-2 pt-4 text-sm @xl:ml-auto @xl:max-w-md">
						<Total label="Productos" value={formatMoney(totals.productsMinor)} />
						{totals.lineDiscountsMinor ? (
							<Total
								label="Descuentos de productos"
								value={`−${formatMoney(totals.lineDiscountsMinor)}`}
							/>
						) : null}
						<div className="flex flex-wrap items-center justify-between gap-x-4">
							<dt>
								<label htmlFor="receipt-discount">Descuento de la boleta</label>
							</dt>
							<dd className="w-60 max-w-full">
								<MoneyInput
									aria-describedby="receipt-discount-hint"
									aria-invalid={totals.discountExceedsProducts || discountMistaken}
									className="border-line-strong bg-paper placeholder:text-ink-muted focus:border-accent focus:ring-accent/15 aria-invalid:border-danger min-h-11 w-full min-w-0 scroll-mt-28 scroll-mb-40 rounded-xl border pr-3 text-base outline-none focus:ring-3"
									discount
									id={RECEIPT_DISCOUNT_ID}
									onBlur={() => setDiscountLeft(unreadableDiscount !== undefined)}
									onValueChange={(value, text) => {
										onUnreadable(RECEIPT_DISCOUNT_ID, text);
										onChange((receipt) => ({ ...receipt, discountMinor: value }));
									}}
									placeholder="0"
									unreadable={unreadableDiscount}
									value={discountMinor || null}
								/>
							</dd>
							<dd
								className={cn(
									"mt-1 w-full text-xs leading-5",
									totals.discountExceedsProducts || discountMistaken
										? "text-danger"
										: "text-ink-muted",
								)}
								id="receipt-discount-hint"
							>
								{discountMistaken
									? "Escribe el descuento en pesos enteros, como 1.290."
									: totals.discountExceedsProducts
										? "Supera lo que suman los productos. Revisa el monto."
										: "Se reparte entre los productos según su precio."}
							</dd>
						</div>
						<Total label="Cargos" value={formatMoney(totals.chargesMinor)} />
						<Total
							label="Suma de las líneas"
							strong
							value={sharesUnknown ? "Por revisar" : formatMoney(totals.sumMinor)}
						/>
						<Total
							label="Total de la boleta"
							strong
							value={amountMinor ? formatMoney(amountMinor) : "Sin indicar"}
						/>
					</dl>
					<div className="mt-2 flex min-h-11 items-center justify-end px-2">
						{totals.sumMinor > 0 && difference !== 0n && !unreadableAmount && !sharesUnknown ? (
							<Button
								className="px-4"
								data-use-sum
								onClick={() => onAmountChange(Number(totals.sumMinor))}
								variant="secondary"
							>
								Usar {formatMoney(totals.sumMinor)} como total
							</Button>
						) : null}
					</div>
				</div>

				{/* On a phone it rests on the navigation, and the part below hides the lines behind it. */}
				<div
					className="bg-paper border-line-strong after:bg-paper sticky bottom-[calc(5.75rem+env(safe-area-inset-bottom))] z-20 border-t px-4 py-2 after:absolute after:inset-x-0 after:top-full after:h-40 lg:bottom-0 [@media(max-height:30rem)]:static"
					ref={summary}
				>
					{peopleOpen ? (
						<div
							aria-label="Total por persona"
							className={cn(
								"border-line-strong bg-paper shadow-card focus-visible:outline-accent absolute right-2 bottom-full z-10 mb-2 max-h-[50dvh] w-[min(22rem,calc(100%-1rem))] overflow-y-auto rounded-2xl border p-4 focus-visible:outline-2",
								showInline && "@xl:hidden",
							)}
							id="receipt-people"
							role="region"
							tabIndex={0}
						>
							<PeopleTotals
								people={sharing}
								previousShares={previousShares}
								shares={showShares ? totals.shares : null}
							/>
						</div>
					) : null}
					{shownError ? (
						<p className="text-danger pt-1 pb-1.5 text-sm font-semibold" role="alert">
							{shownError}
						</p>
					) : null}
					<div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1">
						<div className="min-w-0 flex-[1_1_min-content] text-sm wrap-break-word @max-[14rem]:basis-full">
							<p
								className={cn(
									"flex min-w-0 items-start gap-1.5 font-semibold",
									balanced
										? "text-positive-strong"
										: totals.discountExceedsProducts || (amountMinor > 0 && difference < 0)
											? "text-danger"
											: "text-ink",
								)}
							>
								{balanced ? (
									<CircleCheck aria-hidden className="mt-0.5 shrink-0" size={16} />
								) : null}
								<span className="min-w-0">{status}</span>
							</p>
							{pendingFix ? (
								<button
									className="text-pending-strong focus-visible:outline-accent inline-flex min-h-6 items-center gap-1.5 rounded text-left text-xs font-semibold underline underline-offset-2 focus-visible:outline-2"
									onClick={goToFix}
									type="button"
								>
									<CircleAlert aria-hidden className="shrink-0" size={14} />
									{pendingFix}
								</button>
							) : (
								<p className="text-ink-muted min-h-6 text-xs leading-5">
									<span className="@max-sm:sr-only">Suma </span>
									{formatMoney(totals.sumMinor)}
									{amountMinor && difference !== 0n ? ` de ${formatMoney(amountMinor)}` : ""}
								</p>
							)}
						</div>
						{showInline ? (
							<div className="hidden max-w-[62%] @xl:block">
								<PeopleTotals
									inline
									people={sharing}
									previousShares={previousShares}
									shares={showShares ? totals.shares : null}
								/>
							</div>
						) : null}
						<Button
							aria-controls={peopleOpen ? "receipt-people" : undefined}
							aria-expanded={peopleOpen}
							className={cn("ml-auto shrink-0 px-3 @sm:px-4", showInline && "@xl:hidden")}
							data-people-toggle
							onClick={() => setPeopleOpen(!peopleOpen)}
							variant="secondary"
						>
							Por persona
							<ChevronUp
								aria-hidden
								className={cn("transition-transform", peopleOpen && "rotate-180")}
								size={16}
							/>
						</Button>
					</div>
				</div>
				<p className="sr-only" role="status">
					{announcement}
				</p>
			</section>

			<aside
				aria-label="Boleta original"
				className="sticky top-4 hidden h-[calc(100dvh-2rem)] max-h-[60rem] min-w-0 xl:block"
			>
				{!wide ? null : original ? (
					<ReceiptOriginalView className="h-full" original={original} />
				) : (
					<AttachOriginal onAttach={onAttach} />
				)}
			</aside>
			{original ? (
				<Dialog
					onClose={() => setOriginalOpen(false)}
					open={originalOpen && !wide}
					title="Boleta original"
				>
					<ReceiptOriginalView
						className="h-[70dvh]"
						onMove={setOriginalPlace}
						original={original}
						place={originalPlace}
					/>
				</Dialog>
			) : null}

			{picker && pickerLines.length ? (
				<PeoplePicker
					anchor={picker.anchor}
					defaultNames={defaultNames}
					key={picker.ids.join()}
					mixed={peopleKeys.size > 1}
					onCancel={closePicker}
					onConfirm={assignPeople}
					participants={participants}
					title={
						picker.bulk
							? `${countLines(pickerLines.length)} para…`
							: `${pickerLines[0].label || "Esta línea"} es para…`
					}
					value={pickerLines[0].participantIds}
					visibleArea={visibleArea}
				/>
			) : null}
		</div>
	);
}

function Total({
	label,
	strong = false,
	value,
}: {
	label: string;
	strong?: boolean;
	value: string;
}) {
	return (
		<div
			className={cn(
				"flex flex-wrap items-baseline justify-between gap-x-4",
				strong && "font-semibold",
			)}
		>
			<dt className="min-w-0 wrap-break-word">{label}</dt>
			<dd className="ml-auto min-w-0 wrap-break-word">{value}</dd>
		</div>
	);
}

function PeopleTotals({
	inline = false,
	people,
	previousShares,
	shares,
}: {
	inline?: boolean;
	people: Participant[];
	previousShares?: Record<string, number>;
	/** `null` while the receipt cannot be divided. */
	shares: Record<string, number> | null;
}) {
	if (people.length === 0)
		return (
			<p className="text-ink-muted text-sm leading-5">
				Elige entre quiénes se divide para ver cada parte.
			</p>
		);
	return (
		<dl
			aria-label="Lo que le toca a cada persona"
			className={cn("grid text-sm", inline ? "auto-cols-fr grid-flow-col gap-5" : "gap-2.5")}
		>
			{people.map((person) => {
				const amount = shares && (shares[person.id] ?? 0);
				const before = previousShares?.[person.id] ?? 0;
				return (
					<div
						className={cn(
							"min-w-0",
							!inline && "flex flex-wrap items-baseline justify-between gap-x-4",
						)}
						key={person.id}
					>
						<dt
							className={cn("text-ink-muted min-w-0 wrap-break-word", inline && "truncate text-xs")}
							title={person.name}
						>
							{person.name}
						</dt>
						<dd
							className={cn(
								"min-w-0 font-semibold wrap-break-word",
								!inline && "ml-auto text-right",
							)}
						>
							{amount === null ? "Por revisar" : formatMoney(amount)}
							{previousShares && before !== amount ? (
								<span className="text-ink-muted block text-xs font-normal">
									antes {formatMoney(before)}
								</span>
							) : null}
						</dd>
					</div>
				);
			})}
		</dl>
	);
}

/** Beside the lines on wide screens, where the original will be. */
function AttachOriginal({ onAttach }: { onAttach?: (file: File) => void }) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<div className="border-line-strong grid h-64 place-content-center justify-items-center gap-4 rounded-[1.75rem] border border-dashed p-6 text-center">
			<p className="text-ink-muted max-w-60 text-sm leading-6">
				Adjunta la boleta para verla aquí mientras copias las líneas.
			</p>
			<input
				accept={RECEIPT_CONTENT_TYPES.join(",")}
				aria-hidden
				className="hidden"
				disabled={!onAttach}
				onChange={(event) => {
					const file = event.target.files?.[0];
					event.target.value = "";
					if (file) onAttach?.(file);
				}}
				ref={input}
				tabIndex={-1}
				type="file"
			/>
			<Button disabled={!onAttach} onClick={() => input.current?.click()} variant="secondary">
				<FileUp aria-hidden size={17} /> Elegir boleta
			</Button>
		</div>
	);
}
