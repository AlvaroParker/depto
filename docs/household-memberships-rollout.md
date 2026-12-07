# Nota de despliegue: casas y roles por casa

La migración `0023_household_memberships.sql` reemplaza los roles globales `root`, `admin` y `user`
por membresías por casa con los roles **administrador** y **miembro**. Esta nota explica cómo
actualizar una instalación existente.

## Orden

1. **Respalda la base.** Anota un marcador de Time Travel de D1 o exporta la base:
   `pnpm exec wrangler d1 time-travel info expenses-db`. No hay migración inversa; para revertir,
   restaura ese marcador y vuelve a publicar la versión anterior.
2. **Aplica la migración:** `pnpm db:migrate:remote`.
3. **Publica la aplicación de inmediato:** `pnpm deploy --secrets-file=.env.deploy`. El código anterior
   escribe columnas que la migración retira, así que entre los pasos 2 y 3 fallarán los inicios de
   sesión y las escrituras. Ejecútalos seguidos, en un momento de poco uso.
4. Si usas el bot de Telegram, publícalo después de Depto. No necesita cambios mientras cada persona
   participe en una sola casa.

## Qué pasa con las cuentas existentes

- Toda la instalación pasa a ser una casa llamada **Casa**, con el ID `household-initial`.
- **Todas las cuentas existentes quedan como administradoras** de esa casa, incluidas las antiguas
  `root`, `admin` y `user`.
- Las cuentas deshabilitadas siguen deshabilitadas: no pueden iniciar sesión y no aparecen en gastos
  nuevos.
- Las cuentas regulares conservan su participante y todo su historial. Las antiguas `root` y `admin`
  reciben un participante nuevo, sin historial, para poder pagar y deber gastos. Nunca se fusionan
  personas por nombre ni por correo.
- Los participantes históricos sin cuenta se conservan para que los gastos antiguos sigan legibles.
- El correo pasa del participante a la cuenta. Las antiguas `root` y `admin` no tenían correo:
  agrégalo para que reciban avisos.
- Los gastos, las partes, los saldos, los reembolsos y sus asignaciones, el historial, los
  comprobantes, las reglas recurrentes y los datos de la casa no cambian. Las sesiones abiertas
  siguen funcionando.

## Aplicaciones conectadas y reintentos

- Las conexiones OAuth existentes quedan ligadas a la casa inicial con los mismos permisos. Los
  agentes conectados no necesitan reconectarse.
- Las conexiones nuevas eligen su casa en la pantalla de autorización. Cambiar de casa en el
  navegador no las redirige.
- Los registros de reintento de MCP, Telegram y reembolsos quedan en la casa inicial. Un reintento
  después de la migración repite el resultado original y no duplica el gasto ni el pago.
- Quitar a alguien de una casa, o que salga, revoca sus conexiones con esa casa y le quita acceso por
  MCP y Telegram en la siguiente solicitud.

## Pasos manuales después de desplegar

1. Cambia el nombre de la casa en **Ajustes → Datos de la casa**.
2. Revisa **Ajustes → Administrar usuarios** y cambia a **Miembro** a quienes no deban administrar.
   La casa siempre conserva al menos una persona administradora activa.
3. Agrega el correo y los datos bancarios de las antiguas cuentas `root` y `admin` si van a
   participar en gastos.
4. Si alguien participará en más de una casa, actualiza antes el bot de Telegram para que envíe
   `householdId` y maneje `household_required`. Consulta el
   [contrato de Telegram](telegram-conversation-rpc.md).

## Comprobación

Esta consulta muestra cómo entró cada cuenta a la casa inicial:

```bash
pnpm exec wrangler d1 execute expenses-db --remote --command \
  "SELECT m.former_role, p.role, p.active, u.disabled_at IS NOT NULL AS disabled, COUNT(*) AS accounts
   FROM household_migration_accounts m
   JOIN app_users u ON u.id = m.user_id
   JOIN participants p ON p.id = m.participant_id
   GROUP BY 1, 2, 3, 4"
```

Todas las filas deben tener `role = admin`. Solo las cuentas deshabilitadas deben tener `active = 0`.
