# Divisiones guardadas

Desde **Ajustes → Divisiones guardadas**, un administrador puede crear, cambiar o eliminar
divisiones para su casa. Cada división combina personas con una forma de reparto. Puede tener
una sugerencia por categoría, una por comercio, una por regla recurrente y una para la casa.
Cada criterio funciona por separado. Para reasignar un criterio, quítalo primero de la división
anterior. Dos divisiones de la misma casa no pueden reservar el mismo criterio ni el mismo nombre.

Al agregar o editar un gasto o retomar un borrador, abre **Ver divisiones**. Revisa los montos y elige
**Aplicar división** para copiar las partes al formulario. Puedes corregirlas antes de guardar.
Mientras está abierto, el formulario recuerda de qué división vienen los montos y avisa si los
ajustas a mano o si ya no suman el total. Ese origen no se guarda con el gasto. Si cambias el
total, ajusta las partes o vuelve a aplicar la división. Al reemplazar el reparto,
vuelve a marcar los reembolsos iniciales que correspondan. Se conservan las confirmaciones
habituales para corregir gastos con pagos. Los gastos con reparto por producto y las cuentas
abiertas que el usuario no puede recalcular quedan fuera de este flujo.

Si alguien perdió acceso o los montos fijos superan el gasto, pide a quien administra la casa
que revise la división. En la vista previa, elige **Actualizar lista** para ver los cambios sin
perder lo escrito. Revisa el reparto antes de elegir **Aplicar división**. Si ya no existe,
puedes elegir otra división o ingresar los montos a mano.

Si aplicas una división a una cuenta abierta, el reparto pasa a montos manuales y cada
persona deja de poder ajustar su propia parte. Si desactivas una regla recurrente, puedes
seguir usando la división. Al editarla, selecciona otra regla o **Ninguna**.

Las [cuentas del mes](household-bills.md) de una regla proponen la división que la tiene como criterio.
Cada cuenta guarda una copia con la primera acción, así que cambiar o eliminar la división solo
afecta a las cuentas que nadie ha tocado.

La exportación de la casa incluye las divisiones actuales en `divisiones.csv` y en
`datos.json`. La copia personal conserva el reparto de los gastos sin incluir estas
preferencias de la casa.

## Integración

- Aplica `0028_split_presets.sql` antes de publicar. Solo añade una tabla y sus índices.
  La versión anterior de la aplicación sigue leyendo y escribiendo los mismos gastos.
- `readPresetCatalog(actor)` en `src/lib/db/split-presets.ts` obtiene las divisiones, las personas
  en orden de reparto y las reglas habilitadas de la casa del actor. Para gestionar divisiones,
  `changeSplitPreset` comprueba la administración, las referencias y la versión en la escritura.
- `suggestSplitPreset(catalog, context)` en `src/lib/split-presets.ts` prioriza la regla recurrente,
  el comercio, la categoría y la casa, en ese orden. Sin una regla explícita, usa la periodicidad
  y los filtros de las reglas del mes. Entre varias coincidencias con división gana la menor
  clave de regla en orden lexicográfico. Las comparaciones de texto conservan los acentos.
- `allocateSplitPreset(preset, amountMinor, catalog.people)` devuelve `participantIds`,
  `shareAllocations` y `splitMode: "custom"`. Rechaza personas ausentes o sin acceso.
  Los porcentajes se expresan en puntos básicos que suman 10 000. Los pesos relativos son
  enteros positivos. En montos fijos, cada valor entero está en CLP y las personas con valor
  nulo se dividen el saldo por igual. En partes iguales todos los valores son nulos.
  Los pesos sobrantes se asignan por mayor resto fraccional y, en empate, por orden de la casa.
- La herramienta MCP `list_split_presets` usa esas tres funciones con el permiso `expenses:read`.
  Para usar una división, copia juntos `participantIds`, `splitMode` y `shareAllocations` de su
  `allocation` en un borrador o gasto con el mismo total. No crea ni cambia divisiones.
- Para reutilizar la vista previa, pasa el catálogo y los datos
  actuales a `SplitPresetPicker`. Si falla la primera lectura, el usuario puede volver a
  intentarlo sin salir del gasto. Las personas con el mismo nombre conservan su número al
  aplicar la división. Se numera aparte a quienes ya no están en la casa, incluso si
  figuraban en el borrador antes de aplicar la división.
  `GET /api/split-presets` actualiza la lista para la sesión y casa activas sin guardar una copia
  en caché. La consulta no cambia las partes del gasto. Si se pierde la respuesta al crear
  una división, la misma consulta permite revisar la lista sin recargar la página ni perder
  los cambios. Si también falla la consulta, pulsa «Revisar lista» dentro del formulario
  para comprobar el nombre original. Mientras falte esa comprobación, «Guardar división»
  solo vuelve a consultar la lista, aunque hayas cambiado el nombre. Los cambios se
  conservan hasta que vuelvas a guardar. Si otra persona eliminó la división editada,
  usa un nombre disponible y elige «Guardar como nueva división».
  Solo `onApply` reemplaza el reparto. El servidor vuelve a validar la versión y las personas
  antes de copiar los montos. Si ya no puede aplicarse, responde 409 con el `catalog` actual, para
  mostrar los montos nuevos sin recargar el gasto que se está escribiendo. Al persistir, guarda las
  partes resultantes como cualquier reparto manual. No recalcules desde la división al reabrir o
  publicar un borrador.
