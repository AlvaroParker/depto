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
- **Transferencias** usa solo la fecha de pago informada (`paid_on`). Cada transferencia cuenta una
  vez, aunque cubra varios gastos. El registro (`created_at`) y los cambios se muestran en horario
  de Santiago. Nunca se usan para adivinar la fecha de pago.
- **Saldos** separa lo que debes de lo que te deben, por persona y en total. En cada sentido, al
  saldo inicial se le suman las partes nuevas y se le restan los abonos aplicados del mes. Un abono
  cuenta desde el día del pago o, si se reasignó, desde la reasignación. Nunca antes del gasto.
  El saldo final de un mes abre el siguiente si los datos no cambian.

Por ejemplo, si te correspondían $10.001 de una compra de noviembre y transferiste $7.000 el 1 de
diciembre, noviembre cierra con $10.001 por pagar. Diciembre abre con esos $10.001, registra $7.000
enviados y cierra con $3.001. Si te deben $3.001 en sentido contrario, ambas deudas siguen visibles.

### De dónde sale cada monto

Bajo la tabla se explican por separado **Lo que debes** y **Lo que te deben** cuando los abonos no
coinciden con las transferencias del mes o falta una fecha:

- Los abonos se dividen según cuándo se movió el dinero: este mes, antes, después o sin fecha. Un pago
  sin fecha que se volvió a aplicar cuenta desde ese día, porque ese cambio sí tiene fecha.
- Lo transferido este mes que no rebajó deuda este mes se aplicó en otro mes, quedó sin aplicar o está
  retenido por un gasto eliminado.
- El monto sin fecha conocida es la diferencia entre el mínimo y el máximo del saldo final. El detalle
  indica los gastos y, si existe, la transferencia que respalda cada uno.

El saldo por persona muestra primero lo pendiente al cierre, luego los abonos posteriores y al final lo
pendiente hoy. Cada pago aparece con su destino actual. Sus cambios se listan una sola vez, del más
antiguo al más reciente, con la fecha en que se registraron.

## Correcciones y datos incompletos

Las correcciones de monto, fecha o reparto modifican el mes del gasto. Eliminarlo lo excluye y
retiene los abonos. Restaurarlo vuelve a incluirlo. Liberar un pago deja el dinero sin aplicar hasta
que se reasigne. Ninguna de esas operaciones crea otra transferencia. Anular un pago lo excluye de
los movimientos de dinero. Los ajustes y reversas se consultan por mes de registro y ya están
reflejados en los datos vigentes. No se suman de nuevo.

Los pagos sin fecha aparecen aparte, para todos los meses. Si falta la fecha de aplicación,
el saldo afectado es incierto. El mínimo descuenta todos esos abonos y el máximo ninguno.
La parte del gasto muestra lo pendiente hoy. Las partes pagadas sin respaldo en el registro
también generan incertidumbre. Un pago reconstruido sin verificar puede haber sido mayor que la
porción conservada. El [registro de transferencias](transfer-ledger.md) no permite recuperar
marcas reabiertas antes del registro ni reconstruir cambios anteriores al historial.

## Contrato de lectura

`getMonthlyStatement(actor, "AAAA-MM", db?)` en `src/lib/db/monthly-statement.ts` usa una sola
lectura por lotes de D1. Recibe el `MemberActor` autenticado y comprueba cuenta, casa y participante
activo en ese mismo lote. Devuelve `Ok(null)` si ya no hay acceso. Conserva a las contrapartes que
salieron. No habilita acceso de exintegrantes, permisos de exportación ni herramientas MCP.

`MonthlyStatement` en `src/lib/util/monthly-statement.ts` identifica la base `current_restated`,
la casa y el participante. `owed` y `due` son las dos direcciones. Si `amountMinor` es nulo, usa
`minimumMinor` y `beforeUndatedMinor`. Las líneas de `counterparties` enlazan `expenseId`, `shareId`,
`transferId` y `allocationId`. `changes` incluye `eventId`. Solo `cash` suma al flujo del mes.
`sent` y `received` separan montos con fecha y sin ella. Cuando `datedAmountIncomplete` o
`undatedAmountIncomplete` es verdadero, el total correspondiente es solo el mínimo documentado.
`undated` y `reserved` abarcan todo el historial y `adjustments` identifica las transferencias con
cambios ese mes. Estas listas pueden compartir una misma transferencia. Usa su `id` para identificarla.
`explanation` deriva de las mismas líneas que `owed` y `due`. En cada sentido, la suma de `paid` es
`appliedMinor`. `paid.thisMonthMinor` más `cashElsewhere` es lo transferido en el mes. `undated` contiene
las líneas cuyo `closing.undatedMinor` forma el intervalo. En cada línea, `later` son los abonos con
efecto posterior al mes.
Para liquidar deudas actuales consulta las partes vigentes, sin compensar saldos ni usar el máximo
del intervalo como deuda efectiva.
