# hookrelay, documento de diseño

Fecha: 2026-07-25
Estado: aprobado, pendiente de plan de implementación
Autor: Rafael Popescu

## 1. Resumen

`hookrelay` es un servicio de entrega de webhooks con garantías explícitas, construido
sobre PostgreSQL como única dependencia de infraestructura. De él se extrae `steadyq`,
una librería publicable en npm: una cola de trabajos duradera sobre Postgres que no sabe
nada de webhooks.

El proyecto es una pieza de portafolio orientada a puestos senior. El objetivo no es
conseguir usuarios, sino aguantar la lectura de alguien que conozca el dominio. Eso
condiciona todas las decisiones. Cada garantía se enuncia, se documenta su límite y se
verifica con un test o con una medición.

## 2. La apuesta

Las colas de trabajos sobre Postgres no suelen fallar por falta de rendimiento. Fallan
porque se acumulan tuplas muertas. Hay casos publicados de degradación severa, con
cientos de miles de tuplas muertas y bloqueos de cientos de milisegundos en cuestión de
minutos, y el mecanismo dominante no es el volumen de la cola sino el horizonte MVCC
anclado por transacciones largas. La contención de MultiXact SLRU y el volumen de WAL
agravan el problema pero no lo causan.

Así que la apuesta del proyecto no es "Postgres escala más de lo que crees", que es la
versión ingenua. Es esta:

> Una cola cuya tabla caliente está acotada por construcción, y que nunca mantiene una
> transacción abierta durante trabajo de red, no entra en esa espiral.

Las dos cláusulas son requisitos de diseño, no aspiraciones. La sección 5 explica cómo se
materializan. Y en lugar de afirmarlo, se mide con un arnés de benchmarking de terceros,
porque un benchmark propio no convence a nadie.

## 3. Alcance

Dentro:

- Ingesta de eventos con idempotencia, registro de suscripciones, entrega firmada,
  reintentos, cortacircuitos, DLQ, API de administración y observabilidad.
- `steadyq` como paquete independiente, con documentación propia y publicación en npm.
- Adaptador para un arnés de benchmarking público, con los resultados publicados.

Fuera, y a propósito:

- Interfaz web. Esto es backend. Un panel restaría tiempo del núcleo sin demostrar nada
  de lo que interesa demostrar.
- Demo pública desplegada. Se entrega como repositorio que arranca con
  `docker compose up`.
- Multi-región, sharding entre bases o cualquier forma de escalado horizontal del
  almacenamiento. Queda como límite documentado, no como funcionalidad pendiente.
- Autenticación de usuarios más allá de claves de API por tenant. No es donde está el
  problema interesante.

## 4. Arquitectura

Monorepo con pnpm workspaces. npm no está soportado: el campo `packageManager` hace que
corepack lo rechace. La configuración del workspace añade dos mitigaciones de cadena de
suministro, porque instalar dependencias es hoy el punto más blando de cualquier proyecto
Node. Los scripts de ciclo de vida de las dependencias están bloqueados por defecto
(`onlyBuiltDependencies` vacío) y se ignoran las versiones publicadas hace menos de tres
días (`minimumReleaseAge`), que es la ventana en la que se detectan y retiran casi todas
las publicaciones maliciosas.

```
packages/
  steadyq/          Cola duradera sobre Postgres. Publicable. Sin noción de webhooks.
apps/
  api/              Fastify: ingesta de eventos y administración.
  worker/           Entrega: firma, política de reintentos, cortacircuitos.
bench/
  adapter/          Adaptador de steadyq para el arnés público.
  sink/             Receptor sumidero y receptor hostil.
docs/adr/           Decisiones de arquitectura.
```

Tres procesos y un solo motor de datos. La frontera que sostiene el proyecto es que
`steadyq` no importa nada de `hookrelay`. Si esa dependencia apareciera, la extracción a
npm sería una ficción, así que se verifica con una regla de lint sobre las importaciones
en lugar de confiar en la buena voluntad.

## 5. steadyq: modelo de datos y contrato

### 5.1 El contrato es un visibility timeout, no una máquina de estados

Un trabajo es reclamable cuando `available_at <= ahora`. Reclamarlo consiste en desplazar
`available_at` hacia el futuro por la duración del lease. Nada más.

Esto se prefiere a una columna de estado explícita por tres razones concretas:

1. No hace falta un proceso recuperador de leases caducados. Que un lease expire ya es
   que el trabajo vuelva a estar disponible. Un worker muerto no deja nada que rescatar,
   lo cual elimina un proceso entero del sistema.
2. Una sola columna gobierna la reclamabilidad, así que el índice caliente tiene un único
   propósito y la actualización de reclamo es estrecha.
3. Es el mismo contrato que SQS, así que la semántica resulta familiar sin necesidad de
   explicarla.

`leased_by` y `leased_at` existen solo como información para la API de administración. No
participan en la decisión de reclamar.

### 5.2 Esquema

```sql
CREATE TABLE steadyq_jobs (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    queue         text        NOT NULL,
    payload       jsonb       NOT NULL,
    attempt       int         NOT NULL DEFAULT 0,
    max_attempts  int         NOT NULL DEFAULT 14,
    available_at  timestamptz NOT NULL,
    partition_key text,
    dedupe_key    text,
    leased_by     text,
    leased_at     timestamptz,
    enqueued_at   timestamptz NOT NULL
);

-- Índice caliente, con un único propósito: el orden de reclamo.
CREATE INDEX steadyq_jobs_claim ON steadyq_jobs (queue, available_at, id);

-- Deduplicación opcional, mientras el trabajo siga vivo.
CREATE UNIQUE INDEX steadyq_jobs_dedupe ON steadyq_jobs (queue, dedupe_key)
    WHERE dedupe_key IS NOT NULL;

-- La tabla caliente es pequeña por construcción, así que conviene que autovacuum actúe
-- con umbrales absolutos bajos en vez de con la escala relativa por defecto.
ALTER TABLE steadyq_jobs SET (
    autovacuum_vacuum_scale_factor  = 0.0,
    autovacuum_vacuum_threshold     = 200,
    autovacuum_analyze_scale_factor = 0.0,
    autovacuum_analyze_threshold    = 200,
    autovacuum_vacuum_cost_delay    = 0
);
```

El historial es una tabla append-only particionada por rango temporal, y sus particiones
antiguas se sueltan con `DROP` en lugar de borrarse fila a fila:

```sql
CREATE TABLE steadyq_history (
    job_id      bigint      NOT NULL,
    queue       text        NOT NULL,
    outcome     text        NOT NULL,  -- 'completed' | 'failed'
    attempts    int         NOT NULL,
    enqueued_at timestamptz NOT NULL,
    finished_at timestamptz NOT NULL,
    last_error  text
) PARTITION BY RANGE (finished_at);
```

`DROP PARTITION` no genera tuplas muertas. Un `DELETE` de retención sí, y ahí está la
diferencia entre una tabla que sigue sana después de meses y una que no.

### 5.3 Reclamo

```sql
UPDATE steadyq_jobs SET
    available_at = $now + $lease,
    attempt      = attempt + 1,
    leased_by    = $worker,
    leased_at    = $now
WHERE id IN (
    SELECT id FROM steadyq_jobs
    WHERE queue = $queue AND available_at <= $now
    ORDER BY available_at, id
    FOR UPDATE SKIP LOCKED
    LIMIT $batch
)
RETURNING *;
```

El reclamo va en lote para amortizar el coste del escaneo del índice entre varios
trabajos, y ocurre en una transacción que se abre y se cierra sin hacer nada más.

El tiempo entra como parámetro `$now` en vez de usar `now()`. Eso es lo que permite que
los tests de expiración de lease y de backoff sean deterministas sin un solo `sleep`. El
reloj se inyecta desde JavaScript y la base de datos no tiene opinión propia sobre qué
hora es.

### 5.4 Orden por clave de partición

Cuando una cola exige orden por suscriptor, `SKIP LOCKED` no basta, porque puede entregar
dos trabajos de la misma clave a dos workers al mismo tiempo. La restricción que hace
falta es global ("nunca más de un trabajo en vuelo por clave de partición") y para eso el
primitivo adecuado son los locks de aviso. Durante el reclamo se exige
`pg_try_advisory_xact_lock(hashtext(partition_key))`, y los trabajos cuya clave ya está
tomada se dejan para la siguiente vuelta.

Es opcional por cola. El orden cuesta paralelismo y quien no lo necesite no debería
pagarlo.

### 5.5 API pública

```ts
const q = createQueue({ pool, schema, now }); // reloj inyectable

await q.enqueue(queue, payload, {
  availableAt,
  dedupeKey,
  partitionKey,
  maxAttempts,
});
await q.enqueueBatch(queue, items); // una sola sentencia

const jobs = await q.claim(queue, { limit, leaseMs, workerId });
await q.ack(job); // borra y archiva
await q.nack(job, { retryAt, error }); // reprograma
await q.fail(job, { reason }); // permanente, va al historial
await q.extendLease(job, ms); // trabajo largo en curso
await q.stats(queue); // profundidad, edad del más viejo
```

Recibe un `pg.Pool` inyectado. No abre conexiones por su cuenta, no impone configuración
y no arrastra dependencias más allá del driver. `onComplete` se configura entre `delete` y
`archive`, porque no todo el mundo quiere historial.

## 6. hookrelay: ingesta y entrega

### 6.1 Ingesta con outbox transaccional

`POST /v1/events` recibe `type`, `data` y la cabecera `Idempotency-Key`. En una sola
transacción inserta el evento, resuelve las suscripciones activas cuyo filtro coincide con
el tipo e inserta un trabajo por cada una. Commit. Responde `202`.

Ese "una sola transacción" es el patrón outbox, y elimina la ventana en la que un evento
se acepta pero nunca llega a encolarse. La transacción es corta y no hace E/S de red, así
que no contradice el requisito de la sección 2.

Si Postgres no está disponible, la ingesta responde `503`. Falla cerrada. Aceptar un
evento que se va a perder es peor que rechazarlo, porque el productor se queda creyendo
que ya está hecho.

### 6.2 Idempotencia según el borrador del IETF

Se sigue la semántica del draft de Standards Track del grupo HTTPAPI para
`Idempotency-Key`:

| Situación                                 | Respuesta                                                            |
| ----------------------------------------- | -------------------------------------------------------------------- |
| Clave nueva                               | Se procesa. Se guarda la clave, la huella del cuerpo y la respuesta. |
| Clave repetida, petición ya completada    | Se devuelve la respuesta original, tal cual.                         |
| Clave repetida, petición todavía en vuelo | `409 Conflict`.                                                      |
| Clave repetida, cuerpo distinto           | `422 Unprocessable Content`.                                         |

La clave de búsqueda es compuesta, con el tenant incluido, nunca la clave del cliente a
secas. La retención es de 24 horas y se documenta de forma explícita, que es lo que pide
el borrador. Los errores se emiten en `application/problem+json` conforme a RFC 9457.

### 6.3 Firma según Standard Webhooks

Se implementa la especificación Standard Webhooks en lugar de inventar un formato. Con eso
las entregas se pueden verificar con las librerías de referencia oficiales, que existen
para nueve lenguajes, y con el verificador web de la propia especificación. El proyecto
pasa de "confía en mi HMAC" a algo que un tercero puede comprobar sin leerse el código.

- Cabeceras `webhook-id`, `webhook-timestamp` y `webhook-signature`.
- Se firma exactamente la cadena `id.timestamp.payload`, con puntos como separador.
- Simétrico: `v1,<base64>` con HMAC-SHA256 y secreto con prefijo `whsec_`.
- Asimétrico: `v1a,<base64>` con ed25519 y claves `whsk_` y `whpk_`.
- Rotación de claves sin cortes mediante varias firmas separadas por espacio en la misma
  cabecera. El receptor acepta si alguna valida.
- Comparación en tiempo constante, obligatoria por la especificación.
- El cuerpo lleva `type` (identificador jerárquico separado por puntos), `timestamp` en
  ISO 8601 y `data`.

`webhook-id` es además la clave de idempotencia que debe usar el receptor, así que no hace
falta ninguna cabecera propietaria.

### 6.4 Worker de entrega

Reclama en lote, entrega con concurrencia limitada por endpoint (un destino lento no debe
consumir todo el paralelismo del proceso) y con timeout por intento. El ciclo es siempre
el mismo: transacción corta de reclamo, cierre, entrega HTTP, transacción corta de
confirmación. En ningún momento hay una transacción abierta esperando a la red.

Los secretos se redactan en logs y en trazas.

## 7. Garantías de entrega

At-least-once, con el límite enunciado. Si el worker muere entre el `POST` y el `ack`, el
lease expira, el trabajo vuelve a estar disponible y el receptor recibe el evento dos
veces. Eso no se disimula. El contrato publicado dice que el receptor debe deduplicar por
`webhook-id`, que se mantiene estable entre reintentos.

Exactly-once no se ofrece, y el documento explica por qué no es alcanzable sin cooperación
del receptor. Entre "entregado" y "registrado como entregado" hay dos sistemas y ninguna
transacción común.

### 7.1 Taxonomía de errores

| Resultado                             | Clasificación                                                                                       |
| ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `2xx`                                 | Éxito.                                                                                              |
| `408`, `425`, `429`, `5xx`            | Reintentable.                                                                                       |
| Resto de `4xx`                        | Permanente, va a la DLQ sin gastar intentos. El receptor está rechazando el mensaje, no está caído. |
| Timeout, DNS, TLS, conexión rechazada | Reintentable.                                                                                       |
| Redirección                           | Permanente. No se siguen redirecciones, ver sección 8.                                              |

`Retry-After`, en segundos o como fecha HTTP, se respeta cuando excede el backoff
calculado, con un tope máximo.

### 7.2 Backoff

```
espera = aleatorio(0, min(tope, base * 2^intento))
```

Jitter completo. No es un adorno. Sin él, todas las suscripciones que fallaron durante la
misma caída reintentan en el mismo instante y el servicio se convierte en un ataque
coordinado contra el destino, justo cuando este vuelve a levantarse. La propia
especificación de Standard Webhooks recomienda backoff exponencial con jitter repartido a
lo largo de varios días.

### 7.3 Cortacircuitos

El estado por suscripción se persiste en Postgres. Tras N fallos consecutivos la
suscripción pasa a cuarentena y sus trabajos se aplazan en bloque con una sola sentencia,
en vez de martillar un servidor caído durante horas. Una sonda periódica envía un único
trabajo de prueba, que es el estado semiabierto, y decide si reabrir. Si la cuarentena se
prolonga más allá de un umbral, la suscripción se marca como rota y se notifica.

### 7.4 Valores por defecto

Fijados aquí para no discutirlos durante la implementación. Todos configurables por cola o
por suscripción. Estos son los valores con los que arranca el sistema.

| Parámetro                                | Valor                        | Motivo                                                                                                              |
| ---------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Intentos máximos                         | 14                           | Con el backoff de abajo, la ventana total pasa de 24 horas, así que cubre una caída nocturna completa del receptor. |
| Backoff base y tope                      | 10 s y 12 h                  | Reacciona rápido a fallos transitorios sin castigar a un destino que lleva mucho tiempo caído.                      |
| Timeout por intento                      | 10 s, 3 s para conectar      | Un receptor que tarda más de 10 s está roto, no lento.                                                              |
| Duración del lease                       | 30 s                         | Holgado frente al timeout, para que un lease no expire con la entrega todavía en vuelo.                             |
| Lote de reclamo                          | 20 trabajos                  | Amortiza el escaneo del índice sin alargar la transacción de reclamo.                                               |
| Concurrencia por endpoint                | 4                            | Un destino lento no puede quedarse con todo el paralelismo del worker.                                              |
| Umbral de cuarentena                     | 10 fallos consecutivos       | Alto a propósito. Un `500` aislado no debe cortar el circuito.                                                      |
| Espera de cuarentena                     | 5 min, duplicando hasta 1 h  | Sondas cada vez más espaciadas mientras el destino sigue caído.                                                     |
| Suscripción marcada como rota            | 24 h en cuarentena           | A partir de ahí el problema no es transitorio y hace falta intervenir.                                              |
| Retención de claves de idempotencia      | 24 h                         | Publicada en la documentación, como exige el borrador del IETF.                                                     |
| Retención del historial                  | 30 días, particiones diarias | Suficiente para investigar incidentes, con un `DROP PARTITION` al día.                                              |
| Tamaño máximo del evento                 | 256 KiB                      | Un webhook es una notificación, no un transporte de ficheros.                                                       |
| Cuerpo de respuesta leído                | 8 KiB                        | No se leen cuerpos ilimitados de destinos ajenos.                                                                   |
| Tolerancia de reloj sugerida al receptor | 5 min                        | Valor documentado para validar `webhook-timestamp`.                                                                 |

## 8. Seguridad: SSRF

La URL de destino la elige un tercero, así que este es el agujero clásico de cualquier
servicio de webhooks. Las defensas siguen la guía de OWASP:

- Solo `https` en producción. `http` únicamente si se habilita de forma explícita para
  desarrollo.
- Resolución de DNS explícita antes de conectar, y validación de las direcciones obtenidas
  (registros A y AAAA) contra la lista de bloqueo: `127.0.0.0/8`, `0.0.0.0/8`, `::1/128`,
  los rangos RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), link-local, multicast y los
  endpoints de metadatos de nube (`169.254.169.254`, `metadata.google.internal`).
- Se conecta a la IP ya validada, no al nombre. Resolver y después dejar que el cliente
  HTTP resuelva otra vez abre una ventana de DNS rebinding entre la comprobación y el uso.
  Cerrarla es justo el punto que se salta casi todo el mundo.
- No se siguen redirecciones. Una redirección es la forma más sencilla de sortear
  cualquier validación de entrada.
- Aislamiento de red como defensa en profundidad. El `docker compose` coloca el worker en
  una red separada, y se documenta que en producción iría en subred privada con egreso
  filtrado.
- Tope de tamaño de respuesta, para no leer cuerpos ilimitados de destinos ajenos.

## 9. Observabilidad

Trazas OpenTelemetry que cubren el ciclo completo, desde el evento hasta el resultado,
con el contexto propagado desde la ingesta. Métricas Prometheus, priorizando las que de
verdad se miran durante un incidente:

- profundidad de cola por cola,
- edad del trabajo más antiguo pendiente, que detecta atascos mucho antes que la
  profundidad,
- tasa de éxito por suscripción,
- latencia de entrega p99,
- tuplas muertas y tamaño de la tabla caliente, porque son la hipótesis del proyecto y
  tienen que ser observables en producción, no solo medibles en el benchmark.

Logs estructurados con identificador de correlación y secretos redactados.

## 10. Estrategia de pruebas

Todo lo que dependa del tiempo usa el reloj inyectado, en JavaScript y en SQL. Ningún test
espera.

1. Unitarios de clasificación de errores y de cálculo de backoff, incluidos tests de
   propiedades: monotonía, respeto del tope y jitter dentro de rango.
2. Integración de `steadyq` contra Postgres real con Testcontainers. El test que sostiene
   el valor del repositorio entero es este: N workers concurrentes, M trabajos, ninguno
   procesado dos veces. Se afirma sobre exclusividad, no sobre que parezca funcionar.
3. Conformidad con Standard Webhooks. Los vectores de la especificación se ejecutan como
   tests y las firmas generadas se validan con la librería oficial de referencia, así que
   la conformidad la comprueba una implementación ajena y no nosotros mismos.
4. Receptor hostil: `500`, timeout, `429` con `Retry-After`, cuerpo enviado lentísimo,
   conexión cerrada a mitad, redirección a IP privada, certificado inválido y respuesta
   gigantesca.
5. Caos: `SIGKILL` al worker en pleno vuelo, y se verifica que el trabajo se reintenta al
   expirar el lease y que el duplicado documentado es el único efecto observable.
6. Antibloat: test de larga duración que ejercita la cola y comprueba que el tamaño de la
   tabla caliente y el recuento de tuplas muertas se mantienen acotados. Es la apuesta del
   proyecto convertida en aserción.
7. CI con matriz de Node 22 y 24 por Postgres 15, 16 y 17, con lint, typecheck y lockfile
   congelado.

## 11. Benchmarking

No se escribe un benchmark propio. Existe un arnés público de benchmarking de colas sobre
Postgres, con contrato de adaptador por subproceso, escenarios de presión sostenida de
horas e inyección de caos (consumidores muertos, caídas del sumidero, conexiones
cortadas), que mide tuplas muertas y bloat además de throughput y latencia de cola. Ya
tiene adaptadores para pg-boss, river, pgmq, oban y otros, con resultados publicados.

Se escribe un adaptador para `steadyq` y se publica la comparativa. Con eso la apuesta
pasa a ser algo que un tercero puede reproducir, y además es honesto sobre un espacio que
ya está poblado, porque cualquiera que conozca el dominio va a preguntar exactamente esto.

El criterio de éxito se declara de antemano: completar los cuatro escenarios de presión
sostenida y todos los de caos, franja que en los resultados publicados solo superan tres
de los ocho sistemas evaluados. El throughput bruto es secundario y se reporta como dato,
no como objetivo. Si `steadyq` queda por debajo de pgmq en picos, se dice y se explica.

## 12. Decisiones de arquitectura previstas

1. Postgres como única infraestructura, y qué lo hace viable: la tabla caliente acotada.
2. Visibility timeout frente a máquina de estados explícita.
3. Adoptar Standard Webhooks en lugar de un formato propio.
4. At-least-once: el límite y el contrato con el receptor.
5. Defensa SSRF, con la ventana de DNS rebinding como punto central.
6. Orden por clave de partición mediante locks de aviso.
7. Idempotencia de la ingesta según el borrador del IETF.
8. Metodología de benchmark con arnés de terceros y criterio de éxito declarado antes de
   medir.
9. pnpm exclusivo y postura frente a la cadena de suministro.

## 13. Fases

| Fase | Semanas | Contenido                                                                                                                                                 | Hito verificable                                           |
| ---- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 1    | 1 a 3   | `steadyq`: esquema, reclamo en lote, ack y nack, historial particionado. Ingesta con outbox y worker que firma según Standard Webhooks. `docker compose`. | Test de N workers sin doble procesamiento, en verde en CI. |
| 2    | 4 a 6   | Taxonomía de errores, backoff con jitter, `Retry-After`, DLQ, API de administración con reintento manual, idempotencia completa y defensa SSRF.           | Receptor hostil superado al completo.                      |
| 3    | 7 a 9   | Cortacircuitos, orden por partición con locks de aviso, OpenTelemetry y métricas, adaptador del arnés y primera tanda de resultados.                      | Escenarios de caos del arnés superados.                    |
| 4    | 10 a 12 | Publicación de `steadyq` en npm con documentación propia, ADRs redactados, README con diagramas y tabla de resultados, repositorio a público.             | Paquete instalable y comparativa publicada.                |

## 14. Riesgos y límites conocidos

El espacio está poblado. pg-boss, graphile-worker, river, pgmq, oban, pgque y awa ya
existen. `steadyq` no compite en funcionalidad. Lo que aporta es un criterio de diseño
distinto, la tabla caliente acotada y la ausencia de transacciones largas, más la medición
que lo respalde. Si el benchmark no respalda la apuesta, se publica igualmente el
resultado negativo. Un proyecto que mide y acepta lo que sale dice más de su autor que uno
que solo enseña victorias.

El adaptador del arnés puede requerir trabajo de integración no previsto, por el contrato
de subproceso y el formato de las muestras. Está en la fase 3, con margen por delante.

El `fillfactor` y las actualizaciones HOT quedan como pregunta abierta. La columna
`available_at` está indexada, así que el reclamo no puede ser HOT y bajar el `fillfactor`
puede no servir de nada. Lo responde el benchmark, no una decisión tomada a ciegas.

Las firmas asimétricas ed25519 son parte de la especificación pero no del camino crítico.
Si el calendario aprieta se recortan y se documenta la omisión.

El presupuesto son doce semanas. Si algo se sale de plazo, se recorta alcance de la fase 4
antes de dejar a medias cualquier fase anterior. Un repositorio con tres fases sólidas
vale más que cuatro fases incompletas.

## 15. Referencias

- [Standard Webhooks, especificación](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)
- [draft-ietf-httpapi-idempotency-key-header-07](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07)
- [RFC 9457, Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc9457.html)
- [Keeping a Postgres queue healthy, PlanetScale](https://planetscale.com/blog/keeping-a-postgres-queue-healthy)
- [Potential Consequences of Using Postgres as a Job Queue](https://richyen.com/postgres/2026/05/04/postgres_job_queue.html)
- [postgresql-job-queue-benchmarking, arnés de benchmarking](https://github.com/hardbyte/postgresql-job-queue-benchmarking)
- [OWASP, SSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)
