import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { format, parseISO, subDays } from 'date-fns';
import { Bar, BarChart, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Info } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useFinancialRecords } from '@/hooks/useFinancialRecords';
import { ITEMIZATION_GROUPS, itemizationByWeek, unreadLabel, type ItemizationGroup } from '@/lib/itemization';

interface ItemizationChartProps {
  /** Only these people's records; empty for everyone's */
  selectedUsers: string[];
}

const TIME_FRAMES = [
  { value: '30', label: '30 Days' },
  { value: '90', label: '90 Days' },
  { value: '365', label: '1 Year' },
  { value: 'all', label: 'All Time' },
];

const weekLabel = (week: string) => format(parseISO(week), 'MMM d');
const peso = (value: number) => `₱${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

export default function ItemizationChart({ selectedUsers }: ItemizationChartProps) {
  // Its own time frame: a trend by week needs longer than the page's two weeks
  const [timeFrame, setTimeFrame] = useState('90');
  const [picked, setPicked] = useState<{ week: string; group: ItemizationGroup } | null>(null);
  const filters = useMemo(
    () => (timeFrame === 'all' ? {} : { start_date: format(subDays(new Date(), Number(timeFrame)), 'yyyy-MM-dd') }),
    [timeFrame],
  );
  const { data, isLoading, isError } = useFinancialRecords(filters);

  const weeks = useMemo(() => {
    const records = data?.records ?? [];
    return itemizationByWeek(selectedUsers.length ? records.filter((r) => selectedUsers.includes(r.created_by ?? '')) : records);
  }, [data?.records, selectedUsers]);

  // An older service sends no totals, which would show every expense as not itemized
  const outdated = !!data?.records.length && data.records[0].purchases_total === undefined;

  const chartData = weeks.map(({ week, records }) => ({
    week,
    ...Object.fromEntries(ITEMIZATION_GROUPS.map(({ key }) => [key, records[key].length])),
  }));

  const group = ITEMIZATION_GROUPS.find((g) => g.key === picked?.group);
  const listed = weeks.find((w) => w.week === picked?.week)?.records[picked?.group ?? 'full'] ?? [];

  const present = ITEMIZATION_GROUPS.filter(({ key }) => weeks.some((w) => w.records[key].length > 0));
  const message = isLoading
    ? 'Loading receipt itemization…'
    : isError
      ? 'Could not load the expenses.'
      : outdated
        ? 'Needs the updated financial records service.'
        : present.length === 0
          ? 'No expenses in this period.'
          : null;

  return (
    <Card>
      {/* The picker shares the title's row: title centered on wide screens, side by side on phones */}
      <CardHeader className="relative flex-row items-center justify-between gap-2 space-y-0 sm:justify-center">
        <CardTitle className="text-lg sm:text-2xl">Receipt Itemization</CardTitle>
        <Select value={timeFrame} onValueChange={(value) => { setTimeFrame(value); setPicked(null); }}>
          <SelectTrigger className="h-9 w-[110px] shrink-0 text-xs sm:absolute sm:right-6" aria-label="Time frame">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TIME_FRAMES.map((frame) => <SelectItem key={frame.value} value={frame.value}>{frame.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </CardHeader>
      <CardContent>
        {message ? (
          <div className="p-8 text-center">
            <Info className="w-12 h-12 mx-auto mb-4 opacity-50" />
            <div className="text-sm text-muted-foreground">{message}</div>
          </div>
        ) : (
          <div className="h-80">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData} margin={{ top: 10, right: 20, bottom: 10, left: 0 }}>
                <XAxis dataKey="week" tickFormatter={weekLabel} tick={{ fontSize: 12 }} />
                <YAxis
                  allowDecimals={false}
                  tick={{ fontSize: 12 }}
                  label={{ value: 'Receipts', angle: -90, position: 'insideLeft', offset: 10, style: { fontSize: 12, textAnchor: 'middle' } }}
                />
                <Tooltip labelFormatter={(week: string) => `Week of ${weekLabel(week)}`} />
                {/* Above the plot, so that wrapping on a phone cannot cover the week labels */}
                <Legend verticalAlign="top" wrapperStyle={{ fontSize: 12, paddingBottom: 8 }} />
                {present.map(({ key, label, color }) => (
                  <Bar
                    key={key}
                    dataKey={key}
                    name={label}
                    stackId="expenses"
                    fill={color}
                    className="cursor-pointer"
                    onClick={(bar: { week: string }) => setPicked({ week: bar.week, group: key })}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}

        {picked && group && listed.length > 0 && (
          <div className="mt-5 border-t border-border/60 pt-4 text-sm">
            <p className="mb-2 flex items-center gap-2 font-medium">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: group.color }} />
              {group.label}
              <span className="font-normal text-muted-foreground">
                week of {weekLabel(picked.week)} · {listed.length}
              </span>
            </p>
            <ul>
              {listed.map((record) => (
                <li key={record.id}>
                  <Link
                    to={`/financial-records/${record.id}`}
                    className="-mx-2 flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-muted"
                  >
                    <span className="w-12 shrink-0 text-xs text-muted-foreground">
                      {format(parseISO(record.transaction_date.slice(0, 10)), 'MMM d')}
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      {record.description}
                      {picked.group === 'notRead' && <span className="text-muted-foreground"> · {unreadLabel(record.analysis_status)}</span>}
                    </span>
                    <span className="whitespace-nowrap font-medium tabular-nums">
                      {record.purchases_total != null && `${peso(Number(record.purchases_total))} of `}
                      {peso(Number(record.amount))}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
