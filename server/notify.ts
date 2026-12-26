import nodemailer from 'nodemailer';
import { getSetting } from './db.ts';

export type NotifyEvent = 'done' | 'failed' | 'low' | 'test';

const on = (key: string) => getSetting(key) === '1';
const post = async (url: string, init: RequestInit) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
};

/** The channels that are configured, each as a function that sends one message. */
function channels(): Record<string, (title: string, message: string, event: NotifyEvent) => Promise<any>> {
  const out: Record<string, (title: string, message: string, event: NotifyEvent) => Promise<any>> = {};
  const ntfy = getSetting('notify_ntfy_url');
  const discord = getSetting('notify_discord_url');
  const webhook = getSetting('notify_webhook_url');
  const mailTo = getSetting('notify_email_to');
  const smtpHost = getSetting('smtp_host');
  if (ntfy)
    out['Phone push (ntfy)'] = (title, message, event) =>
      post(ntfy, { method: 'POST', body: message, headers: { Title: title.replace(/[^\x20-\x7e]/g, '?'), Tags: event === 'done' ? 'white_check_mark' : event === 'test' ? 'bell' : 'warning' } });
  if (discord) out['Discord'] = (title, message) => post(discord, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: `**${title}**\n${message}` }) });
  if (webhook) out['Webhook'] = (title, message, event) => post(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event, title, message }) });
  if (mailTo && smtpHost)
    out['Email'] = (title, message) => {
      const port = Number(getSetting('smtp_port') || 587);
      const user = getSetting('smtp_user');
      return nodemailer
        .createTransport({ host: smtpHost, port, secure: port === 465, auth: user ? { user, pass: getSetting('secret_smtp_pass') ?? '' } : undefined, connectionTimeout: 10_000 })
        .sendMail({ from: getSetting('smtp_from') || user || mailTo, to: mailTo, subject: `PrintDeck: ${title}`, text: message });
    };
  return out;
}

/** Sends a notification on every configured channel. Returns one line per channel that failed. */
export async function notify(event: NotifyEvent, title: string, message: string): Promise<string[]> {
  if (event !== 'test' && !on(`notify_${event}`)) return [];
  const errors: string[] = [];
  await Promise.all(
    Object.entries(channels()).map(([name, send]) =>
      send(title, message, event).catch((e: any) => {
        errors.push(`${name}: ${e.message}`);
        console.warn(`Notification via ${name} failed: ${e.message}`);
      }),
    ),
  );
  return errors;
}
export const channelNames = () => Object.keys(channels());
