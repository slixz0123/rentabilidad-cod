// Genera docs/METRICAS.md desde shared/definitions.ts (fuente única). Ejecutar: npm run docs:metrics
import fs from 'node:fs';
import { METRICS } from '../shared/definitions.ts';
const unit: Record<string, string> = { money: 'Moneda', count: 'Conteo', pct: '%', ratio: 'Ratio (×)' };
const rows = Object.entries(METRICS).map(([k, m]) => `| \`${k}\` | ${m.label} | ${m.formula.replace(/\|/g, '\\|')} | ${m.source} | ${unit[m.unit]} |`);
const md = `# Diccionario de métricas

> Generado automáticamente desde \`shared/definitions.ts\` (\`npm run docs:metrics\`). Es la misma definición que muestran los tooltips de la app y la hoja "Definiciones" de las exportaciones.

Reglas generales:
- Un valor **N/D** significa que no hay fuente o falta un dato obligatorio; nunca se reemplaza por 0.
- Un denominador 0 produce N/D, no 0 ni infinito.
- Reentregas y duplicados **no** cuentan como venta nueva (se agrupan por \`economic_sale_id\`).
- "Utilidad de contribución" no es "utilidad neta": la neta resta además costos fijos y requiere que todos los costos variables estén completos.
- Gasto Meta total = gasto asignado a productos + gasto no asignado (siempre visible).
- "Hub rate" no se asume como "hook rate": su definición se elige en Configuración.

| Clave | Métrica | Fórmula | Fuente | Unidad |
|---|---|---|---|---|
${rows.join('\n')}
`;
fs.writeFileSync(new URL('../docs/METRICAS.md', import.meta.url), md);
console.log(`docs/METRICAS.md: ${rows.length} métricas`);
