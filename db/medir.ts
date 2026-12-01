// Mide los indicadores del área de base de datos y guarda la salida en db/evidencia/.
// Uso: npm run db:medir
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { pgDump } from "@electric-sql/pglite-tools/pg_dump";
import { cargaMasiva, cargarSeed, cargarSeedAntes, nuevaBase, registrarVenta, sql } from "./lib.ts";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "evidencia");
mkdirSync(DIR, { recursive: true });
const N_VENTAS = Number(process.env.N_VENTAS ?? 100000);
const fecha = new Date().toLocaleString("es-SV", { timeZone: "America/El_Salvador" });

function guardar(nombre: string, lineas: string[]) {
  const texto = lineas.join("\n") + "\n";
  writeFileSync(join(DIR, nombre), texto, "utf8");
  process.stdout.write(texto + "\n");
}

async function acepta(db: PGlite, sentencias: string[]): Promise<[boolean, string]> {
  try {
    await db.transaction(async (tx) => {
      for (const s of sentencias) await tx.query(s);
    });
    return [true, "aceptado"];
  } catch (e) {
    return [false, (e as Error).message.split("\n")[0]];
  }
}

// ------------------------------------------------------------------ 1. Datos inválidos: antes y después

interface Caso { nombre: string; antes: string[]; despues: string[] }

const CASOS: Caso[] = [
  { nombre: "Cliente con DUI de 4 dígitos",
    antes: [`INSERT INTO antes.cliente VALUES ('x1', 'Cliente Malo', 'DUI', '1234', NULL, NULL)`],
    despues: [`INSERT INTO cliente (codigo, nombre, tipo_documento, numero_documento) VALUES ('x1', 'Cliente Malo', 'DUI', '1234')`] },
  { nombre: "Cliente repetido (mismo NIT)",
    antes: [`INSERT INTO antes.cliente VALUES ('x2', 'Copia', 'NIT', '0614-010190-101-2', NULL, NULL)`],
    despues: [`INSERT INTO cliente (codigo, nombre, tipo_documento, numero_documento) VALUES ('x2', 'Copia', 'NIT', '0614-010190-101-2')`] },
  { nombre: "Producto con precio 0",
    antes: [`INSERT INTO antes.producto VALUES ('x3', 'P-100', 'Regalo', 0, 'Accesorios', 'ti-1', true)`],
    despues: [`INSERT INTO producto (codigo, nombre, precio, tipo, tipo_impuesto_id) VALUES ('P-100', 'Regalo', 0, 'Accesorios', 1)`] },
  { nombre: "Producto con precio negativo",
    antes: [`INSERT INTO antes.producto VALUES ('x4', 'P-101', 'Error', -15, 'Accesorios', 'ti-1', true)`],
    despues: [`INSERT INTO producto (codigo, nombre, precio, tipo, tipo_impuesto_id) VALUES ('P-101', 'Error', -15, 'Accesorios', 1)`] },
  { nombre: "Impuesto de 130 %",
    antes: [`INSERT INTO antes.tipo_impuesto VALUES ('x5', 'Raro', 130, true)`],
    despues: [`INSERT INTO tipo_impuesto (codigo, nombre, porcentaje) VALUES ('x5', 'Raro', 130)`] },
  { nombre: "Venta de un cliente que no existe",
    antes: [`INSERT INTO antes.venta VALUES ('x6', 'cli-999', 10, 0, 1.3, 11.3, 'confirmada', 'efectivo', now()::text, NULL)`],
    despues: [`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total) VALUES ('x6', 999, 'efectivo', 10, 1.3, 11.3)`] },
  { nombre: "Venta cuyo total no es subtotal + IVA",
    antes: [`INSERT INTO antes.venta VALUES ('x7', 'cli-1', 100, 0, 13, 120, 'confirmada', 'efectivo', now()::text, NULL)`],
    despues: [`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total) VALUES ('x7', 1, 'efectivo', 100, 13, 120)`] },
  { nombre: "Venta con estado inexistente",
    antes: [`INSERT INTO antes.venta VALUES ('x8', 'cli-1', 10, 0, 1.3, 11.3, 'pagada', 'efectivo', now()::text, NULL)`],
    despues: [`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total, estado) VALUES ('x8', 1, 'efectivo', 10, 1.3, 11.3, 'pagada')`] },
  { nombre: "Venta con método de pago inexistente",
    antes: [`INSERT INTO antes.venta VALUES ('x9', 'cli-1', 10, 0, 1.3, 11.3, 'confirmada', 'bitcoin', now()::text, NULL)`],
    despues: [`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total) VALUES ('x9', 1, 'bitcoin', 10, 1.3, 11.3)`] },
  { nombre: "Venta sin líneas",
    antes: [`INSERT INTO antes.venta VALUES ('x10', 'cli-1', 10, 0, 1.3, 11.3, 'confirmada', 'efectivo', now()::text, NULL)`],
    despues: [`INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, impuesto, total) VALUES ('x10', 1, 'efectivo', 10, 1.3, 11.3)`] },
  { nombre: "Línea con cantidad 0",
    antes: [`INSERT INTO antes.linea_venta VALUES ('x11', 'base', 'prod-1', 'Cámara', 0, 8.5, 0, 13, 0)`],
    despues: [`INSERT INTO linea_venta (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, impuesto_pct, subtotal) VALUES (1, 1, 'Cámara', 0, 8.5, 13, 0)`] },
  { nombre: "Línea con subtotal mal calculado",
    antes: [`INSERT INTO antes.linea_venta VALUES ('x12', 'base', 'prod-1', 'Cámara', 2, 8.5, 0, 13, 8.5)`],
    despues: [`INSERT INTO linea_venta (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, impuesto_pct, subtotal) VALUES (1, 1, 'Cámara', 2, 8.5, 13, 8.5)`] },
  { nombre: "Anular una venta sin motivo",
    antes: [`UPDATE antes.venta SET estado = 'anulada' WHERE id = 'base'`],
    despues: [`UPDATE venta SET estado = 'anulacion_solicitada' WHERE id = 1`] },
  { nombre: "Saltar de confirmada a anulada",
    antes: [`UPDATE antes.venta SET estado = 'anulada', motivo_anulacion = 'x' WHERE id = 'base2'`],
    despues: [`UPDATE venta SET estado = 'anulada', motivo_anulacion = 'Cliente desistió de la compra' WHERE id = 2`] },
  { nombre: "Usuario con contraseña en texto plano",
    antes: [`INSERT INTO antes.usuario VALUES ('x15', 'Prueba', 'prueba@adventureworks.com', 'clave123', 'vendedor', true)`],
    despues: [`INSERT INTO usuario (codigo, nombre, email, password_hash, rol) VALUES ('x15', 'Prueba', 'prueba@adventureworks.com', 'clave123', 'vendedor')`] },
  { nombre: "Correo de usuario repetido",
    antes: [`INSERT INTO antes.usuario VALUES ('x16', 'Otra Ana', 'Vendedor@AdventureWorks.com', 'x', 'vendedor', true)`],
    despues: [`INSERT INTO usuario (codigo, nombre, email, password_hash, rol) VALUES ('x16', 'Otra Ana', 'Vendedor@AdventureWorks.com', hash_password('x12345678'), 'vendedor')`] },
  { nombre: "Número de control mal formado",
    antes: [`INSERT INTO antes.factura VALUES ('x17', 'base2', 'V-000002', 'abc', 'DTE-1', NULL, now()::text)`],
    despues: [`INSERT INTO factura (venta_id, correlativo, codigo_generacion, numero_control) VALUES (2, 'V-000002', gen_random_uuid(), 'DTE-1')`] },
  { nombre: "Cambiar el sello de una factura emitida",
    antes: [`UPDATE antes.factura SET sello_recepcion = 'otro' WHERE id = 'base'`],
    despues: [`UPDATE factura SET sello_recepcion = 'otro' WHERE venta_id = 1`] },
  { nombre: "Borrar una factura emitida",
    antes: [`DELETE FROM antes.factura WHERE id = 'base'`],
    despues: [`DELETE FROM factura WHERE venta_id = 1`] },
  { nombre: "Borrar un evento de la bitácora",
    antes: [`DELETE FROM antes.evento_auditoria WHERE id = 'base'`],
    despues: [`DELETE FROM evento_auditoria WHERE id = 1`] },
];

async function medirIntegridad() {
  const db = await nuevaBase({ antes: true });
  await cargarSeed(db);
  await cargarSeedAntes(db);

  // Una venta autorizada con factura sellada y una venta confirmada, en los dos modelos.
  const v1 = await registrarVenta(db, "V-000001", "cli-1", [{ productoCodigo: "P-002", cantidad: 1 }]);
  await db.query(`UPDATE venta SET estado = 'procesando_dte' WHERE id = $1`, [v1]);
  await db.query(`UPDATE venta SET estado = 'autorizada' WHERE id = $1`, [v1]);
  await db.query(`INSERT INTO factura (venta_id, correlativo, codigo_generacion, numero_control, sello_recepcion)
                  VALUES ($1, 'V-000001', gen_random_uuid(), 'DTE-01-A001P001-000000000000001', '2026ABCDEF0123456789')`, [v1]);
  await registrarVenta(db, "V-000002", "cli-2", [{ productoCodigo: "P-001", cantidad: 2 }]);
  await db.exec(`
    INSERT INTO antes.venta VALUES ('base', 'cli-1', 649, 0, 84.37, 733.37, 'autorizada', 'efectivo', now()::text, NULL);
    INSERT INTO antes.venta VALUES ('base2', 'cli-2', 17, 0, 2.21, 19.21, 'confirmada', 'efectivo', now()::text, NULL);
    INSERT INTO antes.factura VALUES ('base', 'base', 'V-000001', gen_random_uuid()::text, 'DTE-01-A001P001-000000000000001', '2026ABCDEF0123456789', now()::text);
    INSERT INTO antes.evento_auditoria VALUES ('base', now()::text, 'usr-3', 'Lucía Hernández', 'login', 'Inicio de sesión');`);

  const claro = await db.query<{ antes: number; despues: number }>(`
    SELECT (SELECT count(*) FROM antes.usuario WHERE password !~ '^\\$2[aby]\\$')::int AS antes,
           (SELECT count(*) FROM gotham.usuario WHERE password_hash !~ '^\\$2[aby]\\$')::int AS despues`);

  const filas: string[] = [];
  let aceptadosAntes = 0;
  let aceptadosDespues = 0;
  for (const [i, c] of CASOS.entries()) {
    const [a] = await acepta(db, c.antes);
    const [d, motivo] = await acepta(db, c.despues);
    if (a) aceptadosAntes++;
    if (d) aceptadosDespues++;
    filas.push(`${String(i + 1).padStart(2)}  ${c.nombre.padEnd(42)} ${(a ? "ACEPTADO" : "rechazado").padEnd(10)} ${(d ? "ACEPTADO" : "rechazado").padEnd(10)} ${d ? "" : motivo}`);
  }

  const flotante = await db.query<{ doble: string; exacto: string }>(`
    SELECT ((74.9::float8 * 3) + (0.1::float8 + 0.2::float8))::text AS doble,
           ((74.9::numeric(12,2) * 3) + (0.1::numeric(12,2) + 0.2::numeric(12,2)))::text AS exacto`);
  await db.close();

  guardar("01-integridad-antes-despues.txt", [
    `Gotham Commerce OS · Integridad de datos · ${fecha}`,
    `PostgreSQL 17 (PGlite) · esquema "antes" = tipos de src/lib/types.ts sin reglas · esquema "gotham" = db/schema.sql`,
    "",
    ` #  Caso inválido                                 Antes      Después    Motivo del rechazo (después)`,
    ...filas,
    "",
    `Datos inválidos aceptados: antes ${aceptadosAntes} de ${CASOS.length} · después ${aceptadosDespues} de ${CASOS.length}`,
    `Contraseñas guardadas en texto plano: antes ${claro.rows[0].antes} · después ${claro.rows[0].despues}`,
    `Dinero en coma flotante (74.90 x 3 + 0.10 + 0.20): double precision = ${flotante.rows[0].doble} · numeric(12,2) = ${flotante.rows[0].exacto}`,
  ]);
  return { aceptadosAntes, aceptadosDespues, casos: CASOS.length, claro: claro.rows[0] };
}

// ------------------------------------------------------------------ 2. Rendimiento: sin y con índices

const CONSULTAS: Array<{ nombre: string; sql: string }> = [
  { nombre: "Q1 Reporte de ventas del último mes",
    sql: `SELECT date_trunc('day', fecha) AS dia, count(*), sum(total) FROM venta
          WHERE fecha >= now() - interval '30 days' GROUP BY 1 ORDER BY 1` },
  { nombre: "Q2 Historial de compras de un cliente",
    sql: `SELECT codigo, fecha, total, estado FROM venta WHERE cliente_id = 1500 ORDER BY fecha DESC LIMIT 20` },
  { nombre: "Q3 Detalle de una venta",
    sql: `SELECT nombre_producto, cantidad, precio_unitario, subtotal FROM linea_venta WHERE venta_id = 73512` },
  { nombre: "Q4 Bandeja de DTE con error o pendientes",
    sql: `SELECT codigo, fecha, estado FROM venta WHERE estado IN ('procesando_dte', 'error_dte', 'anulacion_solicitada')
          ORDER BY fecha DESC LIMIT 50` },
  { nombre: "Q5 Ventas de un producto en el año",
    sql: `SELECT count(*), sum(l.subtotal) FROM linea_venta l JOIN venta v ON v.id = l.venta_id
          WHERE l.producto_id = 3 AND v.fecha >= now() - interval '365 days'` },
];

async function tiempos(db: PGlite) {
  const r: Array<{ ms: number; plan: string }> = [];
  for (const c of CONSULTAS) {
    const corridas: number[] = [];
    let plan = "";
    for (let i = 0; i < 7; i++) {
      const e = await db.query<{ "QUERY PLAN": Array<{ "Execution Time": number; Plan: { "Node Type": string; "Index Name"?: string; Plans?: unknown[] } }> }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${c.sql}`);
      const j = e.rows[0]["QUERY PLAN"][0];
      corridas.push(j["Execution Time"]);
      plan = JSON.stringify(j.Plan).match(/"Index Name":"([^"]+)"/)?.[1] ?? "Seq Scan";
    }
    corridas.sort((a, b) => a - b);
    r.push({ ms: corridas[3], plan });
  }
  return r;
}

async function medirRendimiento() {
  const db = await nuevaBase({ indices: false });
  await cargarSeed(db);
  const t0 = performance.now();
  await cargaMasiva(db, N_VENTAS);
  const carga = (performance.now() - t0) / 1000;
  const conteo = await db.query<{ v: number; l: number; c: number }>(
    `SELECT (SELECT count(*) FROM venta)::int AS v, (SELECT count(*) FROM linea_venta)::int AS l, (SELECT count(*) FROM cliente)::int AS c`);
  const descuadres = await db.query<{ n: number }>(`
    SELECT count(*)::int AS n FROM venta v
    JOIN (SELECT venta_id, sum(subtotal) s FROM linea_venta GROUP BY venta_id) l ON l.venta_id = v.id
    WHERE v.subtotal <> l.s OR v.total <> v.subtotal + v.impuesto`);

  const sin = await tiempos(db);
  const t1 = performance.now();
  await db.exec(sql("indices.sql"));
  await db.exec("SET search_path TO gotham, public; ANALYZE");
  const crearIndices = (performance.now() - t1) / 1000;
  const con = await tiempos(db);
  const tam = await db.query<{ tablas: string; indices: string }>(`
    SELECT pg_size_pretty(sum(pg_table_size(c.oid))) AS tablas, pg_size_pretty(sum(pg_indexes_size(c.oid))) AS indices
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'gotham' AND c.relkind = 'r'`);

  const filas = CONSULTAS.map((c, i) => {
    const mejora = sin[i].ms / con[i].ms;
    return `${c.nombre.padEnd(44)} ${sin[i].ms.toFixed(2).padStart(9)} ms ${con[i].ms.toFixed(2).padStart(9)} ms ${mejora.toFixed(0).padStart(6)}x   ${con[i].plan}`;
  });
  guardar("02-rendimiento-indices.txt", [
    `Gotham Commerce OS · Rendimiento de consultas · ${fecha}`,
    `Datos: ${conteo.rows[0].v.toLocaleString("es-SV")} ventas, ${conteo.rows[0].l.toLocaleString("es-SV")} líneas, ${conteo.rows[0].c.toLocaleString("es-SV")} clientes (carga en ${carga.toFixed(1)} s)`,
    `Ventas que no cuadran con sus líneas después de la carga: ${descuadres.rows[0].n}`,
    `Tiempo: mediana de 7 corridas de EXPLAIN ANALYZE (Execution Time)`,
    "",
    `Consulta                                       Sin índices   Con índices  Mejora   Índice que usa`,
    ...filas,
    "",
    `Creación de los 7 índices: ${crearIndices.toFixed(2)} s · tamaño de tablas ${tam.rows[0].tablas} · tamaño de índices ${tam.rows[0].indices}`,
  ]);
  return { db, sin, con, conteo: conteo.rows[0], descuadres: descuadres.rows[0].n };
}

// ------------------------------------------------------------------ 3. Respaldo y restauración

async function medirRespaldo(db: PGlite) {
  await db.query(`INSERT INTO evento_auditoria (usuario_nombre, accion, detalle)
                  VALUES ('José Morán', 'respaldo', 'Respaldo de verificación del área de base de datos')`);
  const huella = `SELECT md5(string_agg(t, '|' ORDER BY t)) AS h, count(*)::int AS n FROM (
    SELECT 'v' || codigo || total || estado AS t FROM venta UNION ALL
    SELECT 'l' || venta_id || '-' || producto_id || '-' || subtotal || '-' || id FROM linea_venta UNION ALL
    SELECT 'c' || codigo || numero_documento FROM cliente UNION ALL
    SELECT 'u' || codigo || password_hash FROM usuario) x`;
  const original = await db.query<{ h: string; n: number }>(huella);

  const t0 = performance.now();
  const archivo = await pgDump({ pg: db, args: ["--schema=gotham", "--no-owner"] });
  const texto = await archivo.text();
  const tRespaldo = (performance.now() - t0) / 1000;
  writeFileSync(join(DIR, "respaldo-gotham.sql.txt"), texto.slice(0, 4000) + "\n... (recortado para la evidencia)\n", "utf8");

  const t1 = performance.now();
  const r = await PGlite.create({ extensions: { pgcrypto } });
  await r.exec(`CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE ROLE gotham_app NOLOGIN; CREATE ROLE gotham_lectura NOLOGIN; CREATE ROLE gotham_respaldo NOLOGIN;`);
  await r.exec(texto);
  await r.exec(`SET search_path TO gotham, public`);
  const tRestaura = (performance.now() - t1) / 1000;
  const restaurada = await r.query<{ h: string; n: number }>(huella);
  const [reglas] = await acepta(r, [`DELETE FROM evento_auditoria`]);
  const objetos = await r.query<{ t: number; i: number; g: number }>(`
    SELECT (SELECT count(*) FROM pg_tables WHERE schemaname = 'gotham')::int AS t,
           (SELECT count(*) FROM pg_indexes WHERE schemaname = 'gotham')::int AS i,
           (SELECT count(*) FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'gotham' AND NOT tg.tgisinternal)::int AS g`);
  await r.close();

  const mb = (Buffer.byteLength(texto) / 1024 / 1024).toFixed(1);
  guardar("03-respaldo-restauracion.txt", [
    `Gotham Commerce OS · Respaldo y restauración · ${fecha}`,
    `Herramienta: pg_dump (pglite-tools) en formato SQL plano, esquema gotham`,
    "",
    `Respaldo:     ${tRespaldo.toFixed(2)} s · ${mb} MB`,
    `Restauración: ${tRestaura.toFixed(2)} s en una base vacía`,
    `Filas comparadas: ${original.rows[0].n.toLocaleString("es-SV")} en la original · ${restaurada.rows[0].n.toLocaleString("es-SV")} en la restaurada`,
    `Huella MD5 original:   ${original.rows[0].h}`,
    `Huella MD5 restaurada: ${restaurada.rows[0].h}`,
    `Coinciden: ${original.rows[0].h === restaurada.rows[0].h ? "SÍ" : "NO"}`,
    `Objetos restaurados: ${objetos.rows[0].t} tablas, ${objetos.rows[0].i} índices, ${objetos.rows[0].g} triggers`,
    `Las reglas siguen activas en la copia (borrar la bitácora): ${reglas ? "NO, se pudo borrar" : "SÍ, se rechazó"}`,
  ]);
  return { tRespaldo, tRestaura, mb, coincide: original.rows[0].h === restaurada.rows[0].h, filas: original.rows[0].n };
}

const integridad = await medirIntegridad();
const rendimiento = await medirRendimiento();
const respaldo = await medirRespaldo(rendimiento.db);
await rendimiento.db.close();

writeFileSync(join(DIR, "resumen.json"), JSON.stringify({ fecha, integridad, rendimiento: {
  conteo: rendimiento.conteo, descuadres: rendimiento.descuadres, sin: rendimiento.sin, con: rendimiento.con,
  consultas: CONSULTAS.map((c) => c.nombre) }, respaldo }, null, 2), "utf8");
