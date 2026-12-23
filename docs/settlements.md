# Compensaciones de deudas

Cuando Ana le debe $8.000 a Beto y Beto le debe $5.000 a Ana, pueden acordar descontar
$5.000 de cada deuda. Ana queda debiendo $3.000. Nadie transfirió los $5.000 y ese monto
no genera saldo a favor. La misma regla funciona en una cadena que vuelve a la primera persona.

En **Resumen → Simplificar deudas → Tus acuerdos**, cada participante puede revisar los
montos originales, las personas que aceptaron y las fechas. El resto de la casa conserva el
historial de cada gasto. Las respuestas también se incluyen en la exportación completa que
puede descargar quien administra la casa.

## Proponer y responder

1. Abre **Simplificar deudas** y revisa las compensaciones sin transferir dinero.
2. Elige **Proponer compensación**. Comprueba quiénes participan, los gastos y los montos.
   **Proponer y aceptar** registra solo tu respuesta.
3. Cada persona entra en **Tus acuerdos**, abre la propuesta y revisa el detalle.
   Al recibir la última aceptación, la casa descuenta el mismo monto de cada deuda.
   Si alguien rechaza la propuesta o quien la creó la retira, no cambia ningún saldo.

Si se corta la conexión, reintenta en el mismo diálogo o consulta **Tus acuerdos** antes de
empezar de nuevo. Si la propuesta quedó desactualizada, ciérrala y vuelve a revisar los saldos.
Para deshacer un acuerdo, ábrelo y elige **Proponer deshacerla**. Hasta que todos vuelvan a
aceptar, sigue vigente.

## Qué cambia en los saldos

Cada acuerdo se aplica completo, con la aceptación de todas las personas involucradas.
Si cambian las partes, sus saldos o las membresías revisadas antes de que se aplique,
hay que volver a revisar la propuesta. No se deduce dinero de registros históricos incompletos.

En cada parte, el monto original se divide entre los pagos aplicados, lo compensado por acuerdo
y lo pendiente. Para conservar la compatibilidad, el campo `reimbursedMinor` incluye lo
compensado. Para obtener solo los pagos, descuenta `settledMinor` (cero si no aparece).
El estado `paid` indica que ya no queda deuda, incluso cuando solo hubo una compensación.
La copia de los movimientos separa los pagos y las compensaciones. El estado de cuenta incluye
las compensaciones vigentes desde la fecha en que se aplicaron o la del último gasto si es posterior.

Se puede pagar lo que falta y corregir un pago sin deshacer la compensación. Para cambiar la fecha,
el reparto, el total o quién pagó, o para eliminar un gasto vinculado, el grupo debe deshacer
primero el acuerdo. La reversa necesita una nueva aceptación de todas las personas. Recupera
solo lo compensado, conserva los pagos reales y deja constancia de ambas decisiones.

## Actualizar la instalación

Antes de aplicar `0032_debt_offsets.sql`, guarda un marcador de Time Travel. Esta migración
añade el registro de acuerdos y ajusta el cálculo de cobertura sin cambiar pagos ni saldos previos.
Conserva las decisiones de guardar saldo, anular o archivar de la migración `0031`.

Publica primero la versión que muestra los acuerdos y comprueba que recibe todo el tráfico.
Antes de habilitar las decisiones, verifica saldos, estados de cuenta y exportaciones.
Si falla la primera publicación y no se han registrado acuerdos, el Worker de `0031`
puede seguir atendiendo con la migración instalada. Desde el primer acuerdo, vuelve solo a
una versión que lea las compensaciones. Conserva el esquema y los archivos.

## Registro de pagos por acuerdo

Cada pago que cambia de destinatario se confirma por separado. Si aparecen dos montos
para la misma persona, no los sumes en una sola transferencia. Si comparten un gasto,
resuelve la primera propuesta y vuelve a revisar los saldos antes de hacer la siguiente.

Un pago redirigido usa una transferencia real. Si Ana le debe a Beto y Beto le debe a Carla,
los tres pueden acordar que Ana le pague a Carla. La última aceptación deja los saldos intactos.
La casa descuenta el monto de las dos deudas solo cuando Ana confirma el pago. Beto ve el
ajuste en ambas deudas. El pago y sus comprobantes quedan entre Ana y Carla.

1. En **Simplificar deudas**, Ana abre **Ver de qué deudas sale** y elige **Proponer pago**.
   Cada propuesta cubre un solo grupo de gastos por el monto indicado. Aunque varias
   propuestas tengan el mismo destinatario, cada una necesita su propia transferencia.
2. Beto y Carla revisan a quién se pagaría y cómo quedaría cada deuda. Si ambos aceptan,
   Ana encuentra **Revisar pago acordado** en su resumen. Depto no envía dinero.
3. Ana comprueba si ya hizo la transferencia. Si la hizo, indica la fecha real y confirma.
   Si ya la había registrado antes, identifica el pago existente. Depto cierra la propuesta
   sin aplicarlo por segunda vez. Si no va a pagar, elige **No envié el dinero**.
4. Si cambiaron las deudas después de la aceptación y Ana ya pagó, puede guardar la
   transferencia sin aplicarla. Podrá revisarla con Carla desde **Transferencias**.

Mientras falte la confirmación, no se puede registrar un nuevo pago a ninguno de los dos
destinatarios posibles. Si la conexión se corta, revisa el acuerdo antes de volver a
transferir dinero. Para agregar un comprobante, abre **Ver transferencia**.

La migración `0033_settlement_redirects.sql` conserva las compensaciones existentes. Amplía
la vista de totales con el monto aplicado a la cadena, sin crear pagos ficticios en sus tramos.
Una reversa recupera las deudas y deja el pago en el historial, disponible para corregirlo.
Un pago guardado sin aplicar nunca se descuenta automáticamente de otros gastos.

Antes de migrar, guarda un nuevo marcador de Time Travel. Actualiza primero la versión que
muestra estos pagos. Mientras nadie haya propuesto uno, la versión anterior puede seguir
registrando compensaciones. Una vez habilitados los pagos por acuerdo, vuelve solo a una
versión que permita revisar los pagos pendientes. Aunque no esté disponible proponer ni
aceptar otros acuerdos de pago, quien iba a transferir puede confirmar el envío, identificar
el pago existente o cerrar el acuerdo si no envió el dinero.

Si quien pagó había registrado el mismo monto a esa persona al marcar un gasto o pagar
varios juntos, también puede reconocer ese pago. Se conserva el destino que ya tenía.
Solo una transferencia nueva y confirmada para el acuerdo puede reducir las deudas.

Las aceptaciones individuales determinan cuándo se puede confirmar un pago. La columna
`ultima_aceptacion` de la exportación indica la hora más reciente de esas respuestas y queda
vacía mientras falte alguna. El orden en que el servidor recibió las solicitudes no influye
en el resultado.

## Consultar el plan desde un asistente

Con el permiso `settlements:read`, [`get_settlement_plan`](../specs/002-mcp-expense-integration/contracts/mcp-tools.md#get_settlement_plan) muestra las deudas vigentes y explica las sugerencias de la casa conectada. Cada pago a otra persona requiere su propia transferencia. El asistente no recibe los datos para proponer, aceptar ni confirmar un pago. Esas decisiones se toman en la web.
