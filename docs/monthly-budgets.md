# Presupuestos del mes

En **Casa → Presupuestos**, elige un mes y una vista. En **Personal**, solo tú
puedes consultar y cambiar tus límites dentro de esa casa. En **Casa**, todos
los integrantes pueden verlos y solo quienes administran la casa pueden cambiarlos.
Un límite de $0 es válido. Quitar el límite deja la categoría sin presupuesto.
Los límites no se copian al mes siguiente ni cambian gastos, pagos o reembolsos.

## Cómo leer la proyección

- **Gastado** suma los gastos activos por fecha del gasto. La vista personal suma
  tus partes actuales, incluso en cuentas abiertas. Pagar por adelantado o recibir
  un reembolso no cambia lo consumido. Los acuerdos para simplificar deudas tampoco.
  **Disponible** resta ese consumo al límite. La vista personal coincide con el consumo
  del [estado de cuenta](monthly-statements.md) del mismo mes. La vista de la casa conserva
  los gastos completos, incluidas las partes de quienes ya salieron.
- Los gastos históricos en otra moneda no se convierten ni se suman como pesos. La página
  indica cuántos quedaron fuera. Aún pueden coincidir con una cuenta del mes. En cambio, el
  estado de cuenta y la exportación se detienen, porque deben cuadrar saldos completos.
- **Previsto originalmente en cuentas** suma los montos originales de las reglas del período de facturación.
  Si falta algún monto o una división necesaria, el total previsto es desconocido.
  Es solo una referencia y no se suma al cierre.
- **Cierre estimado** suma al consumo las cuentas del período sin un gasto vinculado.
  Usa la boleta, incluso si es de $0, y en su ausencia el monto previsto. Incluye
  las ya pagadas al proveedor que aún no tienen gasto. La fecha de vencimiento
  puede caer en otro mes. Las cuentas sin categoría solo entran en el total.
- **Exceso proyectado** avisa que el cierre de una categoría superaría su límite, aunque hoy
  quede disponible. Si la proyección es parcial, el exceso es «al menos» ese monto.
- **Tu parte estimada**, en la vista personal, usa la división de la cuenta, incluidos los montos fijos,
  porcentajes o proporciones que quedaron guardados con la boleta. Si no se puede
  calcular la parte, falta un reparto explícito o alguien salió, queda por confirmar.
  Si una boleta antigua no distingue entre una sugerencia y un reparto elegido, tu parte
  sigue por confirmar aunque se edite la regla para los meses siguientes. La división
  del gasto registrado siempre prevalece sobre esta sugerencia.
- Un vínculo confirmado cuenta una sola vez, en el mes y categoría del gasto, aunque
  llegue tarde. Si se elimina el gasto, la cuenta vuelve a evaluarse. Una posible
  coincidencia con uno o más gastos sin vincular del mes requiere revisión en
  **Cuentas del mes**. Se comparan los criterios de la regla, sin exigir el mismo monto.
  La proyección parcial omite esas cuentas y las de importe desconocido.
- Un [aviso de boleta](household-bills.md#avisos-de-boletas) pendiente o descartado no cambia
  la proyección. Al guardarlo, su monto reemplaza al previsto de esa cuenta.
- El mes cambia a medianoche en `America/Santiago`. Los meses anteriores muestran
  solo lo registrado en el cierre. La estimación no extrapola compras futuras ni
  representa una deuda. Para consultar saldos usa **Resumen**.

## Integración

Aplica `0038_monthly_budgets.sql` después de `0037_household_notifications.sql` y antes
de publicar el código. Agrega solo una tabla e índice y es compatible con la aplicación
anterior. El servicio
`getMonthlyBudget(actor, { month, scope })` alimenta la web y
[`get_monthly_budget`](../specs/002-mcp-expense-integration/contracts/mcp-tools.md).
El conector debe registrar y solicitar expresamente `budgets:read`. No permite
escritura. Los permisos anteriores se conservan sin cambios. Ninguno incluye presupuestos,
tampoco `expenses:read` ni `bills:read`.

La web envía `PUT /api/monthly-budgets` con sesión y los campos `month`, `scope`,
`kindId`, `revision` y `amountMinor`. Usa revisión nula para crear, la revisión
vigente para editar y monto nulo para quitar. Un 409 requiere volver a leer y
revisar el cambio. Cada escritura verifica la pertenencia y el rol vigentes.

En **Ajustes → Exportar datos**, `presupuestos.csv` y la lista `presupuestos` de `datos.json`
contienen los límites guardados de todos los meses (`mes`, `categoria_id`, `limite_clp` y
`actualizado`). La copia de la casa incluye solo los compartidos (`owner_id IS NULL`). La copia
personal incluye solo los de quien la pide, en esa casa. Los límites personales nunca
entran en la copia de la casa, ni para quien los fijó ni para administradores. Se omiten las
revisiones de edición y las proyecciones, que dependen del día en que se calculan.
