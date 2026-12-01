import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { clientesSeed, productosSeed, tiposImpuestoSeed } from "../src/lib/mock-data/seed.ts";
import { usuariosSeed } from "../src/lib/mock-data/usuarios.ts";

const DIR = dirname(fileURLToPath(import.meta.url));

export function sql(nombre: string): string {
  return readFileSync(join(DIR, nombre), "utf8");
}

export async function nuevaBase(opciones: { indices?: boolean; antes?: boolean } = {}): Promise<PGlite> {
  const db = await PGlite.create({ extensions: { pgcrypto } });
  await db.exec(sql("schema.sql"));
  if (opciones.indices ?? true) {
    await db.exec(sql("indices.sql"));
  }
  if (opciones.antes) {
    await db.exec(sql("schema-antes.sql"));
  }
  await db.exec("SET search_path TO gotham, public");
  return db;
}

export async function cargarSeed(db: PGlite): Promise<void> {
  await db.transaction(async (tx) => {
    for (const u of usuariosSeed) {
      await tx.query(
        `INSERT INTO usuario (codigo, nombre, email, password_hash, rol, activo)
         VALUES ($1, $2, $3, hash_password($4), $5, $6)`,
        [u.id, u.nombre, u.email, u.password, u.rol, u.activo],
      );
    }
    for (const c of clientesSeed) {
      await tx.query(
        `INSERT INTO cliente (codigo, nombre, tipo_documento, numero_documento, correo, telefono)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [c.id, c.nombre, c.tipoDocumento, c.nit, c.correo ?? null, c.telefono ?? null],
      );
    }
    for (const t of tiposImpuestoSeed) {
      await tx.query(
        `INSERT INTO tipo_impuesto (codigo, nombre, porcentaje, activo) VALUES ($1, $2, $3, $4)`,
        [t.id, t.nombre, t.porcentaje, t.activo],
      );
    }
    for (const p of productosSeed) {
      await tx.query(
        `INSERT INTO producto (codigo, nombre, precio, tipo, tipo_impuesto_id, activo)
         VALUES ($1, $2, $3, $4, (SELECT id FROM tipo_impuesto WHERE codigo = $5), $6)`,
        [p.codigo, p.nombre, p.precio, p.tipo, p.tipoImpuestoId, p.activo],
      );
    }
  });
}

export function cargarSeedAntes(db: PGlite): Promise<unknown> {
  return db.transaction(async (tx) => {
    for (const u of usuariosSeed) {
      await tx.query(`INSERT INTO antes.usuario VALUES ($1, $2, $3, $4, $5, $6)`,
        [u.id, u.nombre, u.email, u.password, u.rol, u.activo]);
    }
    for (const c of clientesSeed) {
      await tx.query(`INSERT INTO antes.cliente VALUES ($1, $2, $3, $4, $5, $6)`,
        [c.id, c.nombre, c.tipoDocumento, c.nit, c.correo ?? null, c.telefono ?? null]);
    }
    for (const p of productosSeed) {
      await tx.query(`INSERT INTO antes.producto VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [p.id, p.codigo, p.nombre, p.precio, p.tipo, p.tipoImpuestoId, p.activo]);
    }
  });
}

export interface LineaNueva {
  productoCodigo: string;
  cantidad: number;
  descuentoPct?: number;
}

/** Registra una venta con sus líneas calculadas igual que src/lib/calculos.ts. Devuelve el id. */
export async function registrarVenta(
  db: PGlite,
  codigo: string,
  clienteCodigo: string,
  lineas: LineaNueva[],
  metodoPago = "efectivo",
): Promise<number> {
  let id = 0;
  await db.transaction(async (tx) => {
    const filas = [];
    for (const l of lineas) {
      const p = await tx.query<{ id: number; nombre: string; precio: string; porcentaje: string }>(
        `SELECT p.id, p.nombre, p.precio, t.porcentaje
         FROM producto p JOIN tipo_impuesto t ON t.id = p.tipo_impuesto_id WHERE p.codigo = $1`,
        [l.productoCodigo],
      );
      const prod = p.rows[0];
      const precio = Number(prod.precio);
      const desc = l.descuentoPct ?? 0;
      const subtotal = Math.round(l.cantidad * precio * (1 - desc / 100) * 100) / 100;
      filas.push({ prod, precio, desc, subtotal, cantidad: l.cantidad, iva: Number(prod.porcentaje) });
    }
    const bruto = filas.reduce((a, f) => a + f.cantidad * f.precio, 0);
    const subtotal = Math.round(filas.reduce((a, f) => a + f.subtotal, 0) * 100) / 100;
    const descuento = Math.round((bruto - subtotal) * 100) / 100;
    const impuesto = Math.round(filas.reduce((a, f) => a + f.subtotal * (f.iva / 100), 0) * 100) / 100;
    const total = Math.round((subtotal + impuesto) * 100) / 100;
    const v = await tx.query<{ id: number }>(
      `INSERT INTO venta (codigo, cliente_id, metodo_pago, subtotal, descuento, impuesto, total)
       VALUES ($1, (SELECT id FROM cliente WHERE codigo = $2), $3, $4, $5, $6, $7) RETURNING id`,
      [codigo, clienteCodigo, metodoPago, subtotal, descuento, impuesto, total],
    );
    id = Number(v.rows[0].id);
    for (const f of filas) {
      await tx.query(
        `INSERT INTO linea_venta (venta_id, producto_id, nombre_producto, cantidad, precio_unitario,
                                  descuento_pct, impuesto_pct, subtotal)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, f.prod.id, f.prod.nombre, f.cantidad, f.precio, f.desc, f.iva, f.subtotal],
      );
    }
  });
  return id;
}

/**
 * Carga masiva para medir rendimiento: n ventas de 1 a 3 líneas, repartidas en los últimos 2 años, con
 * los totales calculados en SQL. Se carga con los triggers apagados (session_replication_role = replica),
 * como se hace en una carga masiva, y después se verifica el cuadre con una consulta.
 */
export async function cargaMasiva(db: PGlite, n: number): Promise<void> {
  await db.exec(`
    SET session_replication_role = replica;
    INSERT INTO cliente (codigo, nombre, tipo_documento, numero_documento)
    SELECT 'cli-m' || g, 'Cliente de carga ' || g, 'DUI', lpad(g::text, 8, '0') || '-' || (g % 10)
    FROM generate_series(1, 2000) g;

    CREATE TEMP TABLE carga_linea AS
    SELECT v, k,
           p.id AS producto_id, p.nombre, p.precio, t.porcentaje AS iva,
           1 + (v + k) % 4 AS cantidad,
           (ARRAY[0, 0, 5, 10])[1 + (v * k) % 4]::numeric AS desc_pct
    FROM generate_series(1, ${n}) v
    CROSS JOIN LATERAL generate_series(1, 1 + v % 3) k
    JOIN producto p ON p.id = 1 + (v * 7 + k) % 9 AND p.activo
    JOIN tipo_impuesto t ON t.id = p.tipo_impuesto_id;

    ALTER TABLE carga_linea ADD COLUMN subtotal numeric;
    UPDATE carga_linea SET subtotal = round(cantidad * precio * (1 - desc_pct / 100), 2);

    INSERT INTO venta (codigo, cliente_id, fecha, estado, metodo_pago, subtotal, descuento, impuesto, total,
                       motivo_anulacion)
    SELECT 'V-M' || v,
           (SELECT id FROM cliente WHERE codigo = 'cli-m' || (1 + v % 2000)),
           now() - ((v % 730) || ' days')::interval - ((v % 86400) || ' seconds')::interval,
           (CASE WHEN v % 200 = 0 THEN 'error_dte' WHEN v % 97 = 0 THEN 'anulada' ELSE 'autorizada' END)::estado_venta,
           (ARRAY['efectivo', 'tarjeta', 'transferencia'])[1 + v % 3]::metodo_pago,
           sub, round(bruto - sub, 2), imp, sub + imp,
           CASE WHEN v % 200 <> 0 AND v % 97 = 0 THEN 'Anulación de prueba de la carga masiva' END
    FROM (
      SELECT v, sum(subtotal) AS sub, sum(cantidad * precio) AS bruto, round(sum(subtotal * iva / 100), 2) AS imp
      FROM carga_linea GROUP BY v
    ) a;

    INSERT INTO linea_venta (venta_id, producto_id, nombre_producto, cantidad, precio_unitario, descuento_pct,
                             impuesto_pct, subtotal)
    SELECT (SELECT id FROM venta WHERE codigo = 'V-M' || v), producto_id, nombre, cantidad, precio, desc_pct,
           iva, subtotal
    FROM carga_linea;

    DROP TABLE carga_linea;
    SET session_replication_role = origin;
    ANALYZE;
  `);
}
