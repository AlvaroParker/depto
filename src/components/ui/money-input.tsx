"use client";

import { type InputHTMLAttributes, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/util/cn";

interface MoneyInputProps extends Omit<
	InputHTMLAttributes<HTMLInputElement>,
	"onChange" | "prefix" | "type" | "value"
> {
	onValueChange: (value: number | null) => void;
	/** Shown inside the field, such as "$" or "−". */
	prefix?: string;
	value: number | null;
}

const thousands = new Intl.NumberFormat("es-CL");

/** Whole pesos. Reads `$1.290` or `1290`, and groups the digits once the person leaves the field. */
export function MoneyInput({
	className,
	onBlur,
	onFocus,
	onValueChange,
	prefix,
	value,
	...props
}: MoneyInputProps) {
	const input = useRef<HTMLInputElement>(null);
	const [editing, setEditing] = useState(false);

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
				className={cn("text-right", prefix && "pl-6", className)}
				inputMode="numeric"
				onBlur={(event) => {
					setEditing(false);
					onBlur?.(event);
				}}
				onChange={(event) => {
					// Cents do not exist in CLP: whatever follows a decimal comma is dropped.
					const digits = event.target.value.replace(/,.*$/, "").replaceAll(/\D/g, "").slice(0, 12);
					onValueChange(digits ? Number(digits) : null);
				}}
				onFocus={(event) => {
					setEditing(true);
					onFocus?.(event);
				}}
				ref={input}
				type="text"
				value={value === null ? "" : editing ? String(value) : thousands.format(value)}
				{...props}
			/>
		</span>
	);
}
