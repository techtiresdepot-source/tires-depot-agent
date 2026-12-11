# Bot Tires Depot y Delta en Codex Cloud

Repositorio: `techtiresdepot-source/tires-depot-agent`.

## Desarrollo

Trabajar en Codex Cloud, sin depender de carpetas ni procesos del Mac. Usar el repositorio conectado de GitHub y guardar los cambios en una rama antes de terminar la tarea. La rama inicial de migración es `codex/cloud-migration-2026-12-11`, creada desde la versión de `main` de GitHub del 11 de diciembre.

Usar Node.js 20 o superior. Instalar las dependencias de `package.json` con `npm install`. No guardar `node_modules`, archivos `.env`, credenciales ni exportaciones de clientes en GitHub. El archivo histórico llamado `gitignore` no sustituye a `.gitignore`: revisar los archivos elegidos antes de cada commit.

Verificar la sintaxis de `src/agent.js`, `src/server.js` y `src/delta-inventory.js` con `node --check`. No iniciar el servidor ni enviar mensajes reales para una revisión de sintaxis.

## Inventario Delta

Los scripts `scripts/import-delta-inventory.py` y `scripts/update-delta-inventory.sh` se conservaron de la carpeta local. El importador necesita Python y `numbers-parser`. La actualización necesita Railway CLI y autenticación en Railway. Adjuntar el inventario a la tarea en la nube o usar una fuente conectada; no utilizar rutas del Mac.

La actualización de inventario escribe en el volumen de Railway. Leer el script, confirmar el archivo y su fecha de corte y revisar el resultado antes de modificar el inventario activo. No copiar autenticación local a GitHub.

## Producción

Railway aloja el servidor del Bot. Codex Cloud es el entorno de desarrollo, no el servidor permanente de WhatsApp. Conservar el despliegue existente. No modificar `main`, desplegar ni cambiar variables de producción como parte de una simple verificación de Cloud.

## Copia local

Esta migración no elimina archivos del Mac. Antes de retirar una copia local, confirmar que cada archivo necesario está guardado en GitHub o en almacenamiento conectado y verificar una tarea de Cloud que pueda leer el repositorio sin el Mac.
