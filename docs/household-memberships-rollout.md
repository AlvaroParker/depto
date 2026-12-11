# Nota de despliegue: casas y roles por casa

La migración `0023_household_memberships.sql` reemplaza los roles globales `root`, `admin` y `user`
por membresías por casa con los roles **administrador** y **miembro**. Esta nota explica cómo
actualizar una instalación existente.

## Orden

Antes de migrar, revisa los saldos de participantes sin cuenta o con una cuenta deshabilitada.
En la versión anterior, usa una cuenta administradora y selecciona **Marcar pagado** solo si
se pagó todo el saldo pendiente de esa parte. Si hubo un abono parcial y aún queda saldo,
deja la parte pendiente. Este botón da por pagado todo el saldo restante.

1. **Respalda la base.** Anota un marcador de Time Travel de D1 o exporta la base:
   `pnpm exec wrangler d1 time-travel info expenses-db`. No hay migración inversa; para revertir,
   restaura ese marcador y vuelve a publicar la versión anterior.

   Si hay cuentas, al menos una debe estar habilitada. Si todas están deshabilitadas, la casa
   inicial quedaría sin nadie que la administre y `/setup` no se abre. Habilita una antes de
   migrar. Esta consulta debe devolver un número mayor que 0, salvo en una instalación sin cuentas:
   `pnpm exec wrangler d1 execute expenses-db --remote --command "SELECT COUNT(*) FROM app_users WHERE disabled_at IS NULL"`.

2. **Compila antes de migrar:** `pnpm cf:build`.
3. **Aplica la migración:** `pnpm db:migrate:remote`.
4. **Publica la aplicación de inmediato:** `pnpm run deploy:cf --secrets-file=.env.deploy`. Usa
   `pnpm run`: `pnpm deploy` es otro comando de pnpm y no publica el Worker. El código anterior
   escribe columnas que la migración retira, así que entre los pasos 3 y 4 fallarán los inicios de
   sesión y las escrituras. Ejecútalos seguidos, en un momento de poco uso.
5. Si usas el bot de Telegram, publícalo después de Depto. No necesita cambios mientras cada persona
   participe en una sola casa.

## Qué pasa con las cuentas existentes

- Toda la instalación pasa a ser una casa llamada **Casa**, con el ID `household-initial`.
- **Todas las cuentas existentes quedan como administradoras** de esa casa, incluidas las antiguas
  `root`, `admin` y `user`.
- Las cuentas deshabilitadas siguen deshabilitadas: no pueden iniciar sesión y no aparecen en gastos
  nuevos.
- Las cuentas regulares conservan su participante y todo su historial. Las antiguas `root` y `admin`
  reciben un participante nuevo, sin historial, para poder pagar y deber gastos. Nunca se fusionan
  personas por nombre ni por correo. Como todo miembro activo, aparecen marcadas por defecto al
  dividir un gasto nuevo.
- Los participantes históricos sin cuenta conservan su correo y sus saldos y dejan de aparecer
  en gastos nuevos. Nadie podrá marcar sus partes pendientes como pagadas. Si la persona acepta
  una invitación con una cuenta nueva, sus deudas anteriores se quedan en el registro histórico.
- El correo de cada cuenta pasa del participante a la cuenta. Las antiguas `root` y `admin` no
  tenían correo: cada una lo agrega en **Ajustes → Tus datos** para recibir avisos.
- Los administradores ya no crean cuentas ni editan datos ajenos. Las personas nuevas entran con un
  enlace de invitación y eligen su propia contraseña; cada cuenta edita su nombre, usuario y correo.
- Una instalación con datos que nunca completó la configuración inicial también queda como casa
  inicial; la primera cuenta creada en `/setup` pasa a administrarla.
- Los gastos, las partes, los saldos, los reembolsos y sus asignaciones, el historial, los
  comprobantes, las reglas recurrentes y los datos de la casa no cambian. Las sesiones abiertas
  siguen funcionando.
- Solo quien debe una parte puede marcarla como pagada después de crear el gasto. Si sale de la
  casa con una deuda pendiente, el saldo se conserva. Para registrarla como pagada, debe volver
  a entrar con la misma cuenta mediante una nueva invitación. Si la cuenta está deshabilitada,
  primero hay que habilitarla en la base de datos.
- Cambiar la contraseña cierra las demás sesiones de esa cuenta, desconecta sus aplicaciones y anula
  las invitaciones pendientes que creó. Deshabilitar una cuenta, que solo se hace directamente en la
  base (`disabled_at`), hace lo mismo con todas sus sesiones y además termina sus membresías. Las
  conexiones de cuentas que ya estaban deshabilitadas se anulan durante la migración.

## Aplicaciones conectadas y reintentos

- Las conexiones OAuth existentes quedan ligadas a la casa inicial con los mismos permisos. Los
  agentes conectados no necesitan reconectarse.
- Los registros de reintento de MCP, Telegram y reembolsos quedan en la casa inicial. Un reintento
  después de la migración repite el resultado original y no duplica el gasto ni el pago.

## Pasos después de desplegar

1. **Comprueba la migración antes de cambiar roles.** Esta consulta muestra cómo entró cada cuenta a
   la casa inicial. Todas las filas deben tener `role = admin`, y solo las cuentas deshabilitadas,
   `active = 0`. Después de cambiar roles, la consulta mostrará los roles nuevos.

   ```bash
   pnpm exec wrangler d1 execute expenses-db --remote --command \
     "SELECT m.former_role, p.role, p.active, u.disabled_at IS NOT NULL AS disabled, COUNT(*) AS accounts
      FROM household_migration_accounts m
      JOIN app_users u ON u.id = m.user_id
      JOIN participants p ON p.id = m.participant_id
      GROUP BY 1, 2, 3, 4"
   ```

2. Cambia el nombre de la casa en **Ajustes → Datos de la casa**.
3. Revisa **Ajustes → Administrar usuarios** y cambia a **Miembro** a quienes no deban administrar.
4. **Quita de la casa las cuentas que solo operaban la instalación**, como una antigua `root` de
   alguien que también tiene cuenta regular. Mientras sigan en la casa, cada gasto nuevo creado desde
   el formulario las incluye en la división. A las antiguas `root` y `admin` que sí participarán,
   agrégales datos bancarios.
5. Avisa que cada persona revisa sus datos en **Ajustes → Tus datos** y cambia su contraseña en
   **Ajustes → Tu contraseña**. Si un administrador eligió la contraseña de alguien antes de esta
   versión, esa persona debe cambiarla.
6. Si alguien participará en más de una casa, actualiza antes el bot de Telegram para que envíe
   `householdId` y maneje `household_required`. Consulta el
   [contrato de Telegram](telegram-conversation-rpc.md).
7. La tabla `household_migration_accounts` solo sirve para la comprobación del paso 1. La aplicación
   no la usa, y una migración posterior puede eliminarla.
