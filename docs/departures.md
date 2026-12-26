# Salir de una casa y quedar al día

Cuando alguien deja la casa, sus deudas no desaparecen. Depto permite indicar su último día, revisar
lo pendiente, acordar las cuentas que faltan y pagar aunque ya no tenga acceso a la casa.

## Dos fechas distintas

- **Último día en la casa** (`departures.departure_on`): lo indica la propia persona o alguien que
  administra. Sirve para repartir cuentas y fechar el estado final. No quita el acceso.
- **Término del acceso** (`participants.left_at`): lo registra Depto al salir o quitar a alguien.

Una puede ocurrir mucho antes que la otra. Ninguna se deduce de la otra. La migración no inventa
salidas para quienes ya no estaban: aparecen sin último día hasta que alguien lo indique.

Lo pendiente se puede revisar y pagar después de cualquiera de las dos. La página de la salida lo dice
junto a las fechas.

El último día se puede corregir y cada cambio queda en el historial. Si ya se propuso una cuenta
prorrateada, hay que volver a acordarla aunque se recupere la fecha original. Una cuenta que ya
se convirtió en gasto se conserva. Si la persona vuelve a entrar,
esa salida queda cerrada y conserva cuándo terminó el acceso. Una salida posterior es otra.

## Qué mueve los saldos

Solo los gastos y las transferencias. Indicar un día, proponer una cuenta o guardar un estado final
no cambia ninguna deuda. Lo que alguien debe y lo que le deben se muestra siempre por separado, sin
compensarlo.

Una cuenta del último periodo o un ajuste pasa por estos estados:

| Estado                              | Qué significa                                                      |
| ----------------------------------- | ------------------------------------------------------------------ |
| `expected`                          | La cuenta no ha llegado. No tiene monto y nadie puede aceptarla.   |
| `proposed`                          | Tiene monto y espera la respuesta de cada persona incluida.        |
| `outdated`                          | Cambió el último día o se descartó la salida. Hay que rehacerla.   |
| `applied`                           | Todas las personas aceptaron. Ya es un gasto.                      |
| `declined`, `withdrawn`, `replaced` | Se cerró sin efecto. Corregir una propuesta la reemplaza por otra. |

Cada persona acepta solo por sí misma, incluida la que recibe el dinero. Quien propone acepta al
proponer, si tiene una parte. La última aceptación crea el gasto en la misma transacción.

Antes de enviar, el formulario dice qué acepta quien propone y quiénes faltan. Si propone un ajuste
entre otras dos personas, no acepta nada.

Anotar una cuenta que no ha llegado no es aceptarla. El formulario guarda solo el nombre y el periodo,
aunque antes se haya escrito un monto o elegido quién pagó. Todo eso se indica al agregar el total.

Si alguien responde mientras otra persona corrige la misma propuesta, no se pierde lo escrito:

- Si ya es un gasto, o alguien envió otra corrección, no se puede enviar. Se cobraría dos veces.
- Si se rechazó o se retiró, se envía como una propuesta nueva.

El gasto acordado no puede cambiar de monto, fecha, reparto ni pagador, y tampoco eliminarse. La
revisión de una corrección lo dice antes de mostrar cifras. Para corregirlo, acuerden otro ajuste. Sí
se pueden editar su nombre, categoría y descripción.

### Cómo se reparte una cuenta

La persona que sale paga una parte igual solo por los días que estuvo, contando su último día:

```text
su parte = total × días presentes ÷ días del periodo ÷ personas
```

Se redondea al peso más cercano y el medio peso sube. El resto se divide en partes iguales entre las
demás personas. Si sobran pesos, van uno a uno a las primeras de la lista. La suma siempre es exacta.

Por ejemplo, una cuenta de $45.870 por 30 días entre tres personas, con 18 días presentes, deja
$9.174 para quien sale y $18.348 para cada una de las otras dos.

Lo que consumió cada persona no es lo mismo que lo que debe. Quien pagó no se debe su propia parte, así
que el **reembolso** es el total menos esa parte. En una cuenta de $31.000 por diciembre entre tres
personas, con salida el día 18, los consumos son $6.000, $12.500 y $12.500. Si pagó una de las que se
quedan, le deben $18.500. Si pagó alguien que no usó el servicio, le deben los $31.000.

El periodo puede tener hasta 367 días, para que una cuenta anual termine en la misma fecha en que
empezó. El formulario no muestra un reparto si el total o el periodo no son válidos, ni si el periodo
empieza después del último día.

Cada cuenta reparte los días de una sola persona que sale. Si dos personas salieron en el mismo
periodo, usen un ajuste para la segunda.

## Acuerdos entre varias personas

Un [acuerdo](settlements.md) descuenta deudas sin que cada persona se pague. Por eso cada deuda separa
lo **pagado** con transferencias de lo **descontado por un acuerdo**. Si el acuerdo incluyó una
transferencia, esta aparece una sola vez, entre quien la hizo y quien la recibió.

Al terminar el acceso:

- Los acuerdos que no se aplicaron quedan sin efecto. Si todos habían aceptado una
  transferencia, quien iba a pagar debe aclarar si la hizo. Puede guardar el pago sin aplicarlo,
  reconocer una transferencia registrada o indicar que no envió dinero.
- Los aplicados siguen vigentes. Quien salió ve los suyos, con sus propias deudas y quiénes los
  aceptaron. De las deudas entre otras personas solo ve cuántas son. El pago lo ven solo sus dos partes.

Cualquiera de las personas del acuerdo puede pedir deshacerlo. Vale únicamente si aceptan las mismas
personas, cada una desde su cuenta, y entonces cada deuda recupera exactamente lo descontado. Pedirlo
cuenta como aceptar. Quien propuso puede retirarla y quien todavía no ha aceptado puede rechazarla.
En ambos casos el acuerdo sigue aplicado. Quien salió puede responder a una solicitud de reversa
y acordar cuentas de su salida, pero no puede proponer nuevas compensaciones.

Deshacerlo no se puede repetir al revés: como alguien ya no está en la casa, no se puede volver a hacer
el mismo acuerdo. La página lo advierte antes de confirmar.

## Dinero que no está pagando nada

| Situación                                                                | Qué muestra Depto                          | Cómo resolverlo                                                                                                                                                |
| ------------------------------------------------------------------------ | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Una transferencia quedó sin aplicar, por ejemplo al deshacer un acuerdo. | El monto disponible y quién lo tiene.      | Quien la hizo la usa en lo que le deba a la misma persona, sin transferir otra vez. Si no le debe nada, quien la recibió devuelve el dinero en su banco.       |
| Un gasto eliminado conservó dinero reservado.                            | El monto retenido.                         | Alguien de la casa puede restaurar el gasto. Mientras tanto, ese dinero no cubre otra deuda.                                                                   |
| Al eliminar un gasto se conservó saldo a favor.                          | El crédito que queda disponible.           | Depto lo descuenta de los próximos gastos entre las mismas personas, incluidas las cuentas de salida. Una restauración recupera solo el crédito que no se usó. |
| El pago se anuló o archivó.                                              | El movimiento en su historial.             | Ese monto no se puede volver a usar.                                                                                                                           |
| Se transfirió por un acuerdo que no llegó a aplicarse.                   | Que el acuerdo no tiene efecto y el monto. | Quien pagó identifica la transferencia existente o registra el envío sin aplicarlo. Revisen su estado en Transferencias antes de volver a pagar.               |

Al registrar una transferencia nueva, Depto avisa si la misma persona ya tiene dinero disponible.

Una devolución hecha en el banco no se registra en Depto. La transferencia original sigue apareciendo
con dinero disponible, aunque ya se haya devuelto. Revisen el saldo antes de devolver dinero,
especialmente si hay crédito que Depto aplicará automáticamente.

## Gastos antiguos en otra moneda

Se muestran con su monto y su moneda, aparte de los totales en pesos. Con ellos Depto rechaza lo que
tendría que sumar o convertir: guardar un estado final, registrar o aplicar una transferencia entre esas
dos personas y deshacer un acuerdo que los incluya. No se convierten ni se tratan como pesos.

## Estado final

Es una copia numerada de lo pendiente: deudas en ambos sentidos, transferencias relacionadas,
acuerdos vigentes o en curso, cuentas por acordar y el mes de la salida. No se edita ni se borra. Depto
muestra junto a cada línea cuánto queda hoy. Si una deuda se termina de pagar después de perder
el acceso, se conservan también los abonos anteriores de esa deuda, aunque no se haya guardado
un estado antes de saldarla. El saldo pendiente no los vuelve a sumar. Si vuelves a la casa y sales
otra vez, los pagos de deudas ya saldadas de la salida anterior se quedan en su historial.

Abre **Transferencias relacionadas** para ver qué pagaba cada transferencia y cuánto estaba
disponible al guardar la copia. Esta sección no incluye pagos anulados ni archivos de comprobantes.
En **Cuentas y ajustes de la salida** puedes ver qué propuestas faltaba acordar y cuánto te
correspondía. Si algo cambia, se puede guardar otro estado. Deshacer un acuerdo no modifica
las copias anteriores.

## Qué ve quien ya no está en la casa

**Tus casas → Casas que dejaste** abre una página privada por cada casa. Muestra solo:

- Los montos pendientes entre esa persona y cada contraparte, y los que ya documentó.
- Las transferencias relacionadas con esas cuentas y sus comprobantes.
- Las propuestas de su salida, o las que la incluyen.
- Los [acuerdos entre varias personas](#acuerdos-entre-varias-personas) en que participa.

No muestra otros gastos, recibos, deudas entre otras personas, datos bancarios ni información de la
casa. Al decidir sobre una propuesta se ve a quién se le pagaría. Si ya pagaste la cuenta, ves quiénes
te reembolsarían y cuánto corresponde a cada persona. Estos nombres solo sirven para revisar esa
propuesta. No habilitan nuevos ajustes ni revelan las partes de esas personas en
otras cuentas. Las demás personas sin montos compartidos aparecen agrupadas. No hay acceso por MCP
ni con aplicaciones conectadas.

Puede registrar transferencias que ya hizo en su banco, con fecha y confirmación obligatorias, y
anular las que registró después de perder el acceso. Las anteriores no se pueden anular desde ahí.

La revisión avisa de pagos similares y dinero sin aplicar. Cuando un pago acordado quedó sin
confirmar, resuélvelo al comienzo de la página antes de registrar otro pago a cualquiera de
los dos destinatarios posibles. Si se pierde la
respuesta, se puede reintentar el mismo envío con su comprobante mientras siga abierta la página.
Tras salir de la página, conviene comprobar el registro antes de empezar de nuevo.

El acceso se comprueba en la misma lectura que las cuentas y los acuerdos de la persona, antes
de abrir un comprobante y dentro de cada escritura. Si la persona vuelve a entrar o su cuenta
se deshabilita, la página deja de funcionar. También funciona si la casa se cerró.

## Límites

- Quien no tiene cuenta, o la tiene deshabilitada, no puede aceptar ni usar esta página. Tampoco se
  puede deshacer un acuerdo suyo hasta que recupere la cuenta.
- Como en el resto de Depto, solo quien debe registra su pago. Quien recibe no puede marcarlo.
- No se envían avisos de las propuestas. Se ven en **Resumen** y en **Tus casas**.
- Una casa necesita su última persona administradora. Las reglas para salir no cambian.

## API web

Todas las rutas usan la sesión web. Las escrituras exigen el mismo origen que el resto de Depto.

| Ruta de integrante                        | Uso                                                                                                                               |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /api/departures`                     | Envía `participantId`, `departureOn` y `version: null` para crear. Para corregir incluye el `departureId` y la versión revisados. |
| `POST /api/departures/{id}/cancel`        | `{ version }`. Solo mientras la persona sigue en la casa.                                                                         |
| `POST /api/departures/{id}/statements`    | `{ reviewToken }`. Guarda el estado final revisado.                                                                               |
| `POST /api/departures/{id}/charges`       | Propone `expected`, `bill` o `adjustment`.                                                                                        |
| `POST /api/departure-charges/{id}/answer` | `{ answer: "agree" \| "decline" }`.                                                                                               |

Quien salió usa `/api/former/{participantId}/…`, siempre para sí:

| Ruta                                                          | Uso                                      |
| ------------------------------------------------------------- | ---------------------------------------- |
| `PUT departure`                                               | Indica o corrige su último día.          |
| `POST statements`, `POST charges`, `POST charges/{id}/answer` | Igual que las rutas de integrante.       |
| `POST transfers/preview`, `POST transfers`                    | Revisa y registra una transferencia.     |
| `POST transfers/{id}/application/preview`, `…/application`    | Aplica dinero propio que quedó liberado. |
| `POST transfers/{id}/void`                                    | Anula una transferencia propia.          |
| `GET transfers/{id}/proofs/{proofId}`                         | Descarga un comprobante visible.         |
| `POST agreements/{id}/reversal`                               | Pide deshacer un acuerdo aplicado.       |
| `POST agreements/{id}/decision`                               | Responde una solicitud para deshacer.    |
| `POST agreements/{id}/payment`                                | Aclara un pago acordado antes de salir.  |

`decision` recibe `{ decision: "agree" | "decline" | "withdraw" | "close" }` para una solicitud
de reversa específica. Cualquier otro acuerdo responde 404, aunque la persona participe en él.
`payment` requiere el token de la revisión y una de las opciones `not_sent`, `recorded` con
`transferId` o `unapplied` con `paidOn`. No admite aplicar el acuerdo después de salir.

`POST transfers` recibe un formulario con `transfer` en JSON y `proof` opcional. Un encabezado
`Authorization` siempre se rechaza con 401. Una membresía ajena o activa responde 404.

Códigos que debe manejar un cliente:

- `409 DEPARTURE_CHANGED`: algo cambió desde la revisión. No se escribió nada.
- `409 REQUEST_CONFLICT`: la clave de la solicitud ya se usó con otros datos.
- `409 DEPARTURE_AGREED`: el gasto viene de una salida y no se puede cambiar. También lo responde la
  revisión de una corrección o eliminación. MCP usa el mismo código.
- `422`: hay gastos en otra moneda. No se escribió nada.

Repetir una solicitud con la misma clave y los mismos datos devuelve el resultado original. La clave
es `requestKey` en las propuestas e `idempotencyKey` en las transferencias.

## Para integrar las cuentas de la casa

[Cuentas del mes](household-bills.md) ya lo hace con `proposeBillCharge`. Corregir la propuesta desde la
salida mantiene la cuenta en la propuesta vigente. Para integrar otro módulo sin duplicar el acuerdo ni
el reparto, pasa a `proposeCharge` un `attach` con tus escrituras, que se confirman junto con la
propuesta. Los pasos son:

1. Cuando una cuenta esperada cubre el último periodo de alguien, llama a `proposeCharge` con
   `kind: "expected"`. Guarda el `chargeId` en la cuenta.
2. Al llegar el total, calcula las partes con `prorateBill` y `withCreditor`, muéstralas y llama a
   `proposeCharge` con `kind: "bill"` y `replacesId`. Guarda el nuevo `chargeId`.
3. Lee `departure_charges.expense_id`. Es nulo hasta que todas las personas aceptan. Después es el
   gasto de la cuenta. No crees otro.

La API todavía acepta un `creditorId` opcional en `expected`. Envíalo solo si una persona lo eligió a la
vista: la lista dirá «La pagará…», nunca que ya la pagó. Para mostrar lo que se debe a quien pagó, usa
`reimbursement` sobre las mismas partes. Para validar el periodo, usa `billPeriodProblem`.

Usa una `requestKey` estable, por ejemplo el identificador de la cuenta y su versión. El servidor
vuelve a calcular las partes y responde `changed` si no coinciden con las revisadas. No escribas en
las tablas `departure_*` directamente: los disparadores exigen una persona que actúe.

La lectura para otros módulos está en `getAccounts` (vista restringida) y `getAccountsForMembers`, de
`src/lib/db/departure-accounts.ts`. Un `AccountLine` conserva `shareId`, `expenseId` y
`expenseVersion`, y separa `paidMinor` (transferencias) de `settledMinor` (acuerdos). Revisa `currency`
antes de sumar.

## Actualizar una instalación

`0034_household_departures.sql` agrega tablas y disparadores. Reemplaza la vista
`settlement_blockers` de `0033` conservando sus columnas y el disparador
`settlement_participants_insert_guard` para que los firmantes puedan deshacer un acuerdo después
de salir. No cambia filas. Aplícala antes de publicar el
Worker.

La versión anterior sigue funcionando sobre el esquema nuevo. Después de volver atrás hay tres
diferencias:

- No existe la página de quien salió, así que una solicitud para deshacer un acuerdo con esa persona
  queda esperando su respuesta hasta que regrese la versión nueva. El acuerdo sigue aplicado.
- Si intenta cambiar un gasto acordado, la base lo impide y muestra un error genérico.
- Si alguien vuelve a entrar, no se copia el término de su acceso anterior a la salida. La página
  muestra que terminó, sin fecha.

## En la exportación

| Archivo                | Contenido                                                                  |
| ---------------------- | -------------------------------------------------------------------------- |
| `salidas`              | Último día y término del acceso, por separado.                             |
| `salida_historial`     | Cada día que se indicó, quién lo hizo y cuándo.                            |
| `salida_cuentas`       | Últimas cuentas y ajustes propuestos, también los cerrados sin efecto.     |
| `salida_cuenta_partes` | Cuánto toma cada persona y cuándo aceptó.                                  |
| `salida_estados`       | Estados finales. `contenido` tiene un campo `format` para futuros cambios. |

- Una cuenta con fecha en `aplicada` ya está en `gastos`, en `gasto_id`. No sumes propuestas ni estados
  finales a los saldos.
- La copia de la casa incluye todo. La personal incluye completa la salida propia. De las demás trae
  solo el último día y las cuentas compartidas, sin su historial ni sus estados finales.
- No se exportan `request_key`, `request_hash` ni `review_token`. El estado final omite los
  identificadores de cuenta y de comprobantes.
- Solo exporta quien sigue en la casa. Conviene descargar la copia personal antes de salir. Después
  quedan la página privada y los estados finales.
