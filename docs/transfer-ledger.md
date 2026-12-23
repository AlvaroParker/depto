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

Al crear un gasto o publicar un borrador, cada parte marcada como pagada registra una transferencia
nueva. Deja pendiente la parte que deba usar saldo a favor. Para
pagar todas tus partes pendientes con una persona, si hay dinero sin aplicar debes confirmar que
hiciste otra transferencia. Reintentar un pago ya registrado con la misma confirmación no lo duplica.

`created_at` es el momento en que se registró el pago. `paid_on` es el día en que se movió el dinero
y solo existe si alguien lo indicó. Depto nunca lo estima.

Para registrar un monto exacto por MCP, revisa el dinero sin aplicar en `get_my_debt_breakdown`
con `direction: owed_by_caller`. Si hay dinero disponible, confirma que el usuario hizo otra
transferencia. Envía el monto revisado en `confirmedUnappliedMinor`, incluso si es cero.
Si cambió, Depto rechaza el pago y pide una nueva revisión. Reintentar la misma operación ya
registrada devuelve el pago original.

## Pagos al editar, eliminar y restaurar

Desde `0031`, al eliminar un gasto pagado se guarda en `payment_decisions` una decisión por
cada monto de ese gasto. El resto del pago sigue cubriendo sus gastos originales.

- **Guardar como saldo a favor** (`credit`) descuenta el monto de próximas deudas en CLP entre
  las mismas personas, en la misma dirección y casa. Al restaurar vuelve solo el saldo disponible
  que corresponde a esa eliminación. Si cambia durante la revisión, se pide confirmar otra vez.
- **Anular el monto** (`cancel`) deja esa parte fuera del saldo a favor. Al restaurar se vuelve a deber.
- `archive` conserva los pagos históricos retirados sin generar saldo. Los tres casos mantienen
  los comprobantes y el historial. Anular un pago completo sigue indicando que nunca ocurrió.

Una corrección conserva lo pagado entre las mismas personas hasta el nuevo monto de la parte.
El excedente queda a favor de quien lo pagó. No se modifica ningún otro gasto.
Si vuelves a marcar como pagada la misma
parte por el mismo monto, Depto reutiliza las transferencias que se liberaron al volverla a pendiente
si todo ese dinero sigue disponible. Si después o en ese mismo instante hubo una liberación manual,
una corrección del gasto o una anulación, Depto registra un pago nuevo. También lo hace si el monto
de una cuenta abierta se editó después de reabrirla, aunque haya vuelto al mismo valor.

Antes de cambiar el estado de una parte, la revisión muestra si se registrará una transferencia
nueva, se reutilizará dinero disponible o se liberará un monto. Si una marca completó un pago
parcial, solo se libera lo que cubrió esa marca. La revisión incluye la versión del pago y el
comprobante. Aplicar o liberar dinero y adjuntar o reemplazar un archivo cambian la versión de
esa parte. Al registrar un pago nuevo, la revisión también incluye cuánto dinero queda sin aplicar
entre estas dos personas, incluso si es cero. Al guardar se comprueba de nuevo si el dinero sigue
disponible, aunque haya cambiado sin que cambie el saldo de esta parte.

Los gastos eliminados antes de `0031` sin una decisión mantienen el comportamiento histórico
de `held_minor`. Al repetir un pago exacto, `remainingMinor` conserva el saldo original.

Si alguna de las dos personas ya dejó la casa, sigue
[Dinero que no está pagando nada](departures.md#dinero-que-no-está-pagando-nada).

## Quién puede ver los comprobantes

Solo quien pagó y quien recibió el dinero pueden abrir el comprobante adjunto a la transferencia
(`reimbursement_proofs.expense_id` nulo). El rol de administrador no da acceso adicional. El
detalle del gasto muestra enlaces a estos archivos privados solo a las dos partes mientras la
transferencia esté aplicada. Quien salió de la casa puede consultar desde su página privada
los comprobantes de las transferencias que aún aparecen en sus cuentas de salida.

Los recibos y los comprobantes de cada parte, incluidos los anteriores, siguen disponibles para
quienes integran la casa. Si una transferencia se aplica a otro gasto, el comprobante de la parte
se queda en el gasto original. Por eso `proofAttached`, en el detalle de un gasto, solo es verdadero
si hay un comprobante de la transferencia o uno adjunto a ese mismo gasto.

Después de deshacer un acuerdo de pago, se puede aplicar el dinero a otro gasto. La casa
ve cuánto se descontó y el saldo pendiente. Solo las dos personas de la transferencia
ven su identificador, su fecha y si tiene comprobante en el detalle de ese gasto.
El historial del gasto mantiene los importes de cada cambio, incluso al liberar o anular
el pago.

Aunque se elimine un gasto, las dos partes pueden consultar los comprobantes que quedaron
asociados a su transferencia en **Transferencias**. La vista del gasto y MCP requieren un gasto
vigente. Las copias personales y de la casa omiten los archivos vinculados solo a gastos eliminados.

En MCP, `read_expense_file` requiere el permiso `expenses:read` para la casa autorizada. Con
`reimbursement_proof` verifica la membresía al buscar el archivo. Si no hay un comprobante de
transferencia visible, busca el último de esa transferencia adjunto al gasto solicitado. Si no
encuentra ninguno, devuelve `NOT_FOUND`.

## En la aplicación

Las pantallas están en `/transfers`. Solo quien hizo una transferencia y quien la recibió pueden
abrirla ahí. Ser administrador no da acceso.

1. **Registrar otro monto**, en el resumen, abre el formulario para esa persona. Pide el monto y el
   día en que se transfirió. Paga primero los gastos más antiguos, o los que elijas y en tu orden.
2. La revisión muestra cuánto paga de cada gasto y cuánto sigue pendiente. Si cambian los saldos,
   las transferencias parecidas o el dinero sin aplicar, Depto pide revisar de nuevo antes de guardar.
3. Si se corta la conexión, vuelve a intentarlo desde el mismo formulario. No se registra dos veces.
4. Si sales del formulario con Atrás o con un enlace, al volver encuentras lo que escribiste.
   **Reintentar registro** usa los datos y el comprobante originales aunque el saldo actual sea menor
   o ya no debas nada. Solo se conservan en esa pestaña hasta que se confirma el registro, recargas
   la página, cambias de casa o cierras sesión.
5. No se puede registrar más de lo que debes. Si el monto lo supera, Depto muestra por cuánto y pide
   comprobarlo en el banco, sin proponer un monto menor.
6. Si el pago cubre una compra posterior a la transferencia, la revisión lo señala. La transferencia
   conserva su fecha, pero esa deuda baja desde el día de la compra.
7. **Pagos** permite ver **Todos**, **Enviados** y **Recibidos**. En el detalle puedes
   consultar el historial, agregar un comprobante o anular una transferencia que nunca se hizo.

Si ya transferiste dinero que no paga ningún gasto, Depto lo avisa en todas las formas de pagar. En
**Registrar otro monto** y **Registrar pago total** pide confirmar que se trata de otra transferencia.
También avisa si ya registraste el mismo monto a la misma persona para el mismo día.

Para recuperar un gasto, abre **Gastos → Gastos eliminados** y revisa
qué deudas volverían a contar antes de restaurarlo. También puedes usar la herramienta MCP
`restore_expense`.

## Actualizar una instalación

### Antes de migrar

Antes de aplicar `0030`, verifica que esté en servicio el Worker de `ca43a360` o uno posterior
compatible con `0029`. La primera consulta debe devolver cero. Si hay aplicaciones posteriores,
detén la migración y revisa su origen antes de reconstruir el registro.

La segunda cuenta las aplicaciones revertidas antes de esta migración. Si hay alguna, recuerda a
quienes la registraron que comprueben si después volvieron a anotar el mismo pago. Depto conserva
ambos registros y no puede saber cuántas transferencias se hicieron en el banco.

```sql
SELECT COUNT(*) FROM reimbursement_allocations WHERE applied_at IS NOT NULL;
SELECT COUNT(*) FROM reimbursement_allocations WHERE reversed_at IS NOT NULL;
```

Anota un punto de recuperación de D1, junto con la hora y la versión del Worker publicada:

```bash
pnpm exec wrangler d1 time-travel info expenses-db
pnpm exec wrangler deployments list
```

El primer comando muestra un marcador (`bookmark`) del estado actual. Guárdalo fuera de la base. D1
conserva los marcadores por tiempo limitado: 30 días en el plan pago de Workers y 7 en el gratuito.

### Si algo falla después

Vuelve primero solo al Worker que estaba publicado justo antes de migrar. Esa versión funciona con la
base ya migrada, y así no se pierde ningún dato. Otras más antiguas pueden no hacerlo.

Restaurar la base es el último recurso. `wrangler d1 time-travel restore` la reemplaza completa,
no solo las tablas de esta migración:

- **Se pierde todo lo escrito después del marcador**, en todas las casas: gastos, pagos, correcciones,
  cuentas, sesiones y permisos de MCP.
- También se pierden las claves de reintento posteriores. Si alguien repite un pago hecho después del
  marcador, Depto lo registrará como nuevo.
- R2 no retrocede. Los archivos subidos después del marcador quedan sin referencia, y los que se
  borraron no vuelven.
- La base queda sin `0030`. El Worker nuevo no funciona con ella, así que publica a la vez la versión
  anterior.

Antes de restaurar, detén las escrituras, exporta la base con `wrangler d1 export` y anota el marcador
actual. El comando también devuelve uno que permite deshacer la restauración. Con esa copia podrás
revisar y volver a registrar a mano lo que se perdió.

### Migrar y publicar

La versión `ca43a360` es la más antigua a la que puedes volver. Reconoce el reparto original por
`applied_at IS NULL`, limita los comprobantes de transferencia a las dos partes y rechaza las
confirmaciones que no puede verificar. Con versiones anteriores, una pestaña abierta o un
asistente puede registrar otro pago al intentar reutilizar dinero que ya se aplicó a otro gasto.
Algunas versiones también permiten que otras personas vean archivos privados por MCP o en las
descargas de la casa. Después de volver a la versión anterior, pide que recarguen las pestañas
abiertas y esperen a la versión nueva para decidir cómo aplicar dinero ya registrado.

El Worker anterior reconoce los reintentos de pagos exactos por MCP aunque se hayan registrado
con fecha. Puede recuperar la respuesta original, pero no verifica la fecha. Si el pago es nuevo,
rechaza `paidOn`, `confirmedUnappliedMinor` y las confirmaciones de partes que no puede verificar.
La web pide esperar a que termine la actualización y MCP devuelve `PAYMENT_REVIEW_UNSUPPORTED`.
No quites los campos ni cambies la clave para intentar que el pago pase.
El Worker anterior reconoce un pago grupal registrado mientras al menos una cuota conserve su
confirmación. Si se reabrieron o reemplazaron todas, puede pedir otra revisión aunque el pago
ya exista. Espera al Worker nuevo y reintenta con la misma confirmación para recuperar el registro.
Si una versión distinta recibe la confirmación de un pago nuevo, tendrás que revisar de nuevo los
gastos y el dinero sin aplicar. Si la versión anterior no puede mostrar ese saldo, espera a que se
actualice.
El Worker nuevo compara la fecha por separado.
Si una clave ya se usó con otra fecha o sin ella, revisa el registro antes de intentar otro pago.
Al reintentar una transferencia anulada, el Worker anterior devuelve el pago original sin indicar
la anulación. No vuelve a aplicarlo. Para ver su estado actual, usa la versión nueva.

El asistente puede conservar la definición de las herramientas después de cambiar de versión.
Si faltan campos nuevos en una respuesta, como `unappliedMinor`, no supongas que son cero. Vuelve
a consultar `tools/list` y espera a que el servicio muestre el estado actual antes de registrar
otro pago. Si una conexión anterior rechaza la respuesta, actualiza las herramientas y reintenta
con la misma clave y los mismos datos para recuperar el resultado.

Aplica la migración antes de publicar el Worker nuevo:

```bash
pnpm cf:build
pnpm db:migrate:remote
pnpm run deploy:cf --secrets-file=.env.deploy
```

Es una sola migración, `0030_reimbursement_ledger.sql`. Amplía las tablas, crea la transferencia de
cada parte que ya estaba pagada y registra los pagos desde ese momento. No cambia saldos, versiones,
historial ni reintentos.

Wrangler la aplica completa o no aplica nada. Si falla, la base queda como estaba y puedes volver a
ejecutar el comando. No la dividas ni ejecutes sus instrucciones por separado: un pago antiguo que
se reabriera a mitad de camino se quedaría sin transferencia.

La versión anterior del Worker sigue leyendo y escribiendo después de migrar, también sobre los pagos
antiguos. Los disparadores de la base registran sus pagos, liberan el dinero al reabrir o corregir
una parte y conservan los comprobantes reemplazados. Si vuelves a `ca43a360`, los comprobantes
adicionales que se guardaron solo en el registro nuevo siguen en R2. Podrás consultarlos de nuevo
cuando vuelvas a publicar el Worker de `0030`. Mientras tanto, una consulta por `proofId`
devuelve `PROOF_HISTORY_UNAVAILABLE`. Conserva el identificador para volver a consultar el mismo
archivo. Si solo envías `shareId`, recibirás el comprobante actual, que puede ser otro.

### Qué se reconstruye

La migración solo usa lo que la parte pagada ya decía: quién la marcó, cuándo, por cuánto y en qué
pago completo. Esas transferencias no tienen `paid_on`, porque nadie indicó el día, y se distinguen
por `evidence`:

- `recorded`: se registró en el momento del pago.
- `reconstructed`: se reconstruyó y cubre todo lo que se sabe del pago.
- `reconstructed_unverified`: viene de un pago completo del que ya no queda todo, o que no guardó
  cuánto cubría. El monto original pudo ser mayor.

Al reintentar uno de esos pagos completos, la respuesta separa lo confirmado (`amountPaidMinor`) de
lo que Depto todavía conoce (`recordedMinor`). Si se confirmaron $900 y solo quedan $500, informa
ambos montos y `reconstructed_unverified`. No explica la diferencia, porque nada indica qué pasó con
ella. `recordedMinor` se divide en `appliedMinor`, `heldMinor` y `unappliedMinor`.

En la lista y el detalle, `amountMinor` representa el monto documentado. Para un pago incompleto,
`originalAmountMinor` muestra el monto confirmado si se conoce en pesos. Si es `null`, solo se
conoce el mínimo documentado. Al revisar posibles duplicados, Depto compara el monto confirmado
cuando se conoce. La diferencia nunca queda disponible para pagar otro gasto.

Algunas confirmaciones antiguas sumaban gastos de distintas monedas. Aunque solo sobrevivan
asignaciones en pesos, el historial puede mostrar que la misma persona pagó en otra moneda a la
misma contraparte en ese instante. En ese caso Depto omite el total original en pesos, conserva
el monto documentado y señala `unsupportedCurrency` al reintentar la confirmación.

Los pagos que se reabrieron o recalcularon antes de `0030` no se reconstruyen. Los montos exactos ya
tenían su transferencia. Si alguno se revirtió antes, su dinero aparece sin aplicar y sin motivo.
Si después marcaste el gasto como pagado, ambos registros pueden corresponder a la misma
transferencia. Revisa el comprobante y el historial antes de aplicar ese dinero a otra deuda.
Si el historial indica que se reabrió una parte o se reemplazó un comprobante, Depto pide revisar
el pago actual antes de aceptar cambios, incluso si la parte sigue teniendo el mismo identificador.

Reconstruir una transferencia no agrega eventos al historial del gasto, porque no es algo que ocurrió
al migrar. Lo que pase después sí queda: cada vez que se libere o se vuelva a aplicar, a ese gasto o
a otro, el historial guarda un evento con la fecha y la persona de ese momento. La transferencia
conserva su fecha de registro original.

Si revisas el espacio de R2, recuerda que los comprobantes reemplazados y los de pagos reabiertos
se conservan. No apliques reglas de expiración al prefijo `payment-proofs/`.

## Comprobar el registro

Esta consulta cuenta las partes cuyo monto pagado no coincide con sus transferencias. Después de
migrar no debe devolver filas. Un valor positivo es un pago antiguo con datos imposibles, que la
migración omitió sin cambiar su saldo. Un valor negativo siempre es un error:

```bash
pnpm exec wrangler d1 execute expenses-db --remote --command \
  "SELECT SIGN(uncovered_minor) AS sign, COUNT(*) AS shares, SUM(uncovered_minor) AS minor
   FROM expense_share_coverage WHERE uncovered_minor <> 0 GROUP BY 1"
```

## Para quien construya sobre el registro

`src/lib/services/transfers.ts` revisa y registra transferencias, y valida y guarda sus comprobantes.
`src/lib/db/transfer-history.ts` consulta el historial de una persona, y `src/lib/db/transfers.ts`
reúne las correcciones. La web usa las tres capas a través de `/api/transfers`, que exige una sesión
y no acepta tokens. El contrato está en
[`openapi.yaml`](../specs/001-shared-expense-tracker/contracts/openapi.yaml).

| Servicio                   | Uso                                                                             |
| -------------------------- | ------------------------------------------------------------------------------- |
| `reviewActorTransfer`      | Revisar un monto. Incluye transferencias parecidas y dinero sin aplicar.        |
| `recordActorTransfer`      | Registrar lo revisado, con o sin comprobante. Repetir la misma clave es seguro. |
| `attachActorTransferProof` | Agregar un comprobante. Repetir el mismo archivo no lo duplica.                 |
| `listTransfers`            | Transferencias enviadas, recibidas o por resolver.                              |
| `findTransferDetail`       | Una transferencia con los nombres y los saldos actuales de los gastos que paga. |
| `findUnappliedMoney`       | Dinero enviado que no paga ningún gasto, agrupado por quien lo recibió.         |

| Operación                                     | Uso                                                                        |
| --------------------------------------------- | -------------------------------------------------------------------------- |
| `findTransfer`, `listUnappliedTransfers`      | Consultar una transferencia o el dinero sin aplicar, en ambos sentidos.    |
| `previewTransferApplication`, `applyTransfer` | Aplicar dinero liberado a otros gastos.                                    |
| `releaseAllocation`                           | Dejar de aplicar la transferencia a un gasto.                              |
| `voidTransfer`                                | Anular la transferencia. Recibe las asignaciones activas que se revisaron. |

- Solo quien debe el dinero puede corregir su transferencia. Desde
  [su página privada](departures.md), quien salió de la casa puede aplicar dinero disponible
  a deudas con la misma persona y anular transferencias propias que registró desde su salida.
  Si hay un pago acordado pendiente, debe aclarar si lo envió antes de registrar otro pago
  a cualquiera de los dos destinatarios.
- Si hay una deuda pendiente en otra moneda entre las dos personas, en cualquier dirección,
  Depto rechaza la revisión, el registro y la aplicación de dinero con `422 UNSUPPORTED_CURRENCY`,
  aunque se hayan elegido solo gastos en CLP. Los reintentos de operaciones ya confirmadas siguen
  devolviendo el resultado original.
- Una transferencia vinculada a un gasto en otra moneda queda disponible solo para consulta.
  Sus montos quedan fuera del dinero en pesos que se puede aplicar a otros gastos, también si la
  migración la reconstruyó a partir de un pago completo en dos monedas. Si se reabre su parte en
  CLP y se vuelve a marcar como pagada por el mismo monto, sigue siendo la misma transferencia.
- Para liberar una asignación, envía el saldo pendiente que se mostró. Para anular la transferencia,
  envía cada asignación activa con lo pagado y pendiente en esa parte. Si cambió otro pago del mismo
  gasto, la persona podrá revisar cuánto volverá a deber antes de continuar.
- `changed` significa que algo cambió desde la revisión y no se escribió nada. Muestra los datos
  nuevos y pide otra confirmación.
- `held` significa que un gasto eliminado retiene el dinero. Hay que restaurarlo primero.
- Repetir una operación confirmada devuelve `replayed` y no la aplica dos veces.

### Una herramienta MCP `preview_reimbursement`

- Llama a `reviewActorTransfer` con el actor del token y entrega la revisión completa. El
  `confirmationToken` identifica a las personas, la fecha, los gastos en su orden, sus versiones y
  montos, los saldos en ambas direcciones, las posibles coincidencias y el dinero sin aplicar.
- Registra con `recordActorTransfer` y la misma entrada. Si responde `changed`, muestra
  `current.review` y pide otra confirmación. No vuelvas a confirmar por tu cuenta.
- Antes de registrar, muestra `similar` y `unapplied`. Si hay dinero sin aplicar, comprueba con la
  persona si ya anotó ese pago otra vez y si ahora está registrando otra transferencia.
- `paidOn` es opcional en el servicio, pero obligatorio en la web. Envíalo solo si la persona dijo
  la fecha. El último día admitido por la web y MCP es hoy en `America/Santiago`.
- `record_reimbursement` identifica el comprobante por su `file_id`, y el servicio, por su contenido.
  Si la herramienta pasa a usar el servicio, conserva la huella anterior: de lo contrario, un
  reintento pendiente con comprobante se rechazaría como conflicto.

### Pantallas nuevas

- `transfer-draft.tsx` guarda las transferencias en curso y su clave de reintento en la memoria de
  la pestaña. Cada cuenta y casa tiene su propio `TransferDraftScope`. Al cambiar de casa o de
  cuenta se descartan los borradores. Las pestañas se avisan de los cambios de sesión sin enviar
  montos, datos de la transferencia ni archivos. Si llega la respuesta después de volver al selector
  de personas, aparece un enlace al registro. No guardes los borradores en el almacenamiento del
  navegador ni en la dirección.
- Toda forma nueva de registrar un pago debe mostrar `UnappliedMoneyNotice`. **Marcar pagado** solo
  reutiliza una transferencia si la parte se reabrió, debe el mismo monto y nadie lo editó desde
  entonces. **Registrar pago total** nunca reutiliza dinero: siempre crea otra transferencia.
- Envía siempre lo que la persona revisó: el `id` de la parte y cuánto debía, o cero si ya estaba
  pagada. Así Depto rechaza un cambio pedido sobre otra versión, también al reabrir o cambiar un
  comprobante.

## Para un estado de cuenta

- Ordena y agrupa las transferencias por `paid_on`. Si es nula, usa el día de `created_at` en
  `America/Santiago` e indica que es la fecha de registro.
- Muestra las transferencias aparte de los gastos. La fecha del gasto es la de la compra.
- Un pago parcial aparece una vez, por el monto completo, con el detalle de lo que pagó. Sumar sus
  asignaciones omitiría el dinero sin aplicar.
- Incluye las anuladas solo como antecedente, con monto cero en los totales.
- Muestra a quienes dejaron la casa por su nombre. `findTransferDetail` indica si siguen en ella.

## Para quien exporte los datos

- Exporta `reimbursements`, `reimbursement_allocations` y `reimbursement_proofs` completas, incluidas
  las asignaciones liberadas y las transferencias anuladas.
- Identifica cada asignación por su `id`. Una transferencia puede aplicarse más de una vez al mismo
  gasto, así que el par transferencia y gasto ya no es único.
- Mantén separadas `created_at` y `paid_on`. Si `paid_on` es nula, informa que la fecha se desconoce.
- Incluye `evidence`: solo `recorded` fue registrado en el momento del pago.
- `by_mark` indica que el monto se aplicó al marcar la parte completa como pagada, y no cambia.
  `counted_as_partial` y `reuse_closed_at` solo determinan qué pasa al reabrir o volver a pagar la
  parte. No los uses para describir el origen de un pago.
- Suma los montos por separado con `reimbursement_totals`: aplicado, retenido en gastos eliminados y
  sin aplicar. No descuentes el dinero sin aplicar de las deudas.
- `expense_share_payment_proofs` puede tener filas con `share_id` nulo. Solo evitan que una versión
  anterior borre un archivo. Usa `reimbursement_proofs` para el historial.
- `idempotency_key` y `request_hash` son datos internos de reintento. No los exportes.
