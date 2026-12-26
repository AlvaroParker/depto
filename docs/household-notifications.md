# Avisos por correo

En **Ajustes → Avisos por correo** cada integrante decide si quiere un resumen de la casa. Está
desactivado hasta que la propia persona lo activa. Llega como máximo un correo al día por persona y
casa, y solo si hay novedades. Es independiente del aviso que se puede enviar al registrar un gasto.

Ambos requieren que la persona haya verificado su dirección actual. Si la cambia, los avisos dejan
de llegar hasta que verifique la nueva. El gasto se guarda igual. Verificar el correo no activa
el resumen diario.

## Qué incluye

- **Vencimientos próximos:** cuentas sin pagar que vencen dentro del plazo elegido. Una boleta
  atrasada se revisa por su fecha de vencimiento. Cada enlace abre el mes que corresponde a la cuenta.
- **Boletas por revisar:** cuántos avisos nuevos llegaron desde aplicaciones conectadas. El correo no
  repite lo que escribió la aplicación.
- **Alzas inusuales:** boletas al menos 25 % y $3.000 sobre la mediana de las tres anteriores. Si no
  hay anteriores se compara con el monto esperado de la regla.
- **Gastos recurrentes sin registrar:** cuentas sin gasto vinculado, o sin uno que coincida con la
  regla en el mismo mes, 3 días después del vencimiento. Para usar un gasto de otro mes hay que
  vincularlo. Sin fecha de vencimiento se cuenta desde el fin del mes.
- **Reembolsos pendientes:** cada lunes, lo que la persona debe y le deben. Si el lunes no hubo envíos
  se intenta el martes o el miércoles. Solo cuentan las deudas anteriores a esa semana. Corregir un
  gasto vuelve a crear sus partes, así que esa deuda aparece desde el lunes siguiente. Si con la
  misma persona quedan saldos en otra moneda, el correo pide revisarlos sin dar un total en pesos.
  Si acordaste pagar a otra persona, te recuerda revisar el acuerdo antes de transferir.
- **Correcciones de gastos:** cambios de otra persona en tu parte o en quién pagó, y gastos eliminados.
  Incluye los cambios en tu parte cuando alguien ajusta lo suyo en una cuenta abierta.
  Varias correcciones del mismo gasto se resumen en una línea.

Los avisos de cuentas llegan a la persona responsable y a quienes participan en la división de esa
cuenta. Cambiar la división guardada no cambia una boleta que ya recibiste. Los avisos de boletas
por revisar pueden llegar a cualquier integrante, porque todos pueden revisarlas.

## Preferencias

Cada persona puede usar las preferencias de la casa o elegir las suyas: tipos de aviso, hora entre
07:00 y 21:00 y anticipación de los vencimientos. Quien administra la casa define sus preferencias
comunes. Cambiarlas no activa el correo de nadie.

Al activar el resumen o un tipo de aviso solo cuentan las novedades desde ese momento. Los vencimientos
y los reembolsos muestran lo que sigue pendiente ese día. Nada anterior a 14 días se informa como
novedad, aunque el envío haya estado detenido.

## Quién puede recibirlo

Se comprueba al preparar el correo, en cada reintento y justo antes de enviarlo:

- La casa está abierta y la persona sigue siendo integrante. Si sale y vuelve, debe activarlo otra vez.
- La cuenta está habilitada.
- `app_users.verified_email` coincide con `app_users.email`. Al cambiar el correo se detiene el envío
  hasta verificar el nuevo.

El correo solo enlaza a `APP_BASE_URL`. No usa sitios de pago, números de cliente, datos bancarios,
notas ni descripciones. De los nombres que escribe la casa se quitan enlaces, direcciones y números de
7 dígitos o más. El asunto no muestra montos ni nombres de gastos. Los registros del Worker no
incluyen personas, casas ni mensajes.

## Programación y reintentos

El Worker tiene dos horarios en `wrangler.jsonc`. `17 4 * * *` mantiene la limpieza de OAuth.
`2 * * * *` prepara los resúmenes y debe coincidir con `NOTIFICATION_CRON`. Revisar cada hora permite
respetar la hora de Santiago durante los cambios de horario.

`notification_deliveries` guarda un envío por persona, casa y día. El índice único y una reserva
temporal impiden que dos ejecuciones preparen el mismo. `notification_items` recuerda qué se informó.

- **Respuesta desconocida** (sin respuesta, 408, 409 o 5xx): se repite exactamente el mismo mensaje con
  la misma clave de idempotencia de Resend, durante 23 horas. Luego sus novedades quedan libres para el
  resumen siguiente.
- **Rechazo** (otro 3xx o 4xx): nada se entregó. Se escribe un mensaje nuevo con los datos del momento.
- **401, 403 o 429**, o dos envíos seguidos sin respuesta: el resto espera a la hora siguiente.

Cada ejecución atiende hasta 10 personas, incluidos los reintentos. Entre los nuevos resúmenes tienen
prioridad las personas que llevan más tiempo sin revisión. Si se llena la última hora del día, pasan
primero en el siguiente horario habilitado. El Worker reutiliza las consultas de una casa para sus integrantes. Antes de aumentar el
límite, revisa los [límites de D1 por ejecución](https://developers.cloudflare.com/d1/platform/limits/)
y la cuota del proveedor de correo. Los registros de envíos se eliminan a los 180 días.

Casos conocidos:

- Puede repetirse una novedad si Resend aceptó un correo sin alcanzar a confirmarlo y, antes del
  reintento, la persona cambió sus preferencias o la caída superó las 23 horas.
- Solo se informa un alza cuando llega o cambia el monto de la boleta. Corregir la fecha,
  vincular un gasto o registrar el pago no vuelve a anunciar una boleta antigua.

## Despliegue

1. Aplica `0026_account_access.sql` y `0037_household_notifications.sql` antes de publicar el código.
   La segunda agrega tablas, índices y la fecha opcional del último cambio de monto en `household_bills`.
   El Worker anterior sigue funcionando. No se calculan fechas retroactivas para las boletas guardadas.
2. Publica el Worker. Al publicar se registra el horario nuevo.
3. Nadie recibe correo hasta activarlo. Sin `RESEND_API_KEY`, `RESEND_FROM_EMAIL` y una
   `APP_BASE_URL` con HTTPS no se prepara ningún envío ni se pierde ninguna novedad.

Para detener todos los envíos quita `2 * * * *` de `triggers.crons` y publica. Si vuelves al Worker
anterior, conserva la migración. Las preferencias quedan guardadas.

## Dependencias de otras funciones

- **Verificación de correo:** necesita el flujo que escribe `verified_email` y la sección
  `/settings#correo`. Sin él nadie recibe resúmenes.
- **Cambios financieros:** las correcciones leen `expense_history` (`action`, `before_json`,
  `after_json` y una sola `occurred_at` por cambio). Los reembolsos leen `expense_shares.remaining_minor`
  y `created_at`. Si cambia alguno, o se agregan borradores de gastos, revisa
  `src/lib/db/notification-facts.ts`. Los borradores no deben contar como gastos registrados.
- **Exportaciones:** las preferencias son datos de cada integrante. No incluyas
  `notification_deliveries.body`.
