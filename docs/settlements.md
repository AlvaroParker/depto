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
