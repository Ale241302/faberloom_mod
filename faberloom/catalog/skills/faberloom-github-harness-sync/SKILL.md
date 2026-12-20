---
name: faberloom-github-harness-sync
description: "Sincroniza el harness completo del usuario con GitHub: Spaces y sub-Spaces con agentes, skills, flujos, rutinas, comandos, archivos PDF/XLSX/Markdown y carpetas visibles en el equipo. Trae un harness de GitHub a FaberLoom o a la carpeta local del mod de Claude/plugin npm, y sube los cambios locales a GitHub respetando conflictos y confirmaciones humanas. Úsala cuando el usuario pida traer un harness/workspace de GitHub, guardar sus Spaces/agentes/skills/rutinas/flujos en GitHub, o sincronizar cambios entre FaberLoom (faberloom.ai), el plugin npm y el mod de Claude."
---

# Harness de GitHub ↔ FaberLoom, plugin npm y mod de Claude

El harness de un usuario es lo que compone sus Spaces y sub-Spaces:

- agentes y skills del catálogo;
- flujos de trabajo y rutinas;
- comandos;
- documentos y archivos (`.md`, `.pdf`, `.xlsx`, etc.);
- la carpeta visible de cada Space en el equipo del usuario.

En GitHub se guarda bajo `harness/` dentro del repositorio privado del usuario
(la conexión `github` de FaberLoom). El conector preserva el resto del
repositorio (índice, bóveda, MinIO) y escribe el harness como:

```
harness/harness.json
harness/spaces/<space>/space.json
harness/spaces/<space>/AGENTS.md, CLAUDE.md
harness/spaces/<space>/agents/<agente>.md
harness/spaces/<space>/skills/<skill>/SKILL.md + recursos
harness/spaces/<space>/workflows/<flujo>.json
harness/spaces/<space>/routines/<rutina>.json
harness/spaces/<space>/references.json
harness/spaces/<space>/commands/...
harness/spaces/<space>/files/...   (PDF, XLSX, MD, cualquier documento)
harness/.chunks/<sha256>/part-00000, part-00001, ...   (solo archivos grandes)
harness/.large.json                (ruta lógica → {size, sha256, chunks})
```

No hay límite práctico de tamaño para el harness: los archivos mayores a 32 MB
se dividen en partes de 32 MB bajo `harness/.chunks/<sha256>/part-NNNNN` y su
tamaño, hash y lista de partes quedan en `harness/.large.json`. Al leer, las
partes se reensamblan y se verifican tamaño y sha256; `.large.json` y
`.chunks/` son internos y no aparecen como archivos del harness. Las lecturas
de un blob individual usan el media type `application/vnd.github.raw+json`,
que soporta blobs de hasta 100 MB (el máximo de GitHub para un archivo sin
dividir) sin el sobre de base64. `github-chunk-missing`,
`github-chunk-size-mismatch` y `github-chunk-hash-mismatch` señalan una parte
ausente o corrupta. El script del mod de Claude y el plugin npm usan el mismo
formato.

`references.json` guarda, por Space, el mapa de ids internos exportados a su
nombre o slug: `agents` (id → nombre), `spaces` (id → slug), `routines`
(id → nombre) y `workflows` (id → nombre). Al importar, los valores `agentId`,
`spaceId`, `routineId` y `workflowId` de flujos y rutinas se remapean con ese
mapa y los ids nuevos del producto; una referencia que no se puede resolver
queda como estaba y se reporta en `errors` como
`workflow:<Nombre>:unresolved-agentId:<id>` (o `routine:...`) sin abortar la
importación. Un harness antiguo sin `references.json` deja esos ids como no
resueltos en vez de inventar un destino.

Si un Space importado cambia de padre en el harness remoto, el import lo mueve
bajo el nuevo padre: actualiza `parentId`, mueve su carpeta y la de sus
descendientes con sus archivos, registra el Workspace de la ruta nueva y
actualiza las rutas del estado local. Los ciclos se rechazan con
`space:<slug>:cycle`.

El importador también entiende repositorios con el harness en la raíz
(`agents/`, `skills/`, `workflows/`, `routines/`, `commands/`, `files/`), con
`spaces/<slug>/space.json` o con la proyección `.claude/agents`,
`.claude/skills`, `CLAUDE.md` y `.faberloom/harness.json`.

## Layout knowledge hub (`kb/IDX_ROOT.md`)

Un repositorio de knowledge hub no tiene `space.json` ni `harness/`: se
reconoce porque existe `kb/IDX_ROOT.md` (o `CLAUDE.md` y al menos un
`kb/<area>/IDX_*.md`) y ningún `space.json` explícito. El parser lo convierte
en un árbol de Spaces con todos los archivos visibles en **Archivos**:

- **Space raíz:** slug = nombre del repo (`mwt-knowledge-hub`); título = primer
  encabezado `# ` de `README.md` (p. ej. `MWT Knowledge Hub`) o el nombre del
  repo; `prompt` = contenido de `CLAUDE.md` sin el bloque de proyección de
  FaberLoom; contexto `{ layout: "knowledge-hub", repo }`; `inheritContext:
  true`; sin agente.
- **Archivos de la raíz:** todos los archivos de la raíz salvo `CLAUDE.md`,
  `AGENTS.md`, `GEMINI.md` y plumbing `.git*` (`README.md`, `WIKI.md`,
  scripts, `.csv`, `.sql`, `.txt`, etc.); más todo el contenido de los
  directorios de nivel raíz excepto `kb/`, `.git/`, `.claude/`, `.obsidian/` y
  `node_modules/` (`_governance/`, `research/`, `docs/`, `audit/`, `outputs/`,
  `scripts/`, `hooks/`, `graphify-out/`, ...); más los archivos sueltos de
  `kb/` con su ruta relativa (`kb/IDX_ROOT.md`).
- **Áreas:** cada subdirectorio inmediato `kb/<area>/` crea un Space hijo del
  raíz con contexto `{ area: "<carpeta>" }`. Mapeo conocido:

  | Carpeta | Slug | Título |
  |---|---|---|
  | `0_grupo` | `grupo` | Grupo |
  | `0_shared` | `shared` | Shared |
  | `1_ranawalk` | `ranawalk` | Rana Walk |
  | `2_b2b` | `b2b` | B2B |
  | `3_faberloom` | `faberloom` | FaberLoom |
  | `4_gobernanza` | `gobernanza` | Gobernanza |
  | `5_kbinfra` | `kbinfra` | KB Infra |
  | `6_mwtone` | `mwtone` | MWT.ONE |
  | `_archive` | `archivo` | Archivo |

  Un área no listada pierde dígitos iniciales y guiones bajos, cambia `_` por
  espacio y capitaliza cada palabra (p. ej. `7_extra_data` → slug
  `extra-data`, título `Extra Data`). Los archivos directamente dentro del
  área van a su Space con ruta relativa al área (`IDX_RANAWALK.md`,
  `DASHBOARD_SNAPSHOT.md`).
- **Sub-Spaces recursivos:** cada carpeta dentro de un área, a cualquier
  profundidad, crea su propio sub-Space hijo de la carpeta que la contiene
  (p. ej. `kb/3_faberloom/SPEC_/` → `faberloom-spec`,
  `kb/3_faberloom/workflows/` → `faberloom-workflows`,
  `kb/3_faberloom/SPEC_/nested/` → `faberloom-spec-nested`,
  `kb/_archive/1_ranawalk/docs/Plan/` → `archivo-ranawalk-docs-plan`). El
  slug es `${slugPadre}-${slugCarpeta}` y el título es el nombre de la carpeta
  sin guion bajo final (`SPEC`, `ENT`, `workflows`; hermanos con el mismo
  título reciben ` (2)`, ` (3)`...). Dentro de `_archive`, una carpeta que
  coincide con un área conocida usa su título mapeado (p. ej. `1_ranawalk` →
  `Rana Walk`). Los archivos directamente dentro de cada carpeta van a su
  Space con ruta relativa a esa carpeta; las subcarpetas nunca se quedan como
  rutas sueltas dentro del padre. El contexto de cada Space es `{ area, folder:
  "<ruta relativa dentro del área>" }`.
- **Solo documentos:** las carpetas de conocimiento como `SKILL_/` son
  documentos en su sub-Space; el import no inventa agentes, skills, flujos ni
  rutinas a partir de ellas. Los binarios se conservan con sus bytes.
- **Orden y slugs:** raíz, luego cada área y sus sub-Spaces (padres antes de
  hijos); slugs únicos en todo el bundle, orden alfabético por código de
  carpeta. Al re-exportar desde FaberLoom se usa el layout estándar bajo
  `harness/`.

En FaberLoom (web o plugin npm) cada Space/sub-Space aparece como Workspace y
sus archivos en **Archivos** con la jerarquía de rutas relativa descrita. Con
el script local (mod de Claude), `pull` crea la misma jerarquía en
`~/FaberLoom/Harness/<repo>/<space>/...` y los archivos quedan en la carpeta
visible de cada Space.

## Cuándo usar cada superficie

| Superficie | Cómo se sincroniza |
|---|---|
| **FaberLoom en la web (faberloom.ai)** | Herramientas MCP `faberloom_github_harness_status`, `faberloom_github_harness_import`, `faberloom_github_harness_export`. El import crea Spaces/sub-Spaces reales, agentes y skills en el catálogo, flujos y rutinas en sus paneles, y archivos visibles en **Archivos**. |
| **Plugin npm `faberloom` en el equipo** | Las mismas herramientas MCP si están disponibles. La sincronización crea la carpeta visible `~/FaberLoom/Harness/<repo>/<space>/...` en el equipo del usuario y registra los Spaces en el producto local. En el equipo local también expone el espejo local del índice, la bóveda y MinIO con `faberloom_github_local_mirror_status`, `faberloom_github_local_mirror_import` y `faberloom_github_local_mirror_export`, y el panel «Espejo local (índice, bóveda, MinIO)» del modal GitHub. |
| **Mod de Claude (`faberloom_mod`) / cualquier equipo con Node** | La skill incluye `scripts/github-harness.mjs`: ejecútala con Node para traer o subir el harness y crear/actualizar las carpetas visibles `~/FaberLoom/Harness/<repo>/<space>/` con `CLAUDE.md`, `.claude/agents/`, `.claude/skills/`, flujos, rutinas y archivos. También instala agentes y skills en `~/.claude/agents` y `~/.claude/skills`. Soporta archivos grandes con el mismo formato de partes que el producto. |

## Conectar GitHub (una vez por usuario)

Cada usuario usa su propio GitHub y un repositorio **privado**:

1. En **FaberLoom → Conexiones → Nueva conexión → GitHub (índice)** guarda
   `propietario/repositorio`, rama (`main`), usuario y un PAT fine-grained con
   **Contents: Read and write** sobre ese repositorio. Probar con
   `faberloom_connection_probe`.
2. En el **mod de Claude**, configura el plugin con `github_repo`,
   `github_branch` y `github_token` (o guarda
   `~/.faberloom/github.json` con `{ "repo": "...", "branch": "main", "token": "..." }`).
   El token nunca se muestra en la conversación ni se escribe en el repositorio.
3. En el **plugin npm** local, la conexión GitHub se guarda en Conexiones o en
   `~/.faberloom/github.json` para el script de la skill.

Nunca pidas al usuario que pegue el token en el chat si puede cargarlo en
Conexiones o en la configuración del plugin; si ya está en la conversación, no
lo repitas.

## Traer un harness de GitHub (pull)

### En FaberLoom o plugin npm (herramientas MCP)

1. Localiza la conexión `github` con `faberloom_connections`.
2. Ejecuta `faberloom_github_harness_status(connectionId)`. Resume:
   - `state`: `empty`, `local-only`, `local-ahead`, `remote-ahead`,
     `diverged`, `remote-missing`, `up-to-date`;
   - cuántos Spaces, agentes, skills, flujos, rutinas y archivos hay;
   - la carpeta visible (`folderRoot`).
3. Si el estado es `local-only`, `local-ahead` o `diverged`, **pide
   confirmación humana explícita**: importar reemplaza lo local importado
   desde el harness. Con la confirmación, llama
   `faberloom_github_harness_import(connectionId, force: true)`.
   Si no hay cambios locales, llama `faberloom_github_harness_import(connectionId)`.
4. Si el import responde `state: "confirmation-required"`, no se aplicó ningún
   cambio: desaparecieron del remoto elementos gestionados por el harness y
   `removals` trae las listas `agents`, `skills`, `workflows`, `routines` y
   `spaces`. Muéstralas al usuario y pide confirmación humana explícita. Solo si
   confirma, repite `faberloom_github_harness_import(connectionId,
   confirmRemovals: true)` conservando `force: true` si ya se había usado.
   Con esa confirmación se eliminan o archivan solo los elementos gestionados
   que desaparecieron: agentes por nombre con `removeAgent`, flujos del actor y
   del Space, rutinas, skills de `$DSH_HOME/skills/<name>` que ya no usa ningún
   Space/agente, y Spaces archivados con `archive` sin borrar su carpeta ni sus
   archivos. Lo no gestionado se conserva.
5. Informa el resultado: Spaces creados/actualizados, agentes y skills que
   quedaron en **Agentes y Skills**, flujos y rutinas disponibles, archivos en
   **Archivos**, y la carpeta visible en el equipo. Incluye las listas de
   `errors`, `skipped` y `removals` cuando existan.
6. El usuario ya puede abrir una sesión de chat normal en el Space importado:
   su agente responsable, sus skills y sus archivos están disponibles. Si un
   archivo no aparece, revisa que el import no haya reportado avisos.

### En el mod de Claude o con Node

1. Ejecuta:

   ```bash
   node ~/.claude/skills/faberloom-github-harness-sync/scripts/github-harness.mjs status
   ```

   (si el catálogo aún no se instaló, usa la ruta del plugin:
   `node <plugin>/catalog/skills/faberloom-github-harness-sync/scripts/github-harness.mjs status`).

2. Si hay cambios locales sin subir, pide confirmación humana y luego ejecuta
   `... pull --force`; si no, `... pull`.
3. Explica que las carpetas quedaron en `~/FaberLoom/Harness/<repo>/<space>/`
   (cada una con `CLAUDE.md`, `.claude/agents`, `.claude/skills`, workflow,
   rutina y archivos) y que los agentes/skills se instalaron en `~/.claude`.
   Para usar un Space en Claude, abre una sesión en la carpeta del Space.

## Subir cambios locales a GitHub (push)

### En FaberLoom o plugin npm

1. `faberloom_github_harness_status(connectionId)`.
2. Si `remoteChanged` es verdadero (`remote-ahead`, `diverged` o
   `remote-missing`), **no sobrescribas sin confirmación**: explica que GitHub
   tiene cambios y ofrece primero traerlos. Solo si el usuario confirma
   sobrescribir GitHub, llama
   `faberloom_github_harness_export(connectionId, force: true, message: "...")`.
   Si solo hay cambios locales, llama `faberloom_github_harness_export(connectionId, message: "...")`.
3. Al terminar, informa el commit y los conteos exportados.

### En el mod de Claude o con Node

1. `node .../github-harness.mjs status`.
2. Si GitHub avanzó, pide confirmación antes de `push --force`; si solo hay
   cambios locales, `push --message "resumen"`.

## Rutina automática opcional del harness

`faberloom_github_harness_routine(connectionId, cadence?)` (y el botón «Crear
rutina de sincronización» del modal GitHub) crea una rutina personal en
borrador llamada `Sincronizar harness con GitHub · <repo>` con disparador
`recurrence` (`^\d+[mh]$`, por defecto `6h`) y un paso `agent`. La rutina lee
`faberloom_github_harness_status(connectionId)`: si el estado es `remote-ahead`
sin cambios locales, importa sin force; si es `local-ahead` sin cambios
remotos, exporta sin force; en `diverged`, cambios de ambos lados, remociones
pendientes o `confirmation-required` no usa force ni borra nada y solo avisa
para revisión humana. Es idempotente por nombre: repetirla actualiza la
definición sin cambiar el estado de la rutina (el usuario la activa en
Rutinas). Nunca resuelve conflictos con force.

## Espejo local del índice, la bóveda y MinIO (equipo local)

El plugin npm local también puede espejar en el mismo repositorio GitHub de la
conexión `github` el índice de memoria, la bóveda y el bucket MinIO, con el
mismo formato que usa `python/memory_index/github_sync/sync.py` en la VPS:

```
.faberloom-sync.json        {"schema":1,"kind":"faberloom-index","includes":["index","overlay","minio"]}
index/...                   generación del índice (sin fts/, .build-*, .lock, .tmp-*, .CURRENT-*)
overlay/objects.json        bóveda: artifacts-vault/** y knowledge/**
minio/<clave>               objetos del bucket bajo el prefijo configurado
chunks/<sha256>/part-00000  archivos mayores a 32 MB
manifests/large.json        ruta lógica → {size, sha256, chunks}
```

Las herramientas MCP son `faberloom_github_local_mirror_status`,
`faberloom_github_local_mirror_import` y
`faberloom_github_local_mirror_export`; en la UI viven en la sección «Espejo
local (índice, bóveda, MinIO)» del modal GitHub. La sección solo aparece
cuando el proceso corre en local (`FABERLOOM_LOCAL=1` o sin índice de gateway
configurado) y existe `memory-overlay` o la raíz del índice local, para no
duplicar en la VPS el espejo Python.

- Raíz local del índice: la configurada (`FABERLOOM_INDEX_ROOT` o la del
  servidor MCP) o `<DSH_HOME>/memory-index`; bóveda: `<DSH_HOME>/memory-overlay`.
- MinIO usa `FABERLOOM_S3_ENDPOINT/BUCKET/REGION/ACCESS_KEY/SECRET_KEY/PREFIX`
  con respaldo en `FABERLOOM_PUBLICATION_*`.
- Si no hay índice local se omite `index` (`index-missing`) y no se borra
  `index/` remoto. Si MinIO no está configurado se omite `minio`
  (`minio-config-missing`), se preserva `minio/` remoto y se sincronizan
  índice y bóveda.
- El espejo reemplaza solo sus entradas raíz con `base_tree`: `harness/` y
  cualquier otro árbol del repositorio quedan intactos.
- `export` sin force rechaza si el remoto avanzó (`github-remote-ahead`); con
  force sobrescribe el espejo. `import` sin force rechaza si hay cambios
  locales (`github-local-changes`); con force guarda copia de los archivos y
  objetos reemplazados o borrados en
  `<DSH_HOME>/.faberloom/github-local-mirror/<conn>/backups/<timestamp>/`
  antes de tocar nada, reensambla partes y verifica tamaño y sha256.
- El estado por conexión (`lastCommit`, `remoteDigest`, `localDigest` y
  manifiestos) vive en
  `<DSH_HOME>/.faberloom/github-local-mirror/<conn>.json`; `remoteDigest`
  ignora commits que solo cambian `harness/`.

## Conflictos y borrados

- `local-only` / `local-ahead`: hay cambios locales; para traer hay que
  confirmar y usar `force` (reemplaza lo importado desde el harness).
- `remote-ahead`: GitHub tiene commits nuevos; ofrece traer antes de subir.
- `diverged`: ambos lados cambiaron. Presenta un resumen corto (Spaces,
  agentes, skills, flujos, rutinas, archivos) y pide al usuario elegir:
  - **traer** de GitHub (`import`/`pull --force`) → reemplaza lo local
    importado; o
  - **subir** lo local (`export`/`push --force`) → sobrescribe el harness en
    GitHub.
  Nunca resuelvas un conflicto destructivo sin confirmación humana explícita.
- Los borrados del repositorio no se aplican solos: el import devuelve
  `confirmation-required` con `removals` y solo borra o archiva lo gestionado
  tras `confirmRemovals: true`. Los borrados locales se reflejan al subir.
  Confirma antes de propagar borrados.
- El checkpoint guarda por Space los agentes, skills, flujos y rutinas
  gestionados (por nombre) además del estado global de skills, y se actualiza
  también al exportar para que un import posterior detecte desapariciones.
- En el producto (status, import, export y rutina), el harness local se acota a
  los Spaces gestionados por el checkpoint más cualquier Space no archivado
  cuya carpeta/Workspace esté dentro de `~/FaberLoom/Harness/<repo>/` (o de
  `FABERLOOM_HARNESS_ROOT`); los Spaces antiguos fuera de esa raíz no se
  cuentan, no se exportan y sus cambios no marcan el harness como pendiente.
  Si el checkpoint no tiene Spaces y ninguno está dentro de la raíz (primer
  uso), se incluyen todos los no archivados para permitir la primera subida.
- El estado local del harness se guarda en
  `~/.dsh/.faberloom/github-harness/` (producto) o
  `~/.faberloom/github-harness-state.json` (script local). El script local del
  mod de Claude mantiene su contrato de `pull --force`/`push --force`; la
  confirmación por listas de remociones vive en el producto web/plugin npm.

## Errores frecuentes

- `github-auth-failed` / `github-permission-denied`: PAT vencido o sin
  Contents: Read and write; actualizar en Conexiones o en la configuración.
- `github-harness-empty` / `github-harness-no-spaces`: el repositorio o rama
  no tiene un harness reconocible; revisar que exista `harness/` o la
  estructura de `agents/`, `skills/`, etc.
- `github-chunk-missing` / `github-chunk-size-mismatch` /
  `github-chunk-hash-mismatch`: falta una parte de un archivo grande o no
  coincide; volver a subir el harness (los archivos grandes se dividen solos
  en partes de 32 MB) o corregir el manifiesto.
- `github-harness-file-too-large`: un único blob sin dividir supera el máximo
  de 100 MB de GitHub; el formato nuevo ya divide el harness automáticamente
  y la lectura directa admite hasta 100 MB.
- `github-harness-diverged` / `github-harness-remote-ahead` /
  `github-harness-local-changes`: pedir confirmación y decidir traer o subir.
- Espejo local: `github-remote-ahead` y `github-local-changes` piden
  confirmación y force (el pull force guarda copia); `github-local-mirror-empty`
  indica que no hay índice, bóveda ni objetos que subir;
  `github-repo-not-faberloom` indica que el repositorio no tiene
  `.faberloom-sync.json`; `minio-*` indica un fallo de MinIO.
- Rutina: `github-harness-routine-cadence` indica una cadencia distinta de
  `^\d+[mh]$` (por ejemplo `30m` o `6h`).
- `github-rate-limited`: esperar y reintentar.
- En el script: `Falta el repositorio` o `Falta el token` → configurar
  `~/.faberloom/github.json`, las variables de entorno o los ajustes del plugin
  de Claude.
