# Cuentas del mes

En **Casa → Cuentas del mes** cada integrante puede registrar una boleta, corregir el vencimiento,
adjuntar su archivo y marcar el día en que pagó al proveedor fuera de Depto. El pago al proveedor
y los reembolsos entre integrantes son independientes.

Quien administra la casa puede crear o editar reglas y pausarlas. La libreta de **Casa** mantiene
los datos del proveedor, número de cliente y sitio de pago. Abrir el enlace no registra pagos.

## De la cuenta al gasto

Una cuenta nunca crea deudas. Propone cómo dividirla y una persona decide cuál de estos caminos usar:

- **Preparar gasto.** Abre un [borrador](expense-drafts.md) privado con el monto de la boleta y la
  división propuesta. Al publicarlo, el gasto queda vinculado a la cuenta. Mientras tanto nadie puede
  preparar otro. Si quien lo empezó no lo termina, cualquiera puede separar el borrador de la cuenta.
- **Repartir por días.** Para una cuenta que cubre la [salida](departures.md) de alguien. Propone el
  reparto en esa salida y el gasto se crea cuando todas las personas incluidas aceptan.
- **Buscar gasto ya registrado.** Para vincular un gasto que ya existe. Hay que elegirlo y
  confirmarlo, aunque sea la única coincidencia. El monto puede variar y las fechas pueden ser de
  otro mes. No se puede vincular un gasto antiguo en otra moneda.

### Qué división se propone

Si la regla es el criterio de una [división guardada](split-presets.md), se usa esa. Si no, partes
iguales entre las personas de la regla. Antes de que llegue la boleta, los montos son una estimación y
se muestran como tal.

La primera acción sobre la cuenta guarda una copia de la división. Cambiarla, borrarla o editar la
regla después no modifica ese mes. Depto no propone montos, y pide dividir a mano, cuando:

- Alguien de la división salió antes de que terminara el mes.
- Alguien de la división ya no tiene acceso a la casa.
- Los montos fijos superan el total de la boleta.

### Qué se muestra por separado

El pago al proveedor, lo reembolsado con transferencias, lo descontado por
[acuerdos](settlements.md) y lo que falta por reembolsar. Ninguno se deduce de otro. Si la boleta
cambia después de preparar el gasto, la cuenta, el borrador y la propuesta avisan que los montos
difieren. Nada se corrige solo.

## Contrato para otras funciones

Después de autorizar la casa, usa `listHouseholdBills(householdId, month, db)` en
[`src/lib/db/household-bills.ts`](../src/lib/db/household-bills.ts). El resultado es
`Result<BillInbox, DbError>`. Los tipos están en
[`src/lib/types/household-bills.ts`](../src/lib/types/household-bills.ts).

- Identifica una cuenta por la tupla `(householdId, month, ruleId)`. El ID de regla solo es único
  dentro de la casa. `month` es el período de facturación en formato `AAAA-MM`. Usa `santiagoDate()`
  para el día local. Las fechas son días de calendario y los montos son pesos chilenos enteros.
- La lectura combina las reglas vigentes de `expense_expectations` con las cuentas guardadas para
  ese período. No escribe en D1. La primera acción guarda los datos de ese mes, incluidos el
  proveedor, el monto previsto, los criterios de búsqueda, el responsable, `allocation` y, si la
  regla tiene una división guardada, `division`. Las ediciones de la regla se aplican solo a períodos sin acciones. El día 31 se ajusta al último día
  del mes. Una regla de origen anterior puede carecer de proveedor o monto.
- `actualAmountMinor === null` indica que falta la boleta. Cero es un valor recibido. `invoice`
  contiene solo metadatos de un archivo opcional. `paidOn` registra el pago externo, incluso si
  todavía falta la boleta. Para estimar el compromiso usa `actualAmountMinor ?? expectedAmountMinor`.
- `proposal` es la división ya calculada. Úsala en vez de repartir `allocation` por tu cuenta:
  `participantIds` son las personas y `shares` los pesos exactos de cada una. `basis` dice si se
  dividió la boleta (`actual`) o el estimado (`expected`). Con `problem`, `shares` viene vacío y hay
  que dividir a mano. No supongas partes iguales en ese caso.
- `allocation` conserva las personas de la regla en modo `equal`, también cuando hay `division`.
- Solo `expense` indica un gasto activo vinculado. Evita sumar como consumo tanto la cuenta como su
  gasto. `reimbursedMinor` y `remainingMinor` vienen de las partes actuales. `settledMinor` es la
  parte de `reimbursedMinor` que descontaron acuerdos: lo pagado con transferencias es la diferencia.
  Revisa `currency` antes de sumar.
- `expense.changed` pide revisar una corrección del gasto. Pagar un reembolso, adjuntar un comprobante
  o aplicar un acuerdo no lo activa, aunque sí cambian la versión del gasto. `deletedExpenseId`
  conserva la referencia a un gasto eliminado, sin mostrar saldos. Desvincular libera el gasto y
  conserva los demás datos de la cuenta.
- A lo más uno de `expense`, `draft` y `charge` tiene valor. `draft` es un borrador abierto y nunca
  incluye montos, porque puede ser privado. `charge` es la propuesta en una salida, todavía sin
  efecto. Un borrador descartado o una propuesta cerrada dejan la cuenta libre.
- `departures` son las salidas que la cuenta podría tener que repartir. Mira un ciclo de la regla
  hacia atrás, porque las boletas no siempre cobran del 1 al último día.
- `listBillCandidates` acepta un mes del gasto independiente del de facturación y páginas desde 1.
  Sugiere coincidencias sin exigir que el monto sea igual. Incluso una coincidencia única del
  informe anterior `listExpectedExpenses` requiere confirmación explícita.
- Las reglas nuevas solo aceptan integrantes activos de esa casa.
- La `revision` es opaca y cambia con cada acción sobre la cuenta, también cuando se publica su
  borrador o se acuerda su propuesta. Antes de la primera acción depende de la regla, del proveedor y
  de la versión de la división. No identifica cambios de saldo. Para vincular, envía además la versión
  que viste del gasto. Un conflicto HTTP 409 requiere volver a leer antes de decidir si corresponde
  reintentar. Un gasto solo admite una cuenta a la vez.

### Crear el gasto

`src/lib/services/bill-expenses.ts` lleva la cuenta a los servicios que ya crean gastos. No escribas
gastos desde otro módulo de cuentas.

| Ruta                                    | Uso                                                                                                                                     |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/household-bills/draft`       | `{ month, ruleId, revision }`. Responde `{ draftId }`. Repetirla devuelve el mismo borrador.                                            |
| `POST /api/household-bills/departure`   | `{ month, ruleId, revision, departureId, charge }`. `charge` es el de `POST /api/departures/{id}/charges`, de tipo `expected` o `bill`. |
| `PATCH /api/household-bills` `"unlink"` | Quita el gasto o el borrador. Una propuesta abierta se retira en la salida, por las personas que participan en ella.                    |

- Una propuesta `bill` debe usar el monto exacto de la boleta, y `replacesId` la propuesta vigente de
  la cuenta. Si algo cambió, responde `409 DEPARTURE_CHANGED` y no propone nada.
- El vínculo se escribe en la misma transacción que crea el gasto (`src/lib/db/bill-links.ts`). Por eso
  un gasto parecido nunca se vincula solo, y publicar dos veces no crea dos gastos.
- `household_bills.expense_id` sigue siendo la única referencia al gasto. `draft_id` y `charge_id`
  guardan de dónde viene y pueden apuntar a algo ya cerrado.

Si se corrige el monto de una boleta mientras se acuerda el reparto, nadie puede aceptar la
propuesta anterior mientras los montos difieran. Quienes participan en la salida pueden rehacer
la propuesta o retirarla. Una cuenta que todavía no tiene reparto se puede descartar aunque se
haya cancelado la salida. Corregir la boleta después del acuerdo no modifica el gasto acordado.

El enlace de descarga identifica una versión de la cuenta. Si se modifica o se cambia de casa,
hay que abrir la cuenta otra vez para obtener el enlace vigente.

## En la exportación

| Archivo             | Contenido                                                                            |
| ------------------- | ------------------------------------------------------------------------------------ |
| `cuentas`           | Cuentas con alguna acción: estimado, boleta, pago al proveedor y el gasto vinculado. |
| `cuenta_reparto`    | División guardada de cada mes. Solo en la copia de la casa.                          |
| `regla_integrantes` | Personas de cada regla en partes iguales. Solo en la copia de la casa.               |
| `adjuntos`          | Con tipo `cuenta`, el archivo de cada boleta. Solo en la copia de la casa.           |

La copia personal incluye las cuentas a cargo de la persona y las de gastos o salidas que comparte. No
se exportan borradores, claves de R2, ni el número de cliente y el enlace de pago que guarda cada mes.

## Límites de acceso y despliegue

Las rutas de `/api/household-bills` usan la sesión de la casa elegida. Solo administradores pueden
escribir `/rules` y las herramientas anteriores no pueden sobrescribir reglas administradas desde
Casa. No se amplían permisos de conectores. Los archivos viven en el bucket privado `RECEIPTS`
bajo claves propias. Para leerlos usa `/invoice` con la sesión vigente. No publiques claves de R2,
referencias de cliente ni enlaces de pago en avisos o informes sin comprobar el acceso.

Aplica la migración que termina en `_household_bills.sql` antes de publicar el código. Es aditiva.
Necesita las tablas de borradores y de salidas, que crean migraciones anteriores. Una base local
creada con una versión previa de este mismo archivo, sin `draft_id`, hay que volver a crearla.
El lector anterior puede seguir consultando las expectativas. La migración no crea gastos ni
modifica pagos, comprobantes o reembolsos.

Mientras no haya cuentas guardadas se puede volver al Worker anterior manteniendo la migración.
Una vez guardadas, corrige hacia adelante con una versión que mantenga los vínculos de la cuenta.
El Worker anterior puede publicar un borrador o aceptar un reparto sin vincular el gasto, y no
comprueba si cambió el monto de la boleta. Antes de corregir un vínculo, revisa el gasto existente.

Si se interrumpe una carga y no se conoce el resultado, vuelve a abrir la cuenta. El archivo
puede quedar guardado aunque la aplicación haya recibido un error. Se conserva la carga ante la
duda porque la base de datos todavía puede completar la escritura.
