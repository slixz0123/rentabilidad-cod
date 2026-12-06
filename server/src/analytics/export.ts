// Exportación CSV/XLSX con metadatos: fecha de generación, zona horaria, filtros y definiciones de métricas.
import Papa from 'papaparse';
import ExcelJS from 'exceljs';
import { METRICS } from '../../../shared/definitions';

export interface ExportTable { name: string; rows: Record<string, any>[] }

function flatten(o: any, prefix = ''): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(o ?? {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) Object.assign(out, flatten(v, key));
    else out[key] = Array.isArray(v) ? JSON.stringify(v) : v;
  }
  return out;
}

export async function buildExport(format: 'csv' | 'xlsx', table: ExportTable, meta: { timezone: string; filters: unknown; metricKeys?: string[] }) {
  const rows = table.rows.map((r) => flatten(r));
  const header = [
    ['generado_en', new Date().toISOString()], ['zona_horaria', meta.timezone], ['filtros', JSON.stringify(meta.filters)], ['reporte', table.name],
  ];
  const defs = (meta.metricKeys ?? Object.keys(METRICS)).filter((k) => METRICS[k]).map((k) => [k, METRICS[k].label, METRICS[k].formula, METRICS[k].source]);
  if (format === 'csv') {
    const meta1 = header.map((h) => `# ${h[0]}: ${h[1]}`).join('\n');
    const defsTxt = defs.map((d) => `# def ${d[0]} (${d[1]}): ${d[2]} [fuente: ${d[3]}]`).join('\n');
    return { contentType: 'text/csv; charset=utf-8', body: Buffer.from(`﻿${meta1}\n${defsTxt}\n${Papa.unparse(rows)}\n`, 'utf8'), ext: 'csv' };
  }
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(table.name.slice(0, 30));
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  ws.addRow(cols);
  ws.getRow(1).font = { bold: true };
  for (const r of rows) ws.addRow(cols.map((c) => r[c] ?? null));
  const m = wb.addWorksheet('metadatos');
  header.forEach((h) => m.addRow(h));
  m.addRow([]); m.addRow(['métrica', 'nombre', 'fórmula', 'fuente']);
  defs.forEach((d) => m.addRow(d));
  return { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: Buffer.from(await wb.xlsx.writeBuffer()), ext: 'xlsx' };
}
