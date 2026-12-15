import { readFileSync } from 'node:fs';
import type { EmailMessage, EmailProvider, EmailResult } from '../email-provider.interface';

const TENANT = '60275374-3eaa-49c2-83c3-cc189d126981';
const CLIENT = '65fb2959-e505-4aed-994c-f1ee6145d88d';
const SENDER = 'convoai-demo-sender@agora.io';
const ATOM = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/;

export function receiptAddress(value: string): boolean {
  if (typeof value !== 'string' || /[^\x21-\x7e]/.test(value)) return false;
  const parts = value.split('@');
  return parts.length === 2 && parts[1]!.toLowerCase() === 'agora.io'
    && parts[0]!.length <= 64 && parts[0]!.split('.').every(x => ATOM.test(x));
}

/** Isolated transport for opt-in phone booking receipts. Never registered globally. */
export class ReceiptEmailProvider implements EmailProvider {
  readonly name = 'internal-receipt';
  constructor(private readonly secret = () => readFileSync('/run/secrets/hotel-receipt', 'utf8').trim()) {}
  isConfigured() {
    try { return !!this.secret(); } catch { return false; }
  }
  async send(message: EmailMessage): Promise<EmailResult> {
    const rejected: EmailResult = { status: 'notSent', sent: false };
    const unknown: EmailResult = { status: 'outcomeUnknown', sent: false };
    if (!receiptAddress(message.to)) return rejected;
    let submitted = false;
    try {
      const form = new URLSearchParams({
        client_id: CLIENT, client_secret: this.secret(), grant_type: 'client_credentials',
        scope: 'https://graph.microsoft.com/.default',
      });
      const token = await fetch('https://login.microsoftonline.com/' + TENANT + '/oauth2/v2.0/token',
        { method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(4000) });
      if (!token.ok) return rejected;
      const { access_token: access } = await token.json() as {access_token?: string};
      if (!access) return rejected;
      submitted = true;
      const response = await fetch('https://graph.microsoft.com/v1.0/users/' + SENDER + '/sendMail', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: {
          subject: message.subject, body: { contentType: 'Text', content: message.text },
          toRecipients: [{ emailAddress: { address: message.to } }],
        } }),
      });
      if (response.status === 202) return { status: 'sent', sent: true };
      return [400,401,403,404,422].includes(response.status) ? rejected : unknown;
    } catch {
      return submitted ? unknown : rejected;
    }
  }
}
