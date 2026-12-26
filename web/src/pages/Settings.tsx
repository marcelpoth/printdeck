import { useEffect, useState } from 'react';
import { useData, put, post, attempt, setCurrency } from '../api';
import { Fields, PageHead } from '../ui';

export function Settings() {
  const { data, loaded } = useData<any>('/settings', {});
  const [v, setV] = useState<any>({});
  const [pw, setPw] = useState<any>({});
  useEffect(() => setV(data), [data]);
  if (!loaded) return <PageHead title="Settings" />;
  return (
    <>
      <PageHead title="Settings" />
      <section className="panel narrow">
        <h3>Costs</h3>
        <form onSubmit={(e) => {
          e.preventDefault();
          attempt(async () => {
            await put('/settings', v);
            await post('/recalculate');
            setCurrency(v.currency);
          }, 'Saved. Print costs were recalculated.');
        }}>
          <Fields values={v} onChange={setV} fields={[
            { key: 'currency', label: 'Currency code', required: true, hint: 'For example SEK, EUR or USD.' },
            { key: 'kwh_price', label: 'Electricity price per kWh', type: 'number' },
            { key: 'vat_rate', label: 'VAT on new orders (%)', type: 'number' },
            { key: 'markup_pct', label: 'Markup for suggested prices (%)', type: 'number', hint: 'Added on top of print cost when suggesting an order price.' },
          ]} />
          <footer><span className="spacer" /><button className="primary">Save</button></footer>
        </form>
      </section>
      <section className="panel narrow">
        <h3>Password</h3>
        <form onSubmit={async (e) => {
          e.preventDefault();
          if (await attempt(() => post('/password', pw), 'Password changed.')) setPw({});
        }}>
          <Fields values={pw} onChange={setPw} fields={[
            { key: 'current', label: 'Current password', type: 'password', required: true },
            { key: 'password', label: 'New password', type: 'password', required: true },
          ]} />
          <footer><span className="spacer" /><button className="primary">Change password</button></footer>
        </form>
      </section>
      <section className="panel narrow">
        <h3>Backup</h3>
        <p className="muted">Downloads the database: printers, filament, history, orders and maintenance. Model files are stored separately in the <code>files</code> folder of the data volume, so include that dataset in your TrueNAS snapshots.</p>
        <a className="button" href="/api/backup">Download database backup</a>
      </section>
    </>
  );
}
