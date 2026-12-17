---
description: Abre el visor local de memoria sin escribir en FaberLoom ni activar propuestas
allowed-tools: ["Bash(node \"${CLAUDE_PLUGIN_ROOT}/viewer/open.mjs\")"]
---

# Memoria local

Versión candidata local: `0.2.4-r4w4.0`.
SHA-256 del visor: `48e3b37570b68e69c1c4b0b9326d0b85edfd2cda7d6a2d0f151fb395a0b51121`.

```!
node "${CLAUDE_PLUGIN_ROOT}/viewer/open.mjs"
```

La salida anterior informa la apertura real o el error del mecanismo local. No afirmes que el visor abrió si el comando falla. No selecciones proyecciones ni contenido sensible por el usuario: el HTML se abre vacío y la persona elige su fuente local.

No escribas en el núcleo, `CLAUDE.md`, storages ni archivos laterales. No uses `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, hooks, stores ni procesos para modificar la fuente o preparar continuidad. No crees ni actives propuestas. Cualquier MCP posterior queda fuera de este comando y exige su propio contrato.
