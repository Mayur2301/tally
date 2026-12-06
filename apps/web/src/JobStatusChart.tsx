import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

export default function JobStatusChart({ counts }: { counts: { status: string; count: number }[] }) {
  return <div style={{ height: 210 }} role="img" aria-label={counts.map(({ status, count }) => status + ' ' + count).join(', ')}>
    <ResponsiveContainer width="100%" height="100%"><BarChart data={counts}>
      <CartesianGrid stroke="var(--border)" vertical={false} /><XAxis dataKey="status" /><YAxis allowDecimals={false} /><Tooltip />
      <Bar dataKey="count" name="Jobs" fill="var(--blue)" radius={[4,4,0,0]} />
    </BarChart></ResponsiveContainer>
  </div>;
}
