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
harness/spaces/<space>/commands/...
harness/spaces/<space>/files/...   (PDF, XLSX, MD, cualquier documento)
```

El importador también entiende repositorios con el harness en la raíz
(`agents/`, `skills/`, `workflows/`, `routines/`, `commands/`, `files/`), con
`spaces/<slug>/space.json` o con la proyección `.claude/agents`,
`.claude/skills`, `CLAUDE.md` y `.faberloom/harness.json`.

## Cuándo usar cada superficie

| Superficie | Cómo se sincroniza |
|---|---|
| **FaberLoom en la web (faberloom.ai)** | Herramientas MCP `faberloom_github_harness_status`, `faberloom_github_harness_import`, `faberloom_github_harness_export`. El import crea Spaces/sub-Spaces reales, agentes y skills en el catálogo, flujos y rutinas en sus paneles, y archivos visibles en **Archivos**. |
| **Plugin npm `faberloom` en el equipo** | Las mismas herramientas MCP si están disponibles. La sincronización crea la carpeta visible `~/FaberLoom/Harness/<repo>/<space>/...` en el equipo del usuario y registra los Spaces en el producto local. |
| **Mod de Claude (`faberloom_mod`) / cualquier equipo con Node** | La skill incluye `scripts/github-harness.mjs`: ejecútala con Node para traer o subir el harness y crear/actualizar las carpetas visibles `~/FaberLoom/Harness/<repo>/<space>/` con `CLAUDE.md`, `.claude/agents/`, `.claude/skills/`, flujos, rutinas y archivos. También instala agentes y skills en `~/.claude/agents` y `~/.claude/skills`. |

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
4. Informa el resultado: Spaces creados/actualizados, agentes y skills que
   quedaron en **Agentes y Skills**, flujos y rutinas disponibles, archivos en
   **Archivos**, y la carpeta visible en el equipo.
5. El usuario ya puede abrir una sesión de chat normal en el Space importado:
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
- Los borrados del repositorio se reflejan al traerlos; los borrados locales
  se reflejan al subirlos. Confirma antes de propagar borrados.
- El estado local del harness se guarda en
  `~/.dsh/.faberloom/github-harness/` (producto) o
  `~/.faberloom/github-harness-state.json` (script local).

## Errores frecuentes

- `github-auth-failed` / `github-permission-denied`: PAT vencido o sin
  Contents: Read and write; actualizar en Conexiones o en la configuración.
- `github-harness-empty` / `github-harness-no-spaces`: el repositorio o rama
  no tiene un harness reconocible; revisar que exista `harness/` o la
  estructura de `agents/`, `skills/`, etc.
- `github-harness-file-too-large`: un archivo supera 95 MB; GitHub rechaza
  blobs mayores. Moverlo fuera del harness o dividirlo.
- `github-harness-diverged` / `github-harness-remote-ahead` /
  `github-harness-local-changes`: pedir confirmación y decidir traer o subir.
- `github-rate-limited`: esperar y reintentar.
- En el script: `Falta el repositorio` o `Falta el token` → configurar
  `~/.faberloom/github.json`, las variables de entorno o los ajustes del plugin
  de Claude.
