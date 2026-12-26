"use client";

import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { MoneyInput } from "@/components/ui/money-input";
import type { DraftItem } from "@/lib/types/expense-draft";
import {
	compactProduct,
	type DraftProduct,
	MAX_PACKAGE_COUNT,
	PRODUCT_UNITS,
	productIssues,
	type ProductUnit,
} from "@/lib/types/product";
import { cn } from "@/lib/util/cn";
import { formatMoney } from "@/lib/util/format";
import {
	derivePrices,
	formatDerivedPrices,
	formatMilli,
	formatQuantity,
	parseMeasure,
	referenceUnit,
	reportedTotal,
	unitLabel,
} from "@/lib/util/product-measure";
import {
	amountFieldId,
	firstUnreadableDetail,
	linePrice,
	type UnreadableAmounts,
} from "@/lib/util/receipt-lines";

const control =
	"border-control bg-paper text-ink focus:border-accent focus:ring-accent/15 aria-invalid:border-danger min-h-11 w-full min-w-0 scroll-mt-28 scroll-mb-40 rounded-lg border px-2.5 text-base outline-none focus:ring-3 @[39rem]:text-sm!";

type Field = keyof DraftProduct;

interface ProductDetailsProps {
	/** The line was reported as unfinished, so every problem is shown. */
	flagged: boolean;
	id: string;
	item: DraftItem;
	name: string;
	onChange: (product: DraftProduct) => void;
	onClose: () => void;
	onRemove: () => void;
	onUnreadable: (field: string, text: string | undefined) => void;
	unreadable: UnreadableAmounts;
}

/**
 * The optional details of one product, below its line. It is not a dialog: the original receipt has
 * to stay in sight while someone copies from it.
 */
export function ProductDetails({
	flagged,
	id,
	item,
	name,
	onChange,
	onClose,
	onRemove,
	onUnreadable,
	unreadable,
}: ProductDetailsProps) {
	const product = item.product ?? {};
	const invalidDetail = firstUnreadableDetail(item.id!, unreadable);
	// A code is wrong until its last digit, so problems wait until the person leaves the field.
	const [visited, setVisited] = useState<ReadonlySet<Field>>(new Set());
	const issues = new Map(productIssues(compactProduct(product) ?? {}).map((i) => [i.field, i]));
	const change = (changes: DraftProduct) => onChange({ ...product, ...changes });
	const quantityUnit = product.quantityUnit ?? "un";
	const packageSizeUnit = product.packageSizeUnit ?? "g";
	const derived = invalidDetail
		? ""
		: formatDerivedPrices(derivePrices(product, item.netAmountMinor));

	const reported = reportedTotal(product);
	const price = linePrice(item);
	// Shops round by themselves, so a peso of difference means nothing.
	const mismatch =
		!invalidDetail &&
		!issues.has("quantityMilli") &&
		reported !== null &&
		price !== null &&
		[price, item.netAmountMinor].every(
			(amount) => amount === null || Math.abs(amount - reported) > 1,
		);

	/** A missing unit is reported beside the amount it belongs to. */
	const field = (key: Field, unitKey?: Field, fieldId = `${id}-${key}`) => {
		let message = (issues.get(key) ?? (unitKey && issues.get(unitKey)))?.message;
		if (unreadable[fieldId] !== undefined) {
			if (key === "unitPriceMinor") message = "Usa pesos enteros, como 1.290.";
			else if (key === "packageCount") message = `Usa un entero de 1 a ${MAX_PACKAGE_COUNT}.`;
			else message = "Usa una medida, como 500 g.";
		}
		const error = flagged || visited.has(key) ? message : undefined;
		return {
			error,
			id: fieldId,
			props: {
				"aria-describedby": `${fieldId}-message`,
				"aria-invalid": Boolean(error),
				"data-detail": key,
				id: fieldId,
				onBlur: () => setVisited((before) => new Set(before).add(key)),
			},
		};
	};
	const quantity = field("quantityMilli", "quantityUnit", amountFieldId(item.id!, "quantity"));
	const unitPrice = field("unitPriceMinor", undefined, amountFieldId(item.id!, "unitPrice"));
	const packageSize = field("packageSizeMilli", "packageSizeUnit", amountFieldId(item.id!, "size"));
	const packageCount = field("packageCount", undefined, amountFieldId(item.id!, "count"));
	const productName = field("name");
	const brand = field("brand");
	const gtin = field("gtin");
	const merchantCode = field("merchantCode");

	return (
		<div
			aria-label={`Detalles del ${name}`}
			className="bg-paper-strong/55 border-line mt-1 mb-2 rounded-xl border p-3 @[39rem]:mx-2"
			id={id}
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				event.stopPropagation();
				onClose();
			}}
			role="group"
		>
			<div className="grid grid-cols-2 gap-x-3 gap-y-2 @max-[15rem]:grid-cols-1 @[39rem]:grid-cols-4">
				<DetailField {...quantity} hint="Ej. 2, o 0,345 en kg" label="Cantidad">
					<MeasureInput
						{...quantity.props}
						unreadable={unreadable[quantity.id]}
						onUnreadable={onUnreadable}
						onChange={(quantityMilli, unit) => change({ quantityMilli, quantityUnit: unit })}
						unit={quantityUnit}
						unitMissing={issues.has("quantityUnit")}
						unitName="Unidad de la cantidad"
						value={product.quantityMilli ?? null}
					/>
				</DetailField>
				<DetailField
					{...unitPrice}
					hint="Solo si aparece en la boleta"
					label={`Precio impreso por ${unitLabel(referenceUnit(quantityUnit))}`}
				>
					<MoneyInput
						{...unitPrice.props}
						className={cn(control, "pl-6")}
						onValueChange={(unitPriceMinor, text) => {
							onUnreadable(unitPrice.id, text);
							change({ unitPriceMinor });
						}}
						unreadable={unreadable[unitPrice.id]}
						value={product.unitPriceMinor ?? null}
					/>
				</DetailField>
				<DetailField {...packageSize} hint="Ej. 1 L, o 500 g" label="Contenido del envase">
					<MeasureInput
						{...packageSize.props}
						unreadable={unreadable[packageSize.id]}
						onUnreadable={onUnreadable}
						onChange={(packageSizeMilli, unit) =>
							change({ packageSizeMilli, packageSizeUnit: unit })
						}
						unit={packageSizeUnit}
						unitMissing={issues.has("packageSizeUnit")}
						unitName="Unidad del contenido"
						value={product.packageSizeMilli ?? null}
					/>
				</DetailField>
				<DetailField {...packageCount} hint="Ej. 6 en un pack de 6" label="Envases por pack">
					<input
						{...packageCount.props}
						autoComplete="off"
						className={cn(control, "text-right")}
						inputMode="numeric"
						onChange={(event) => {
							const text = event.target.value;
							const valid = /^\d*$/.test(text) && Number(text) <= MAX_PACKAGE_COUNT;
							onUnreadable(packageCount.id, valid ? undefined : text);
							change({ packageCount: text && valid ? Number(text) : null });
						}}
						value={unreadable[packageCount.id] ?? product.packageCount ?? ""}
					/>
				</DetailField>
				<DetailField {...productName} hint="Sin marca. Ej. Leche entera" label="Nombre común">
					<input
						{...productName.props}
						autoComplete="off"
						className={control}
						maxLength={120}
						onChange={(event) => change({ name: event.target.value })}
						value={product.name ?? ""}
					/>
				</DetailField>
				<DetailField {...brand} hint="Ej. Colún" label="Marca">
					<input
						{...brand.props}
						autoComplete="off"
						className={control}
						maxLength={80}
						onChange={(event) => change({ brand: event.target.value })}
						value={product.brand ?? ""}
					/>
				</DetailField>
				<DetailField
					{...gtin}
					hint="Los 8 a 14 dígitos del envase"
					label="Código de barras"
					wideOnPhone
				>
					<input
						{...gtin.props}
						autoComplete="off"
						className={control}
						inputMode="numeric"
						maxLength={32}
						onChange={(event) => change({ gtin: event.target.value.replaceAll(/\D/g, "") })}
						value={product.gtin ?? ""}
					/>
				</DetailField>
				<DetailField
					{...merchantCode}
					hint="SKU o código de balanza"
					label="Código de la tienda"
					wideOnPhone
				>
					<input
						{...merchantCode.props}
						autoComplete="off"
						className={control}
						maxLength={64}
						onChange={(event) => change({ merchantCode: event.target.value })}
						value={product.merchantCode ?? ""}
					/>
				</DetailField>
			</div>
			<div className="border-line mt-1 flex flex-wrap items-center justify-between gap-x-4 border-t pt-2">
				<div className="min-h-20 min-w-0 flex-1 basis-56 text-xs leading-5 @[39rem]:min-h-10">
					<p className="text-ink-muted">
						{derived ? (
							<>
								Sale a <strong className="text-ink">{derived}</strong>
								{", antes del descuento de la boleta."}
							</>
						) : (
							"Con la cantidad y el precio calculamos a cuánto sale. No cambia la división."
						)}
					</p>
					{mismatch ? (
						<p className="text-pending-strong">
							{formatQuantity(product)} a {formatMoney(product.unitPriceMinor!)} da{" "}
							{formatMoney(reported)}, no {formatMoney(price)}. Revísalos.
						</p>
					) : null}
				</div>
				<div className="-mr-2 ml-auto flex">
					{/* It keeps its place while there is nothing to remove, so the first detail moves nothing. */}
					<Button
						className={cn("px-3", !compactProduct(product) && !invalidDetail && "invisible")}
						onClick={onRemove}
						variant="ghost"
					>
						Quitar detalles
					</Button>
					<Button className="px-3" onClick={onClose} variant="ghost">
						Cerrar
					</Button>
				</div>
			</div>
		</div>
	);
}

function DetailField({
	children,
	error,
	hint,
	id,
	label,
	wideOnPhone = false,
}: {
	children: ReactNode;
	error?: string;
	hint: string;
	id: string;
	label: string;
	/** A whole barcode does not fit in half a phone. */
	wideOnPhone?: boolean;
}) {
	return (
		<div
			className={cn(
				"min-w-0",
				wideOnPhone && "col-span-2 @max-[15rem]:col-span-1 @[39rem]:col-span-1",
			)}
		>
			<label className="mb-1 block truncate text-xs font-semibold" htmlFor={id}>
				{label}
			</label>
			{children}
			{/* Two lines are kept for a message, so a problem never moves the fields below. */}
			<p
				className={cn(
					"mt-1 min-h-8 text-xs leading-4",
					wideOnPhone && "min-h-4 @[39rem]:min-h-8",
					error ? "text-danger" : "text-ink-muted",
				)}
				id={`${id}-message`}
			>
				{error ?? hint}
			</p>
		</div>
	);
}

interface MeasureInputProps {
	"aria-describedby": string;
	"aria-invalid": boolean;
	"data-detail": string;
	id: string;
	onBlur: () => void;
	onChange: (milli: number | null, unit: ProductUnit) => void;
	onUnreadable: ProductDetailsProps["onUnreadable"];
	unreadable?: string;
	unit: ProductUnit;
	/** An assistant can send an amount alone. Showing the usual unit would look like an answer. */
	unitMissing: boolean;
	unitName: string;
	value: number | null;
}

/** A quantity with its unit. The text stays as it is typed and is tidied up on leaving the field. */
function MeasureInput({
	onBlur,
	onChange,
	onUnreadable,
	unreadable,
	unit,
	unitMissing,
	unitName,
	value,
	...props
}: MeasureInputProps) {
	const [typed, setTyped] = useState<string | null>(null);
	return (
		<span className="flex min-w-0 gap-1">
			<input
				{...props}
				autoComplete="off"
				className={cn(control, "flex-1 text-right")}
				inputMode="decimal"
				onBlur={() => {
					setTyped(null);
					onBlur();
				}}
				onChange={(event) => {
					const text = event.target.value;
					const measure = parseMeasure(text, unit);
					// Dropping one invalid keystroke would turn “2x500” into “2500”.
					setTyped(text);
					onUnreadable(props.id, !measure && text.trim() ? text : undefined);
					onChange(measure?.milli ?? null, measure?.unit ?? unit);
				}}
				type="text"
				value={typed ?? unreadable ?? (value === null ? "" : formatMilli(value))}
			/>
			<select
				aria-label={unitName}
				className={cn(control, "w-16 shrink-0 px-1.5")}
				onChange={(event) => onChange(value, event.target.value as ProductUnit)}
				value={unitMissing ? "" : unit}
			>
				{unitMissing ? (
					<option disabled value="">
						–
					</option>
				) : null}
				{PRODUCT_UNITS.map((option) => (
					<option key={option} value={option}>
						{unitLabel(option)}
					</option>
				))}
			</select>
		</span>
	);
}
