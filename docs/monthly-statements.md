# Estado de cuenta mensual

En **Resumen → Estado de cuenta**, cada integrante puede revisar su mes en la casa seleccionada.
Los montos están en pesos chilenos enteros. El informe recalcula los períodos con los datos vigentes
al consultar. No conserva una foto de lo que se sabía al cierre de cada mes.
Si alguna parte, aplicación de dinero o corrección del informe corresponde a un gasto histórico
en otra moneda, se detiene el cálculo. Esto incluye pagos retenidos en gastos eliminados.
No se convierten montos ni se omiten movimientos para hacerlos cuadrar.

## Cómo cuadrar un mes

- **Gastos** usa la fecha del gasto. Tu consumo suma tus partes. Lo que pagaste suma una vez cada
  compra que pagaste, incluso si no participaste en el reparto. Lo que adelantaste por otras
  personas suma solo las partes de ellas. No se conoce otra fecha para el cargo del comercio.
- **Pagos del mes** usa solo la fecha de pago informada (`paid_on`). Cada transferencia cuenta una
  vez, aunque cubra varios gastos. El registro (`created_at`) y los cambios se muestran en horario
  de Santiago. Nunca se usan para adivinar la fecha de pago.
- **Saldos** separa lo que debes de lo que te deben, por persona y en total. En cada sentido, al
  saldo inicial se le suman las partes nuevas y se le restan los abonos, las compensaciones y las
  rebajas por pago directo del mes.
  Un abono cuenta desde el día del pago o, si se reasignó, desde la reasignación. Nunca antes del gasto.
  Si no se conoce el día del pago, el registro confirma que ya se había hecho a esa fecha.
  El saldo final de un mes abre el siguiente si los datos no cambian.
- **Compensado** muestra cuánto se descontó por acuerdo de lo que debes y de lo que te deben,
  sin transferir dinero. El acuerdo cuenta desde el día en que se aplicó en Santiago o desde la
  fecha del último gasto incluido, si es posterior. Todas las deudas se rebajan el mismo día.
  En el detalle por gasto puedes abrir el acuerdo.
- **Por pago directo** muestra cuánto bajaron las deudas gracias a una sola transferencia.
  La rebaja sigue la misma regla de fechas que una compensación. Solo quienes enviaron o
  recibieron el dinero ven la transferencia en **Pagos del mes**, según su fecha de pago.
  Los demás participantes ven las rebajas de sus deudas y la fecha del acuerdo.

Por ejemplo, si te correspondían $10.001 de una compra de noviembre y transferiste $7.000 el 1 de
diciembre, noviembre cierra con $10.001 por pagar. Diciembre abre con esos $10.001, registra $7.000
enviados y cierra con $3.001. Si te deben $3.001 en sentido contrario, ambas deudas siguen visibles.

Si le debes $6.000 a Ana y ella le debe $6.000 a Beto, pueden acordar que le pagues directamente
a Beto. Si transferiste el 31 de octubre y el acuerdo se aplicó el 1 de noviembre, el dinero figura
en octubre para ti y Beto. En noviembre bajan ambas deudas. Ana no envió ni recibió dinero.

### De dónde sale cada monto

Bajo la tabla se explican por separado **Lo que debes** y **Lo que te deben** cuando hay
acuerdos, los abonos no coinciden con las transferencias del mes o falta una fecha:

- Los abonos se dividen según cuándo se movió el dinero: este mes, antes, después o sin fecha. Un pago
  sin fecha que se volvió a aplicar cuenta desde ese día, porque ese cambio sí tiene fecha.
  Si se corrige la fecha del gasto y queda después del abono, la deuda se rebaja desde la
  nueva fecha del gasto. La fecha en el historial de cambios se conserva.
- Un pago puede cubrir compras de otros meses. Los montos que hoy no cubren gastos incluyen
  el saldo a favor y las partes anuladas o archivadas.
- El monto sin fecha conocida es la diferencia entre el mínimo y el máximo del saldo final. El detalle
  indica los gastos y, si existe, la transferencia que respalda cada uno.

El saldo por persona muestra primero lo pendiente al cierre, luego los abonos y acuerdos
posteriores y al final lo pendiente hoy. Cada pago aparece con su destino actual.
En **Ajustes y reversas** verás los cambios anotados en el mes seleccionado. Puedes desplegar
el historial completo para saber qué pasó antes o después.

## Correcciones y datos incompletos

Las correcciones de monto, fecha o reparto modifican el mes del gasto. Eliminarlo lo excluye y
permite conservar los abonos como saldo a favor o anular esos montos. Restaurarlo vuelve a incluirlo
con el saldo que aún quede. Ninguna de esas operaciones crea otra transferencia. Anular un pago completo lo excluye de
los movimientos de dinero. Los ajustes y reversas se consultan por mes de registro y ya están
reflejados en los datos vigentes. No se suman de nuevo. Las correcciones figuran para quienes
participaban en el gasto antes o después de esa edición, aunque el reparto vuelva a cambiar.
Si una corrección reemplazó una parte, se muestran juntos el valor anterior y el nuevo.
El nombre del gasto abre su historial incluso si el gasto se eliminó.

Si se deshace un acuerdo, se recalculan los saldos sin ese descuento, incluso en los meses
anteriores. Si hubo un pago directo, la transferencia queda registrada sin aplicar y conserva su
fecha original. En **Ajustes y reversas** puedes ver las deudas que te correspondían al momento
del acuerdo, tanto en el mes en que se aplicó como en el que se deshizo. Si ambos cambios
ocurrieron el mismo mes, el acuerdo aparece una sola vez.

Los pagos sin fecha aparecen aparte, en el mes en que se registraron según la hora de Santiago.
Los totales suman los montos documentados. Si un pago se liberó antes de que Depto guardara el
motivo, alguien pudo volver a anotarlo. Los dos registros podrían representar una sola transferencia.
Revisa los comprobantes antes de volver a usar ese dinero.

Si una confirmación por $900 solo conserva aplicaciones por $500, se muestran ambas cifras. Solo
los $500 cuentan para el reparto. No hay constancia del destino de los otros $400. Si la confirmación
pudo incluir otra moneda, se omite el total original en pesos. Cuando hay aplicaciones de otra
moneda en el registro, el informe no suma esos importes con los pesos y detiene el cálculo.

Cuando no hay fecha de pago, quedan inciertos los cierres entre el gasto y el registro del pago.
El mínimo descuenta todos esos abonos y el máximo ninguno. En el mes del registro se parte del
saldo inicial máximo y se descuenta el abono una vez. Si el gasto y el registro son del mismo
mes, ya se sabe al cierre que esa parte está pagada. Estas reglas no asignan una fecha al dinero
transferido. La parte del gasto muestra lo pendiente hoy. Las partes pagadas sin respaldo en el
registro siguen generando incertidumbre. Un pago reconstruido sin verificar puede haber sido mayor que la
porción conservada. Si el historial conserva una marca de pago que se deshizo antes del
[registro de transferencias](transfer-ledger.md), el estado indica el monto revertido que no
está ya explicado por las transferencias. No se infiere una devolución ni dinero disponible.
No se pueden reconstruir cambios anteriores al historial.

Si una parte indica un acreedor distinto de quien adelantó el dinero, se suspende el cálculo
para las personas afectadas. Hay que revisar los datos de origen antes de atribuir esa deuda.

## Contrato de lectura

`getMonthlyStatement(actor, "AAAA-MM", db?)` en `src/lib/db/monthly-statement.ts` usa una sola
lectura por lotes de D1. Recibe el `MemberActor` autenticado y comprueba cuenta, casa y participante
activo en ese mismo lote. Devuelve `Ok(null)` si ya no hay acceso. Conserva a las contrapartes que
salieron. Quien dejó la casa no puede consultar el informe mensual ni exportar datos.

Al revisar un [estado final](departures.md), `prepareMonthlyStatement` calcula los saldos del mes
de salida (el mes actual si la salida es futura) en el mismo lote que las cuentas pendientes y la
verificación de acceso. Solo la persona que sale, incluso después de salir, o quien administra la
casa puede revisar ese estado. La copia guarda los totales del mes en ambos sentidos.

La herramienta MCP [`get_monthly_statement`](../specs/002-mcp-expense-integration/contracts/mcp-tools.md#get_monthly_statement) consulta el mismo estado con el permiso `statements:read`, siempre para la persona conectada.

`MonthlyStatement` en `src/lib/util/monthly-statement.ts` identifica la base `current_restated`,
la casa y el participante. `owed` y `due` son las dos direcciones. Si `amountMinor` es nulo, usa
`minimumMinor` y `beforeUndatedMinor`. Las líneas de `counterparties` enlazan `expenseId`, `shareId`,
`transferId` y `allocationId`. `changes` incluye `eventId`. Solo `cash` suma al flujo del mes.
`sent` y `received` separan montos con fecha y sin ella. Cuando `datedAmountIncomplete` o
`undatedAmountIncomplete` es verdadero, el total incluye solo la parte documentada. Si se conoce
el monto original de un pago incompleto, `originalAmountMinor` lo indica. La clave de confirmación
y los datos de los archivos no se incluyen.
`undated` agrupa los registros sin fecha de pago por mes de registro. `reserved` abarca todo el
historial y `adjustments` identifica las transferencias con cambios ese mes. Estas listas pueden
compartir una misma transferencia. Usa su `id` para identificarla.
`explanation` deriva de las mismas líneas que `owed` y `due`. En cada sentido, la suma de `paid` es
`appliedMinor`. Lo transferido en el mes suma `paid.thisMonthMinor`, `redirectCashMinor` y
los montos de `cashElsewhere`. Para cada sentido, `explanation` incluye en `undated` las líneas
cuyo `closing.undatedMinor` forma el intervalo.
En cada línea, `later` son los abonos con efecto posterior al mes.
`explanation` separa en cada sentido las compensaciones sin transferencia (`offsets`, que
suman `offsetMinor`) de las rebajas por pago directo (`redirects`, que suman `redirectedMinor`).
En las líneas por persona, `offsets` y `laterOffsets` agrupan ambos tipos de acuerdo según
si surtieron efecto al cierre o después. `redirectRole` distingue a quien envió, recibió o
participó sin mover dinero y es nulo para las compensaciones. En cada transferencia vigente
por pago directo, `redirectedMinor` ya forma parte de `appliedMinor` y no genera aplicaciones
adicionales por gasto. `offsetChanges` conserva las partes del integrante con aplicación o
reversa registrada ese mes. Se agrupan por `settlementId` y no se suman al flujo de dinero.
Para liquidar deudas actuales consulta las partes vigentes, sin compensar saldos ni usar el máximo
del intervalo como deuda efectiva.
