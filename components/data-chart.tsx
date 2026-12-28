"use client";

/**
 * Shared data chart renderer. Used by plugin dashboards and by the in-chat
 * ```chart fenced-code renderer, so chart specs render consistently everywhere.
 */
import {
  ResponsiveContainer, BarChart, Bar, LineChart, Line, AreaChart, Area,
  PieChart, Pie, Cell, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
} from "recharts";

export type ChartSpec = {
  type: "bar" | "line" | "area" | "pie";
  title?: string;
  data: Record<string, string | number | null>[];
  xKey: string;
  series: string[];
  note?: string;
  height?: number;
};

// Default chart palette (blue / orange / navy) + supporting hues.
const PALETTE = ["#2563eb", "#f97316", "#1e3a5f", "#16a34a", "#9333ea", "#dc2626", "#0891b2", "#ca8a04"];

const axisStyle = { fontSize: 11, fill: "var(--fg-text-muted, #888)" };

export function DataChart({ spec }: { spec: ChartSpec }) {
  if (!spec || !Array.isArray(spec.data) || spec.data.length === 0) {
    return <div className="my-2 text-sm" style={{ color: "var(--fg-text-dim)" }}>(no data to chart)</div>;
  }
  const { type, title, data, xKey, series, note, height = 300 } = spec;
  const keys = Array.isArray(series) ? series.filter(Boolean) : [];

  return (
    <div className="my-3 rounded-xl border p-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated, transparent)" }}>
      {title && <div className="mb-2 text-sm font-semibold" style={{ color: "var(--fg-text)" }}>{title}</div>}
      <ResponsiveContainer width="100%" height={height}>
        {type === "pie" ? (
          <PieChart>
            <Pie data={data} dataKey={keys[0]} nameKey={xKey} cx="50%" cy="50%" outerRadius={Math.min(110, height / 2 - 20)} label>
              {data.map((_, i) => <Cell key={i} fill={PALETTE[i % PALETTE.length]} />)}
            </Pie>
            <Tooltip />
            <Legend wrapperStyle={{ fontSize: 11 }} />
          </PieChart>
        ) : type === "line" ? (
          <LineChart data={data} margin={{ top: 4, right: 12, bottom: 4, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--fg-elevated-border, #e5e5e5)" />
            <XAxis dataKey={xKey} tick={axisStyle} />
            <YAxis tick={axisStyle} width={48} />
            <Tooltip />
            {keys.length > 1 && <Legend wrapperStyle={{ fontSize: 11 }} />}
            {keys.map((k, i) => <Line key={k} type="monotone" dataKey={k} stroke={PALETTE[i % PALETTE.length]} dot={false} strokeWidth={2} />)}
          </LineChart>
        ) : type === "area" ? (
          <AreaChart data={data} margin={{ top: 4, right: 12, bottom: 4, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--fg-elevated-border, #e5e5e5)" />
            <XAxis dataKey={xKey} tick={axisStyle} />
            <YAxis tick={axisStyle} width={48} />
            <Tooltip />
            {keys.length > 1 && <Legend wrapperStyle={{ fontSize: 11 }} />}
            {keys.map((k, i) => <Area key={k} type="monotone" dataKey={k} stroke={PALETTE[i % PALETTE.length]} fill={PALETTE[i % PALETTE.length]} fillOpacity={0.18} strokeWidth={2} />)}
          </AreaChart>
        ) : (
          <BarChart data={data} margin={{ top: 4, right: 12, bottom: 4, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--fg-elevated-border, #e5e5e5)" />
            <XAxis dataKey={xKey} tick={axisStyle} interval={0} angle={data.length > 8 ? -30 : 0} textAnchor={data.length > 8 ? "end" : "middle"} height={data.length > 8 ? 70 : 30} />
            <YAxis tick={axisStyle} width={48} />
            <Tooltip />
            {keys.length > 1 && <Legend wrapperStyle={{ fontSize: 11 }} />}
            {keys.map((k, i) => <Bar key={k} dataKey={k} fill={PALETTE[i % PALETTE.length]} radius={[3, 3, 0, 0]} />)}
          </BarChart>
        )}
      </ResponsiveContainer>
      {note && <div className="mt-2 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>{note}</div>}
    </div>
  );
}

/** Parse a ```chart fenced block body into a ChartSpec, or null if invalid. */
export function parseChartSpec(text: string): ChartSpec | null {
  try {
    const o = JSON.parse(text);
    if (!o || typeof o !== "object") return null;
    if (!Array.isArray(o.data) || typeof o.xKey !== "string" || !Array.isArray(o.series)) return null;
    const type = ["bar", "line", "area", "pie"].includes(o.type) ? o.type : "bar";
    return { ...o, type };
  } catch {
    return null;
  }
}
