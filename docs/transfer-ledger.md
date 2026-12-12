# Registro de transferencias

Depto guarda cada pago entre dos personas como una **transferencia** y anota a qué gastos se aplicó.
No mueve dinero: registra lo que alguien informó. Las partes de cada gasto siguen siendo la fuente
de los saldos, y el registro explica qué transferencias los respaldan.

## Qué se guarda

| Tabla                       | Contenido                                                                                           |
| --------------------------- | --------------------------------------------------------------------------------------------------- |
| `reimbursements`            | Una fila por transferencia: quién pagó, a quién, cuánto y cómo se registró (`source`).              |
| `reimbursement_allocations` | Los montos que cada transferencia aplicó a cada gasto. Al liberarse conservan la fecha y el motivo. |
| `reimbursement_proofs`      | Todos los comprobantes adjuntados, incluidos los reemplazados. Sus filas no se borran.              |

`source` indica el origen: `exact` para un monto exacto, `mark` al marcar una parte como pagada,
`bulk` al pagar una revisión completa e `initial` para una parte que ya estaba pagada al crear el
gasto. Un pago completo es una sola transferencia aunque cubra muchos gastos.

`created_at` es el momento en que se registró el pago. `paid_on` es el día en que se movió el dinero
y solo existe si alguien lo indicó. Depto nunca lo estima.

## Liberar no es anular

- **Liberar** deja de aplicar la transferencia a un gasto. Ocurre al volver una parte a pendiente o
  al corregir su monto. La transferencia existió, y su dinero queda **sin aplicar**.
- **Anular** declara que la transferencia nunca ocurrió. Solo es posible cuando ya no está aplicada
  a ningún gasto, y no se puede deshacer.

El dinero sin aplicar no reduce ninguna deuda por sí solo. Si vuelves a marcar como pagada la misma
parte por el mismo monto, Depto vuelve a aplicar la transferencia liberada en vez de crear otra.

Eliminar un gasto no libera sus transferencias. Quedan retenidas (`held_minor`) y vuelven a contar
si el gasto se restaura.

## Actualizar una instalación

Aplica las migraciones antes de publicar el Worker, como en cualquier actualización:

```bash
pnpm cf:build
pnpm db:migrate:remote
pnpm run deploy:cf --secrets-file=.env.deploy
```

La versión anterior del Worker sigue leyendo y escribiendo después de migrar. Si la publicación
falla, puedes dejarla en servicio: los disparadores de la base registran también sus pagos. La única
diferencia es que deja de borrar los comprobantes reemplazados.

`0030_reimbursement_ledger.sql` amplía las tablas y registra los pagos **desde ese momento**. No
cambia saldos, versiones, historial ni reintentos.

Si revisas el espacio de R2, recuerda que los comprobantes reemplazados y los de pagos reabiertos
se conservan. No apliques reglas de expiración al prefijo `payment-proofs/`.

## Comprobar el registro

Esta consulta cuenta las partes cuyo monto pagado no coincide con sus transferencias. Las que se
pagaron antes de `0030` aparecen con un valor positivo, y es normal. Un valor negativo es un error:

```bash
pnpm exec wrangler d1 execute expenses-db --remote --command \
  "SELECT SIGN(uncovered_minor) AS sign, COUNT(*) AS shares, SUM(uncovered_minor) AS minor
   FROM expense_share_coverage WHERE uncovered_minor <> 0 GROUP BY 1"
```

## Para quien exporte los datos

- Exporta `reimbursements`, `reimbursement_allocations` y `reimbursement_proofs` completas, incluidas
  las asignaciones liberadas y las transferencias anuladas.
- Identifica cada asignación por su `id`. Una transferencia puede aplicarse más de una vez al mismo
  gasto, así que el par transferencia y gasto ya no es único.
- Mantén separadas `created_at` y `paid_on`. Si `paid_on` es nula, informa que la fecha se desconoce.
- Incluye `evidence`: solo `recorded` fue registrado en el momento del pago.
- Suma los montos por separado con `reimbursement_totals`: aplicado, retenido en gastos eliminados y
  sin aplicar. No descuentes el dinero sin aplicar de las deudas.
- `expense_share_payment_proofs` puede tener filas con `share_id` nulo. Solo evitan que una versión
  anterior borre un archivo. Usa `reimbursement_proofs` para el historial.
- `idempotency_key` y `request_hash` son datos internos de reintento. No los exportes.
