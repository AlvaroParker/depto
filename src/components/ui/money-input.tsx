"use client";

import { type InputHTMLAttributes, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/util/cn";
import { parseClpAmount } from "@/lib/util/clp-input";

interface MoneyInputProps extends Omit<
	InputHTMLAttributes<HTMLInputElement>,
	"onChange" | "prefix" | "type" | "value"
> {
	/** Subtracts: a minus written before the amount only repeats what the field already says. */
	discount?: boolean;
	/** `unreadable` is what was written when it is not a whole amount in pesos. */
	onValueChange: (value: number | null, unreadable?: string) => void;
	/** Text kept from before that is not an amount. It is shown exactly as it was written. */
	unreadable?: string;
	value: number | null;
}

const thousands = new Intl.NumberFormat("es-CL");

/**
 * Whole pesos. Reads `$1.290` or `1290`, and groups the digits once the person leaves the field.
 * Anything else stays as written, because dropping its punctuation would make up another amount.
 */
export function MoneyInput({
	className,
	discount = false,
	onBlur,
	onFocus,
	onValueChange,
	unreadable,
	value,
	...props
}: MoneyInputProps) {
	const input = useRef<HTMLInputElement>(null);
	/** What is being typed. It stays verbatim until the person leaves the field. */
	const [typed, setTyped] = useState<string | null>(null);
	const editing = typed !== null;
	const prefix = discount ? (value || unreadable ? "−" : null) : "$";

	// Reaching the field by keyboard selects the amount, so typing replaces it.
	useLayoutEffect(() => {
		if (editing) input.current?.select();
	}, [editing]);

	return (
		<span className="relative block min-w-0">
			{prefix ? (
				<span
					aria-hidden
					className="text-ink-faint pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-sm"
				>
					{prefix}
				</span>
			) : null}
			<input
				autoComplete="off"
				className={cn("pl-6 text-right tabular-nums", className)}
				inputMode="numeric"
				onBlur={(event) => {
					// Switching tabs blurs the window while this input stays active.
					// Keep the text, selection and unfinished edit until focus moves.
					if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) return;
					setTyped(null);
					onBlur?.(event);
				}}
				onChange={(event) => {
					const text = event.target.value;
					setTyped(text);
					if (!text.trim()) return onValueChange(null);
					const amount = discount ? text.replace(/^\s*[-−–]/, "") : text;
					const pesos = amount.trim() ? parseClpAmount(amount) : null;
					onValueChange(pesos, pesos === null ? text : undefined);
				}}
				onFocus={(event) => {
					if (editing) return;
					setTyped(unreadable ?? (value === null ? "" : String(value)));
					onFocus?.(event);
				}}
				ref={input}
				type="text"
				value={typed ?? unreadable ?? (value === null ? "" : thousands.format(value))}
				{...props}
			/>
		</span>
	);
}
