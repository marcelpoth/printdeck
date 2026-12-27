import { useEffect, useState } from 'react';
import { useData, put, post, del, attempt, notify, setCurrency } from '../api';
import { Fields, PageHead } from '../ui';
import { BackupPanel, MoreSettings, UsersPanel } from './More';

function UploadKey({ exists }: { exists: boolean }) {
  const [has, setHas] = useState(exists);
  const [key, setKey] = useState('');
  return (
    <>
      <h4>Upload key</h4>
      <p className="muted">Lets another program on your network add batches of to-dos. It cannot read or change anything else.{has && !key ? ' A key is in use.' : ''}</p>
      {key && <><input readOnly value={key} aria-label="Upload key" onFocus={(e) => e.target.select()} style={{ width: '100%' }} /><p className="muted">Copy it now. It is not shown again.</p></>}
      <p>
        <button onClick={() => (!has || confirm('Make a new key? The current one stops working.')) && attempt(() => post('/upload-key').then((r) => { setKey(r.key); setHas(true); }))}>{has ? 'Make a new key' : 'Make a key'}</button>{' '}
        {has && <button className="ghost danger" onClick={() => confirm('Remove the upload key?') && attempt(() => del('/upload-key').then(() => { setKey(''); setHas(false); }), 'Removed.')}>Remove</button>}
      </p>
    </>
  );
}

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
            { key: 'labour_rate', label: 'Your hourly rate', type: 'number', hint: 'Charged for your own time in the price calculator.' },
            { key: 'markup_pct', label: 'Markup for suggested prices (%)', type: 'number', hint: 'Added on top of print cost when suggesting an order price.' },
          ]} />
          <footer><span className="spacer" /><button className="primary">Save</button></footer>
        </form>
      </section>
      <section className="panel narrow">
        <h3>Workflow</h3>
        <form onSubmit={(e) => { e.preventDefault(); attempt(() => put('/settings', { app_url: v.app_url ?? '' }), 'Saved.'); }}>
          <Fields values={v} onChange={setV} fields={[
            { key: 'app_url', label: 'Address of this app', full: true, placeholder: 'http://192.168.1.10:8080', hint: 'Used for the “Plate is clear” link in notifications. Your phone must be able to open it.' },
          ]} />
          <footer><span className="spacer" /><button className="primary">Save</button></footer>
        </form>
        <h4>Inbox folder</h4>
        <p className="muted">Files saved to <code>{v.inbox_dir}</code> inside the app’s data folder are moved into the Library by themselves. Share that folder on your network and export from the slicer straight into it.</p>
        <label className="confirm"><input type="checkbox" checked={v.inbox_queue !== '0' && v.inbox_queue !== 0}
          onChange={(e) => { const inbox_queue = e.target.checked ? '1' : '0'; setV({ ...v, inbox_queue }); attempt(() => put('/settings', { inbox_queue }), 'Saved.'); }} />
          {' '}Also add sliced files from the inbox to the print queue</label>
        <UploadKey exists={!!data.upload_key_set} />
      </section>
      <MoreSettings v={v} setV={setV} />
      <section className="panel narrow">
        <h3>Filament</h3>
        <label className="confirm"><input type="checkbox" checked={v.auto_spools !== '0' && v.auto_spools !== 0}
          onChange={(e) => { const auto_spools = e.target.checked ? '1' : '0'; setV({ ...v, auto_spools }); attempt(() => put('/settings', { auto_spools }), 'Saved.'); }} />
          {' '}Recognise Bambu Lab spools by their RFID tag</label>
        <p className="muted">When a tagged spool is loaded, PrintDeck links it to that slot, and adds it to your filament if it is new. Other brands have no tag and are linked by hand.</p>
      </section>
      <section className="panel narrow">
        <h3>Notifications</h3>
        <p className="muted">Fill in the channels you want. Leave the others empty.</p>
        <form onSubmit={async (e) => {
          e.preventDefault();
          if (await attempt(() => put('/settings', v).then((s) => setV({ ...s, smtp_pass: '' })), 'Saved.')) setV((x: any) => ({ ...x, smtp_pass: '' }));
        }}>
          <Fields values={{ ...v, notify_done: v.notify_done === '1' || v.notify_done === 1, notify_failed: v.notify_failed === '1' || v.notify_failed === 1, notify_low: v.notify_low === '1' || v.notify_low === 1 }}
            onChange={(n) => setV({ ...n, notify_done: n.notify_done ? '1' : '0', notify_failed: n.notify_failed ? '1' : '0', notify_low: n.notify_low ? '1' : '0' })} fields={[
            { key: 'notify_done', label: 'When a print finishes', type: 'checkbox' },
            { key: 'notify_failed', label: 'When a print fails or is stopped', type: 'checkbox' },
            { key: 'notify_low', label: 'When a spool runs low', type: 'checkbox' },
            { key: 'notify_ntfy_url', label: 'Phone push (ntfy topic address)', full: true, placeholder: 'https://ntfy.sh/your-private-topic-name', hint: 'Install the free ntfy app, subscribe to a topic with a name nobody could guess, and enter its address here.' },
            { key: 'notify_discord_url', label: 'Discord webhook address', full: true, placeholder: 'https://discord.com/api/webhooks/…', hint: 'In Discord: channel settings → Integrations → Webhooks.' },
            { key: 'notify_webhook_url', label: 'Other webhook address', full: true, hint: 'Receives a JSON POST with event, title and message. Works with Home Assistant and similar.' },
            { key: 'notify_email_to', label: 'Email to', placeholder: 'you@example.com' },
            { key: 'smtp_from', label: 'Email from', placeholder: 'Defaults to the user name' },
            { key: 'smtp_host', label: 'Mail server (SMTP)', placeholder: 'smtp.office365.com' },
            { key: 'smtp_port', label: 'Port', type: 'number', step: '1', placeholder: '587' },
            { key: 'smtp_user', label: 'Mail user name' },
            { key: 'smtp_pass', label: 'Mail password', type: 'password', placeholder: v.smtp_pass_set ? 'Saved. Type to replace it.' : '' },
          ]} />
          <footer>
            <button type="button" className="ghost" onClick={() => attempt(() => post('/notify/test').then((r) => notify(`Test sent via ${r.sent.join(', ')}.`)))}>Send a test</button>
            <span className="spacer" /><button className="primary">Save</button>
          </footer>
        </form>
        <p className="muted">Save before sending a test. Phone push and Discord need the app to reach the internet.</p>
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
      <UsersPanel />
      <BackupPanel v={v} setV={setV} />
    </>
  );
}
