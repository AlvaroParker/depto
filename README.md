# La cuenta de la casa

[![CI](https://github.com/AlvaroParker/depto/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/AlvaroParker/depto/actions/workflows/ci.yml?query=branch%3Amain)

Depto es una aplicación privada para llevar los gastos compartidos de un hogar en pesos chilenos
(CLP).

- **En la web**, registra gastos, elige quién participa, divide el monto y adjunta comprobantes.
  También puedes llevar el estado de los reembolsos. En **Gastos → Productos**, busca en las
  boletas y compara [precios históricos](docs/grocery-lines.md#product-history) por comercio.
- **Con MCP**, conecta un asistente compatible mediante OAuth para gestionar gastos y pagos propios,
  consultar tu saldo y comparar gastos entre períodos.

## Despliegue en Cloudflare

Necesitas una cuenta de Cloudflare con Workers, D1 y R2 habilitados, Node.js 24 y pnpm 11. Workers
ejecuta la aplicación Next.js mediante OpenNext, D1 guarda los datos del hogar y un bucket privado de
R2 guarda los comprobantes. Resend es opcional. Envía avisos cuando se registra un gasto y los enlaces
para verificar el correo y recuperar la contraseña. También envía el
[resumen diario](docs/household-notifications.md) a quienes lo activan en **Ajustes**.

### 1. Crea los recursos

Clona el repositorio y ejecuta estos comandos desde su raíz. Si ya tienes la base o el bucket, puedes
usar los recursos existentes de tu instalación.

```bash
pnpm install --frozen-lockfile
pnpm exec wrangler login
pnpm exec wrangler d1 create expenses-db --update-config=false
pnpm exec wrangler r2 bucket create expenses-receipts --update-config=false
```

### 2. Configura el Worker

Edita [`wrangler.jsonc`](wrangler.jsonc) para tu cuenta.

- En **D1**, sustituye `database_id` por el ID que devolvió Wrangler. Conserva `DB` como nombre del
  binding y `migrations` como directorio de migraciones. Usa `expenses-db` como nombre de la base
  para ejecutar los comandos de este README tal como están escritos.
- En **R2**, usa el nombre de tu bucket en `bucket_name` y conserva el binding `RECEIPTS`. Mantén el
  bucket privado. Puedes eliminar `preview_bucket_name` si no utilizas un bucket de pruebas separado.
- Para la **URL pública**, reemplaza el dominio en `routes` por un subdominio de una zona de tu
  cuenta. Para usar `workers.dev`, elimina `routes`, activa `workers_dev` y habilita tu subdominio
  `workers.dev` en Cloudflare. Pon la URL base HTTPS, sin barra final, en `vars.APP_BASE_URL`.
- Si cambias el **nombre del Worker** en `name`, usa el mismo valor en `service` del binding
  `WORKER_SELF_REFERENCE`.
- Para activar el **correo**, verifica tu dominio en Resend y configura `vars.RESEND_FROM_EMAIL`. Si
  prescindes del correo, elimina `RESEND_API_KEY` de `secrets.required`. Sin correo, nadie podrá
  recuperar una contraseña olvidada.
- Para cambiar **cuánto duran las sesiones**, ajusta `SESSION_IDLE_HOURS` o `SESSION_REMEMBERED_DAYS`
  en `vars`. Consulta [Acceso a la cuenta](docs/account-access.md).

### 3. Aplica las migraciones y publica

Si ya tienes una instalación con vinculación de Telegram, **antes de aplicar `0024`** detén la
recepción de mensajes del bot y deja que se procesen las tareas pendientes. Publica primero la
revisión `0601705` con las migraciones hasta `0023`. Si vienes de una versión sin casas, sigue la
[nota de despliegue](docs/household-memberships-rollout.md) desde esa revisión. Comprueba que todo
el tráfico llegue al nuevo Worker y que **Ajustes** abra correctamente. Guarda un marcador de
Time Travel de D1 y continúa con la versión actual. Después de `0024`, no vuelvas a publicar un
Worker anterior a `0601705` porque necesita las columnas retiradas. En instalaciones nuevas puedes
aplicar todas las migraciones de una vez.

Si ya tienes datos, anota otro marcador **antes de aplicar `0030`** y lee
[qué se pierde al restaurarlo](docs/transfer-ledger.md#actualizar-una-instalación).

Ejecuta `pnpm auth:secret` y guarda la línea `AUTH_SECRET=...` que genera en un archivo `.env.deploy`
en la raíz del repositorio. Si usas Resend, añade una segunda línea `RESEND_API_KEY=...`. Mantén ese
archivo fuera de Git.

```bash
pnpm db:migrate:remote
pnpm run deploy --secrets-file=.env.deploy
```

En una instalación nueva, abre `/setup` en tu URL pública apenas termine el despliegue. Ahí creas tu
cuenta y tu primera casa. Esa cuenta administra la casa y participa en sus gastos como cualquier
integrante. Desde **Ajustes → Administrar usuarios**, comparte un enlace de invitación con cada
integrante. El enlace define si entra como **miembro** o **administrador**, y cada persona elige su
propia contraseña.

En despliegues posteriores, vuelve a aplicar las migraciones con `pnpm db:migrate:remote` antes de
ejecutar `pnpm run deploy`. Usa `pnpm run`: `pnpm deploy` es otro comando de pnpm. El Worker conserva los secretos ya configurados. Si actualizas una
instalación creada antes de las casas, lee primero la
[nota de despliegue](docs/household-memberships-rollout.md). Si la actualización incluye la migración
`0026`, todas las personas deberán ingresar de nuevo. Para recuperar su contraseña por correo,
primero tendrán que verificar la dirección en Ajustes. Lee
[Acceso a la cuenta](docs/account-access.md) antes de publicar.

Si ya hay gastos o borradores con cargos como despacho o propina, usa el Worker de
`a41b2700` o uno posterior para volver a una versión anterior. Las versiones previas
tratan los cargos como productos. Al editar incluso la descripción de un gasto pueden
aplicarles parte del descuento global y cambiar cuánto debe cada persona.

La migración `0029` permite distinguir el reparto original de una transferencia de sus aplicaciones
posteriores. Los registros existentes conservan sus importes y quedan con `applied_at` en `NULL`.
Antes de aplicar `0030`, despliega y verifica el Worker de `ca43a360` o uno posterior compatible
con `0029`. Es la versión más antigua a la que puedes volver. Protege los comprobantes privados
en MCP y en las copias de la casa, y rechaza las confirmaciones que no puede verificar.
Las versiones anteriores pueden registrar otro pago al intentar reutilizar dinero ya enviado.
Si vuelves a esta versión, recarga las pestañas abiertas y actualiza las herramientas de tu
asistente con `tools/list`. Para recuperar un pago, conserva la misma clave y los mismos datos.
Espera a que se publique de nuevo la versión actual para consultar fechas, anulaciones y
comprobantes anteriores. Consulta la [guía de recuperación](docs/transfer-ledger.md#migrar-y-publicar).

Desde `0030`, Depto conserva los comprobantes de pago reemplazados.
Consulta [cómo actualizar y comprobar el registro de
transferencias](docs/transfer-ledger.md#actualizar-una-instalación).

## Casas y roles

Una instalación puede alojar varias casas. Cada cuenta participa en una o más, con un rol propio en
cada una:

- **Administrador**: registra, paga y debe gastos como cualquier integrante. Además, administra las
  personas, las invitaciones, los roles, las categorías y los datos de la casa.
- **Miembro**: registra, paga y debe gastos, y gestiona sus propios reembolsos.

Al crear un gasto, quien lo registra puede indicar qué partes ya se pagaron. El historial identifica
a quien registró el gasto. Después, solo quien debe una parte puede marcarla como pagada, adjuntar
su comprobante o volver a dejarla pendiente. Ser administrador no permite actuar en nombre de otra
persona.

El [estado de cuenta mensual](docs/monthly-statements.md) separa los gastos del mes de los
pagos enviados y recibidos. Puedes seguir cada saldo hasta los gastos, pagos y correcciones
que lo explican.

Si falta algún dato, guarda el gasto como borrador y termínalo después en **Gastos → Borradores**.
Un borrador no cambia saldos, pagos ni historial hasta que lo publicas. Al principio solo lo ve quien
lo creó. Si lo comparte, cualquier integrante de la casa puede verlo, editarlo y publicarlo.
[Detalles técnicos](docs/expense-drafts.md)

Un administrador puede configurar [divisiones guardadas](docs/split-presets.md) en Ajustes.
Cualquier integrante puede revisar y aplicar una división. El gasto o borrador conserva los
montos que guardaste aunque después cambie la división.

Cualquier integrante puede corregir un gasto dividido en partes iguales o con montos específicos.
Solo un administrador puede recalcular una cuenta abierta desde la aplicación. Antes de guardar una
corrección que mueve dinero, o de eliminar un gasto, Depto muestra las partes y los saldos de las
personas afectadas, antes y después. Si la corrección toca partes con pagos registrados, también
indica qué montos dejan de cubrirlas. Las transferencias y sus comprobantes se conservan en el
[historial de pagos](docs/transfer-ledger.md). Depto no mueve dinero. Si alguien cambia el gasto
mientras lo revisas, no se guarda nada y la revisión se actualiza.

Al agregar un gasto o publicar un borrador, Depto avisa si se parece a uno ya registrado y explica
por qué. Puedes registrarlo igual si la compra se repitió a propósito.
[Detalles técnicos](docs/expense-review.md)

Cada gasto tiene un **Historial** con quién lo cambió, cuándo y los valores anteriores y nuevos. En
**Gastos eliminados**, cualquier integrante puede revisar qué deudas y pagos volverían a contar al
restaurar un gasto en pesos. Si alguien que figura en el gasto sale de la casa o vuelve a entrar
antes de confirmar, Depto pide otra revisión.

Al eliminar un gasto con pagos, elige si quieres guardar lo pagado como **saldo a favor** o
anular ese monto. El saldo aparece en el resumen y se descuenta automáticamente de próximas
deudas con quien recibió el pago. Si restauras el gasto, solo vuelve a contar lo que quede
de ese saldo. Un monto anulado vuelve a estar pendiente. Los demás gastos no cambian.

Si transferiste un monto que no cubre toda la deuda, usa **Registrar otro monto** en el resumen.
Indica cuánto y qué día transferiste, y Depto te muestra qué gastos paga antes de guardar. En
**Pagos** ves **Todos**, **Enviados** y **Recibidos**. Anula un pago completo solo si nunca se hizo.

En **Resumen → Simplificar deudas** puedes simular cómo saldar las cuentas de la casa. Por ejemplo,
si Ana le debe $30.000 a Beto y Beto le debe $30.000 a Caro, un solo pago de Ana a Caro podría
cubrir ambas deudas si los tres estuvieran de acuerdo. Abre el detalle para revisar los gastos
originales. El cálculo usa lo que queda por pagar, sin volver a descontar abonos ni usar el saldo
a favor reservado para gastos futuros.

La simulación no cambia los saldos. Si las deudas forman un círculo, cada persona puede
proponer una compensación y el resto debe aceptarla para que se aplique. Los pagos a una
persona distinta del acreedor original siguen siendo solo una simulación.
Si hay deudas en otra moneda, personas sin acceso activo o diferencias entre las personas del
reparto y las de los pagos, revisa las deudas originales antes de intentar simplificarlas.

En esa misma pantalla, **Tus acuerdos** permite consultar las compensaciones en las que participaste.
Una compensación reduce por igual las deudas de un grupo, sin transferir dinero. Aparece por separado
en los estados de cuenta, el historial y las exportaciones. Consulta la [guía de acuerdos](docs/settlements.md)
antes de actualizar una instalación con datos.

Una casa activa siempre conserva al menos una persona administradora. Si alguien sale de una casa,
sus gastos y pagos anteriores se conservan, deja de aparecer en gastos nuevos y sus otras casas no
cambian. Desde **Tus casas** puede revisar, acordar y pagar [lo que le quedó
pendiente](docs/departures.md), sin volver a ver el resto de la casa. Quien participa en varias casas
elige ahí con cuál trabajar.

Por defecto, las personas nuevas solo entran con una invitación a una casa existente. Para que alguien
sin cuenta cree su propia casa, configura `vars.REGISTRATION_MODE`. Con `invite_only`, necesita un
enlace que emites desde la terminal. Con `public`, cualquiera puede registrarse.
[Guía de registro](docs/household-registration.md)

En **Casa → Presupuestos**, fija límites mensuales por categoría y consulta el consumo y el
cierre estimado. Tus límites personales son privados. Quienes administran la casa pueden
ajustar los límites compartidos. [Cómo se calcula la proyección](docs/monthly-budgets.md)

## Exportar movimientos

En **Ajustes → Exportar datos** puedes descargar un ZIP con tus movimientos de la casa seleccionada.
Quien administra esa casa puede elegir la copia de toda la casa. Los adjuntos son opcionales.
La copia personal incluye los gastos en que participaste antes de una corrección y los nombres
que permiten interpretar tus movimientos. Conserva el reparto de cada gasto y solo muestra los
pagos donde enviaste o recibiste el dinero. La copia de la casa incluye todos los movimientos
y la lista completa de integrantes con sus fechas de ingreso y salida.

Abre `resumen.csv` para revisar los saldos en pesos chilenos. La copia incluye las planillas en
UTF-8, con punto y coma como separador, y los datos originales en `datos.json`. Los gastos eliminados
aparecen en el historial y quedan fuera de los saldos. El resumen ya considera los reembolsos, así
que sumarles las transferencias por separado duplicaría esos montos. Si hay gastos históricos en
otra moneda, la descarga se detiene para evitar que sus montos se sumen como pesos chilenos.

En `transferencias.csv` puedes consultar los pagos y sus anulaciones. En `aplicaciones.csv` puedes
seguir cada monto, incluido el que quedó a favor, se anuló o se archivó al eliminar un gasto.
[Historial de pagos](docs/transfer-ledger.md)

`salidas.csv` y las planillas que empiezan con `salida_` documentan quién dejó la casa, las últimas
cuentas que se acordaron y los estados finales. No se suman a los saldos.
[Salidas](docs/departures.md#en-la-exportación)

`presupuestos.csv` contiene los límites mensuales por categoría. La copia personal incluye solo los
tuyos y la copia de la casa solo los compartidos.

`comprobantes.csv` conserva el historial de los archivos, incluidos los reemplazados. Solo las
dos partes ven los comprobantes adjuntos directamente a su transferencia, incluso en la copia de
la casa. Ninguna copia descarga archivos vinculados únicamente a gastos eliminados. Si pediste los
archivos, revisa `adjuntos.csv` para relacionarlos con sus gastos y pagos. Si falta alguno, el ZIP
incluye `ADJUNTOS_FALTANTES.txt`. Guarda la copia en un lugar privado.

## Conectar un asistente por MCP

Añade `https://gastos.example.com/mcp` con el dominio de tu instalación en un cliente compatible
con Streamable HTTP y OAuth. Inicia sesión, elige la casa a la que tendrá acceso y concede los
permisos solicitados. La conexión queda ligada a esa casa aunque después cambies de casa en el
navegador. Puedes revocarla en **Ajustes → Aplicaciones conectadas**.

El asistente también puede preparar borradores para que los revises en Depto antes de publicarlos.
Como incluye tus borradores privados, requiere un permiso aparte. Si ya tenías una conexión, vuelve a
conectar la aplicación y acéptalo.

[Guía de MCP](specs/002-mcp-expense-integration/quickstart.md)

Para un asistente que solo maneje boletas, registra y autoriza la aplicación con `bills:read`, para
que vea qué cuentas faltan, y `bills:observe`, para que envíe avisos. Cada permiso se aprueba por
separado. Ninguno permite ver o cambiar gastos, pagos o reembolsos. En **Casa → Cuentas del mes** puedes revisar cada aviso, elegir la cuenta y el
mes o descartarlo. Depto funciona sin conectar un asistente.
[Avisos y revisión de cuentas](docs/household-bills.md)

Otros tres permisos opcionales solo permiten consultar. También se aprueban por separado, y las
conexiones que ya tenías no los reciben:

- `reimbursements:preview` calcula qué gastos cubriría un pago tuyo y cuánto quedarías debiendo.
- `settlements:read` explica las deudas de la casa y cómo podrían simplificarlas. Los acuerdos se
  proponen y aceptan solo en Depto.
- `statements:read` muestra tu estado de cuenta de un mes, nunca el de otra persona.

[Detalle de las herramientas](specs/002-mcp-expense-integration/contracts/mcp-tools.md#upgrade-to-250)

## Contribuciones y licencia

Consulta la [guía de contribución](CONTRIBUTING.md) para ejecutar y probar el proyecto en local.
Depto se distribuye bajo la [licencia MIT](LICENSE).
