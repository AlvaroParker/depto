# Acceso a la cuenta: correo, recuperación y sesiones

Esta nota explica cómo funcionan la verificación del correo, la recuperación de la contraseña y las
sesiones, y qué cambia al desplegar la migración `0026_account_access.sql`.

## Despliegue

1. Compila con `pnpm cf:build` y comprueba que `0026_account_access.sql` sea la única migración
   pendiente con `pnpm exec wrangler d1 migrations list expenses-db --remote`.
2. Anota la versión activa con `pnpm exec wrangler deployments status` y guarda el marcador de
   recuperación de `pnpm exec wrangler d1 time-travel info expenses-db` antes de migrar.
   Restaurarlo descartaría los movimientos posteriores. Resérvalo para una emergencia.
3. Aplica la migración con `pnpm db:migrate:remote`. Solo agrega columnas y tablas.
   La versión anterior las ignora y sigue funcionando hasta que publiques la nueva.
4. Comprueba que no quedan migraciones pendientes y que
   `pnpm exec wrangler d1 execute expenses-db --remote --command "PRAGMA foreign_key_check"`
   no devuelve filas. Publica la compilación con `pnpm deploy:cf --secrets-file=.env.deploy`.
5. Comprueba el ingreso, el resumen, las sesiones y el correo en Ajustes. Si tienes despliegue
   automático, verifica esos mismos pasos en la ejecución y evita una segunda publicación.

Al publicar:

- **Todas las personas deben ingresar una vez más.** Las sesiones anteriores no están en la lista que
  permite cerrarlas, así que dejan de servir. Las aplicaciones conectadas por MCP conservan sus permisos.
- **Ningún correo queda verificado.** Hasta ahora nadie comprobaba que las direcciones fueran
  correctas. Avisa que cada persona debe verificar el suyo en **Ajustes → Correo**. Mientras no lo
  haga, no podrá recuperar su cuenta si olvida la contraseña ni recibir avisos de gastos nuevos.
  Si cambia de dirección, debe verificar la nueva para volver a recibirlos.

Si debes volver a la versión anterior, conserva la base migrada y usa
`pnpm exec wrangler rollback <id-de-la-version-anterior>`. El Worker anterior rechaza las
sesiones emitidas por la nueva versión porque no puede consultar las revocaciones por dispositivo.
Quienes usaron la versión nueva tendrán que ingresar otra vez. Las cookies anteriores a esta
actualización que aún no hayan vencido podrían volver a funcionar en la versión anterior. Para
evitarlo, prioriza publicar una corrección que mantenga la gestión de sesiones.

## Duración de las sesiones

Al ingresar, cada persona decide si marca **Recordar este dispositivo**.

| Sesión     | Termina                                                                  |
| ---------- | ------------------------------------------------------------------------ |
| Recordada  | 30 días después de ingresar, aunque se use todos los días                |
| Sin marcar | Tras 8 horas sin uso y, como máximo, 24 horas después de haber ingresado |

Puedes cambiar ambos plazos en `vars` de `wrangler.jsonc`. Escribe los valores entre comillas,
por ejemplo `"SESSION_IDLE_HOURS": "4"` y `"SESSION_REMEMBERED_DAYS": "14"`. En desarrollo local,
defínelos en `.env.development.local` para que la compilación de producción no los incorpore.

| Variable                  | Predeterminado | Rango  |
| ------------------------- | -------------- | ------ |
| `SESSION_IDLE_HOURS`      | 8              | 1 a 24 |
| `SESSION_REMEMBERED_DAYS` | 30             | 1 a 90 |

Un valor fuera del rango se ajusta al límite más cercano. Un plazo más corto también se aplica a las
sesiones que ya están abiertas. Si una sesión vence al consultar la cuenta o la lista de dispositivos,
volver a alargar el plazo no la reactiva.

En **Ajustes → Sesiones abiertas**, cada persona ve sus sesiones y puede cerrar una o todas las
demás. Guardamos el navegador y el sistema, por ejemplo «Chrome en Windows», pero no la dirección IP
ni la ubicación. La última actividad se registra como máximo cada 5 minutos.

Cambiar o recuperar la contraseña cierra todas las sesiones, desconecta las aplicaciones y anula las
invitaciones pendientes que creó la cuenta. Deshabilitar una cuenta también cierra sus sesiones.

## Verificación y recuperación

Los enlaces se envían con Resend y necesitan `RESEND_API_KEY`, `RESEND_FROM_EMAIL` y `APP_BASE_URL`.
Siempre apuntan a `APP_BASE_URL`.

- El enlace de **verificación** vence en 24 horas. Abrirlo no basta: hay que presionar **Verificar
  correo**, porque algunos servicios de correo abren los enlaces solos.
- El enlace de **recuperación** vence en 30 minutos, sirve una vez y solo se envía a un correo
  verificado.
- Cambiar el correo o la contraseña anula los enlaces enviados antes.
- Cambiar el correo pide la contraseña actual y deja la dirección nueva sin verificar.

Al pedir una recuperación, la respuesta es la misma si la cuenta existe, si no existe o si su correo
no está verificado. Se aceptan 20 solicitudes por hora desde cada dirección IP y 5 por hora para cada
usuario o correo.

Si falta la configuración del correo, la aplicación lo dice en la pantalla de recuperación y en
Ajustes, y no finge haber enviado un enlace.

## Ayudar a alguien que no puede ingresar

Si alguien olvidó su contraseña, no verificó su correo y no tiene otra sesión abierta, quien mantiene
la instalación puede marcar el correo como verificado.

1. Confirma la identidad de la persona por otro medio, como una llamada. Quien controle ese correo
   podrá entrar a la cuenta.
2. Revisa que el correo registrado sea suyo:

   ```bash
   pnpm exec wrangler d1 execute expenses-db --remote --command \
     "SELECT username, email, verified_email, disabled_at FROM app_users WHERE username = 'usuario'"
   ```

3. Si el correo está vacío o no coincide, detente. Usa el nombre de usuario y la dirección que
   acabas de confirmar para que una modificación posterior del correo deje la operación sin efecto.

   ```bash
   pnpm exec wrangler d1 execute expenses-db --remote --command \
     "UPDATE app_users
      SET verified_email = email, email_verified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE username = 'usuario' AND email = 'correo-confirmado@example.org' AND disabled_at IS NULL"
   ```

4. Comprueba que se actualizó una sola cuenta. Pídele que use **¿Olvidaste tu contraseña?** en la
   pantalla de ingreso.
