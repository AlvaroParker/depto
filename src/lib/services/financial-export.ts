import "server-only";

import { RECEIPT_EXTENSION_BY_TYPE, type ReceiptContentType } from "@/lib/const/receipts";
import type { ExportRow, FinancialExport } from "@/lib/db/financial-export";
import type { AllocatedReceipt } from "@/lib/types/itemization";
import { receiptDiscount } from "@/lib/util/receipt-lines";
import type { Product } from "@/lib/types/product";
import { formatMilli } from "@/lib/util/product-measure";

function cell(value: ExportRow[string]) {
	if (value === null) return "";
	if (typeof value === "number") return String(value);
	// Quoting alone doesn't prevent spreadsheets from interpreting a cell as a formula.
	const literal = /^[\s\u0000-\u001f]*[=+@\-＝＋＠－]/u.test(value) ? "'" + value : value;
	return `"${literal.replaceAll('"', '""')}"`;
}

async function* csv(rows: Iterable<ExportRow>) {
	let columns: string[] | undefined;
	for (const row of rows) {
		if (!columns) {
			columns = Object.keys(row);
			yield "\uFEFF" + columns.join(";") + "\r\n";
		}
		yield columns.map((column) => cell(row[column])).join(";") + "\r\n";
	}
}

function receipt(row: ExportRow) {
	if (!row.detalle) return null;
	const detail = JSON.parse(String(row.detalle)) as AllocatedReceipt;
	return { ...detail, discountMinor: receiptDiscount(detail) };
}

function* expenseRows(expenses: ExportRow[]) {
	for (const expense of expenses) {
		const row = { ...expense };
		delete row.detalle;
		yield { ...row, descuento_global_clp: receipt(expense)?.discountMinor ?? null };
	}
}

function productColumns(product: Product = {}): ExportRow {
	const decimal = (milli: number | undefined) => (milli === undefined ? null : formatMilli(milli));
	return {
		nombre_comun: product.name ?? null,
		marca: product.brand ?? null,
		codigo_barras: product.gtin ?? null,
		codigo_tienda: product.merchantCode ?? null,
		cantidad: decimal(product.quantityMilli),
		unidad: product.quantityUnit ?? null,
		envases_por_unidad: product.packageCount ?? null,
		contenido_envase: decimal(product.packageSizeMilli),
		unidad_contenido: product.packageSizeUnit ?? null,
		precio_unitario_impreso_clp: product.unitPriceMinor ?? null,
	};
}

function* itemRows(expenses: ExportRow[], allocations: boolean): Generator<ExportRow> {
	for (const expense of expenses) {
		for (const item of receipt(expense)?.items ?? []) {
			const ids = { gasto_id: expense.id, producto_id: item.id };
			if (allocations) {
				for (const part of item.shareAllocations) {
					yield { ...ids, participante_id: part.participantId, monto_clp: part.shareAmountMinor };
				}
			} else {
				yield {
					...ids,
					producto: item.label,
					precio_neto_clp: item.netAmountMinor,
					descuento_global_aplicado_clp: item.discountMinor,
					precio_final_clp: item.finalAmountMinor,
					tipo: item.type === "charge" ? "cargo" : "producto",
					precio_original_clp: item.originalAmountMinor ?? null,
					descuento_propio_clp: item.lineDiscountMinor ?? null,
					// New columns go last, so a spreadsheet made with an older copy keeps working.
					...productColumns(item.product),
				};
			}
		}
	}
}

async function* json(scope: FinancialExport["scope"], tables: FinancialExport["data"]) {
	yield `{"version":1,"moneda":"CLP","alcance":${JSON.stringify(scope)}`;
	for (const [name, rows] of Object.entries(tables)) {
		yield `,${JSON.stringify(name)}:[`;
		for (const [index, row] of rows.entries()) {
			const record: Record<string, unknown> = { ...row };
			if (name === "gastos" && row.detalle) record.detalle = receipt(row);
			for (const key of ["antes", "despues", "contenido"]) {
				if (typeof record[key] === "string") record[key] = JSON.parse(record[key]);
			}
			yield (index ? "," : "") + JSON.stringify(record);
		}
		yield "]";
	}
	yield "}";
}

const guide = `Abre resumen.csv para ver los saldos vigentes en pesos chilenos. Los archivos CSV
usan punto y coma y codificación UTF-8. datos.json incluye las mismas tablas, los textos
originales y el detalle de los productos dentro de cada gasto. Al importar las planillas,
elige texto para los folios y números de cliente si quieres conservar los ceros iniciales.

En el resumen, pagado es lo adelantado al comercio y consumo es la parte de cada persona.
Enviado y recibido corresponden a reembolsos. No vuelvas a sumar las transferencias ni
sus aplicaciones a las cuotas. Los pagos históricos anotados directamente en una cuota
pueden no tener una transferencia separada. Los gastos eliminados se conservan para
consulta y no se suman al resumen. Para obtener los saldos vigentes de cuotas.csv,
suma solo las filas donde gasto_eliminado esté vacío.

Las compensaciones reducen las deudas sin mover dinero. En resumen.csv,
compensado_por_pagar_clp indica cuánto bajó lo que debías y compensado_por_cobrar_clp
cuánto bajó lo que te debían. En cuotas.csv, si hay acreedor, el monto se reparte
entre reembolsado_clp (pago directo), compensado_clp, redirigido_clp y pendiente_clp.
El estado paid y la fecha en pagado indican que la cuota quedó cubierta, incluso
por compensación.
En historial.csv, reimbursedMinor es el total cubierto en ese momento. Las acciones
settlement_applied y settlement_reversed identifican los ajustes y sus reversiones.

En ajustes.csv, cada compensación (offset) o pago redirigido (redirect) tiene un id. Búscalo
en ajuste_id de lineas_ajuste.csv para ver las deudas revisadas y en acuerdos_ajuste.csv
para saber cuándo se aceptó. Solo cuentan los ajustes con fecha en aplicado
y sin fecha en revertido. Una reversión (reversal) apunta al ajuste original en
revierte_id y usa sus mismas líneas. La copia personal incluye solo las líneas en que
debías o te debían y tus propias aceptaciones.

En un pago redirigido, una sola transferencia rebaja varias cuotas. En resumen.csv,
solo quien pagó registra un envío y solo el destinatario registra un ingreso. A las
personas intermedias se les compensa lo que debían y lo que les debían. En la copia
personal, solo las dos partes ven la transferencia. Usa transferencia_id para buscarla
en transferencias.csv, donde redirigido_clp ya forma parte de aplicado_clp. No sumes
lo redirigido en cada cuota como si fueran varias transferencias. Al revertir el
ajuste, el dinero vuelve a quedar sin aplicar y conserva su fecha de pago.
Para comparar con el informe de gastos, usa la fecha y categoría del primer gasto de
la cadena para el envío y del último para la recepción. Para consultar cuándo se
movió el dinero, usa fecha_pago.

En salidas.csv figura el último día de quien dejó la casa, y en salida_historial.csv cada
cambio de esa fecha. salida_cuentas.csv reúne las últimas cuentas (bill) y los ajustes
(adjustment) propuestos, y salida_cuenta_partes.csv cuánto toma cada persona y cuándo aceptó.
Una cuenta solo genera deudas si tiene fecha en aplicada. Busca su gasto_id en la columna
id de gastos.csv. No sumes ambos montos. salida_estados.csv guarda cada estado
final tal como se revisó ese día. No es un pago ni se actualiza, y puede diferir de los
saldos de hoy. En la copia personal, las salidas de otras personas aparecen solo si
comparten una cuenta contigo, sin su historial ni sus estados finales.

cuentas.csv reúne las cuentas del mes que alguien gestionó. monto_boleta_clp es lo que cobró
el proveedor y monto_estimado_clp lo que se esperaba. pagada_al_proveedor es el día en que se
pagó fuera de Depto y no dice nada de los reembolsos. Una cuenta nunca genera deudas: si tiene
gasto_id, ya está en gastos.csv, así que no sumes ambas. salida_cuenta_id remite a
salida_cuentas.csv cuando la cuenta se repartió por días. En la copia personal están las
cuentas a tu cargo y las de gastos que compartes, sin el archivo de la boleta. En la copia de
la casa, cuenta_reparto.csv guarda la división de ese mes, con los mismos valores que
divisiones.csv, y regla_integrantes.csv las personas de cada regla en partes iguales.

En la copia personal se incluyen también los gastos en que antes participabas. Una
cuota reemplazada por una corrección puede aparecer solo en el historial. Búscala
por shareId en los valores anteriores. Los números de pago grupal solo sirven para
relacionar cuotas dentro de esta copia. En las cuotas de otras personas se conserva
el reparto y se omiten los pagos que no te corresponden.

En la copia de la casa, divisiones.csv describe las divisiones guardadas actualmente.
Cada fila representa una persona. En percentage, 100 puntos equivalen a 1 %. En weight,
el valor indica el peso relativo. En fixed, cada monto está en CLP y las personas sin
monto se reparten el resto. En equal, todos reciben partes iguales. Para consultar
lo que le correspondió a cada persona en un gasto, usa cuotas.csv.

En transferencias.csv, fecha indica cuándo se registró el pago. fecha_pago es el día
en que se movió el dinero y queda en blanco si se desconoce. El origen puede ser un
monto exacto (exact), una cuota marcada como pagada (mark), un pago grupal (bulk) o
una cuota ya pagada al crear el gasto (initial). La evidencia distingue los registros
originales (recorded) de los reconstruidos (reconstructed).

monto_clp es la parte documentada del pago. monto_original_clp indica el total
original y queda en blanco (null en datos.json) si se desconoce. Cuando la evidencia
es reconstructed_unverified, el pago pudo ser mayor que la parte documentada.
Si se confirmaron $900 y solo se conservan registros por $500, usa los $500 para
cuadrar las cuentas. Se desconoce qué pasó con la diferencia.

De cada pago vigente, solo aplicado_clp reduce deudas. Para cuadrar monto_clp,
suma aplicado_clp, retenido_clp (gastos eliminados antiguos), sin_aplicar_clp
y los montos con motivo_reversion cancel o archive en aplicaciones.csv. Las anuladas
se conservan para consulta y no afectan los saldos. La administración de la casa
puede descargar los montos, fechas y saldos sin aplicar de todas las transferencias
de la casa. Los comprobantes propios de cada transferencia solo se incluyen para
quien envió el dinero y quien lo recibió.

En aplicaciones.csv cada aplicación tiene su propio id, incluso si vuelve al mismo
gasto. reaplicada vale 1 cuando se usó dinero liberado. por_marca vale 1 si ese
monto se aplicó al marcar la cuota completa como pagada.
Ese dato no cambia aunque después se corrija otro pago de la misma cuota.
Una fila con fecha en revertida ya no cuenta. motivo_reversion puede quedar
vacío en pagos antiguos. credit indica que se guardó saldo a favor al eliminar el gasto.
Busca los nombres de las personas en participantes.csv.

En presupuestos.csv figuran los límites mensuales guardados por categoría. No son gastos
ni deudas, así que no los sumes a los demás montos. La copia personal incluye solo tus
límites personales y la copia de la casa solo los compartidos.

En productos.csv, el precio neto ya incluye la oferta de cada línea. El descuento global
se aplica solo a productos, sin incluir cargos como el despacho. El precio original y el
descuento propio quedan en blanco cuando no se registraron por separado.

Los detalles de producto vacíos no se anotaron: no supongas una cantidad de 1. El precio
unitario impreso es el de la boleta, por un, kg, l o m. Para comparar precios descarta las
filas de tipo cargo. En datos.json, quantityMilli y packageSizeMilli son milésimas de su unidad.

En comprobantes.csv figuran también los comprobantes anteriores. vigente_en_cuota
vale 1 si la cuota aún muestra ese archivo. Un comprobante de cuota puede no tener
una transferencia única. Solo las dos partes ven los comprobantes adjuntos directamente
a su transferencia. No se descargan archivos vinculados únicamente a gastos eliminados.

Si descargable vale 1, busca el id en comprobante_id de adjuntos.csv. referencia_id
apunta al gasto para una boleta, a cuentas.csv para el archivo de una cuenta y a la cuota
o transferencia para un comprobante.
Varios pagos pueden compartir el mismo archivo. Revisa la columna estado para saber
si se incluyó en el ZIP.
Las fechas de gastos son locales y los instantes con Z están en UTC.
`;

// R2 streams go directly into the ZIP. No filename or object key from a user becomes a path.
export async function* financialExportFiles(
	snapshot: FinancialExport,
	bucket?: { get(key: string): Promise<R2ObjectBody | null> },
) {
	const files = new Map<string, string | null>();
	const adjuntos: ExportRow[] = [];
	for (const { object_key, ...metadata } of snapshot.files) {
		const key = String(object_key);
		if (bucket && !files.has(key)) {
			// A missing or temporarily unreadable attachment should leave a usable financial
			// snapshot. A failure after streaming starts is detected when verifying the ZIP.
			const object = await bucket.get(key).catch(() => null);
			const extension = RECEIPT_EXTENSION_BY_TYPE[metadata.formato as ReceiptContentType];
			if (object && object.size === metadata.bytes && extension) {
				const name = `adjuntos/${files.size + 1}.${extension}`;
				files.set(key, name);
				yield { name, input: object.body, size: object.size };
			} else {
				await object?.body.cancel().catch(() => undefined);
				files.set(key, null);
			}
		}
		const ruta = files.get(key) ?? null;
		adjuntos.push({
			...metadata,
			ruta,
			estado: !bucket ? "no solicitado" : ruta ? "incluido" : "no disponible",
		});
	}
	const data = { ...snapshot.data, adjuntos };
	yield { name: "LEEME.txt", input: guide };
	if (bucket && adjuntos.some((row) => !row.ruta)) {
		yield {
			name: "ADJUNTOS_FALTANTES.txt",
			input: "No se encontraron todos los archivos. Revisa adjuntos.csv.",
		};
	}
	yield { name: "datos.json", input: json(snapshot.scope, data) };
	const expenses = snapshot.data.gastos;
	for (const [name, rows] of Object.entries(data)) {
		if (rows.length) {
			yield { name: name + ".csv", input: csv(name === "gastos" ? expenseRows(expenses) : rows) };
		}
	}
	if (expenses.some((row) => row.detalle)) {
		yield { name: "productos.csv", input: csv(itemRows(expenses, false)) };
		yield { name: "repartos.csv", input: csv(itemRows(expenses, true)) };
	}
}
