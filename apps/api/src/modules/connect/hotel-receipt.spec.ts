import { afterEach, describe, expect, it, vi } from 'vitest';
import { HotelReceipt } from './hotel-receipt';
import type { Hotel } from './hotel-agent.service';
import { EmailService } from '../agent/guest-comms/email.service';
import { ReceiptEmailProvider, receiptAddress } from '../agent/guest-comms/providers/receipt-email.provider';

const hotel = {id: 'property', name: 'Resort'} as Hotel;
const binding = {session:'s',operation:'o'};
function fixture() {
  const events: Record<string,string>[] = [];
  const db = {
    transaction: async (run: (db: unknown) => Promise<unknown>) => run(db),
    insert: () => ({values:(event: Record<string,string>) => events.push(event)}),
    select: () => ({from:() => ({where:() => events})}),
  };
  const service = new HotelReceipt(db, new EmailService([new ReceiptEmailProvider(()=>'test-only')]));
  const order = vi.spyOn(service as any, 'order').mockResolvedValue({
    id:'only',number:'ROOM-1234',arrival:'2030-03-01',departure:'2030-03-04',
    total:'42',currency:'USD',room:'Queen',
  });
  return {events,service,order};
}

afterEach(() => vi.unstubAllGlobals());
describe('optional booking confirmation', () => {
  it.each(['a@external.invalid','a@sub.agora.io','a@agora.io.example','a@agora.io,b@agora.io',
    'a@agora.io\n','a@agora.io\r\nBcc:b@agora.io','a..b@agora.io','Bob <b@agora.io>'])('rejects %j before transport',async address=>{
    expect(receiptAddress(address)).toBe(false);
    const fetch = vi.fn();
    vi.stubGlobal('fetch',fetch);
    await expect(fixture().service.request(hotel,'ROOM-1234',binding,address)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([202,403,504,0])('keeps one attempt for status %i',async code=>{
    const {events,service}=fixture();
    const address = 'test+work@AGORA.IO';
    const fetch = vi.fn().mockResolvedValueOnce({ok:true,json:async()=>({access_token:'mock'})});
    if (code) fetch.mockResolvedValueOnce({status:code});
    else fetch.mockRejectedValueOnce(new Error('deadline'));
    vi.stubGlobal('fetch',fetch);
    const send = () => service.request(hotel,'ROOM-1234',binding,address);
    await expect(send()).rejects.toThrow();
    await service.bind(hotel.id,'ROOM-1234',binding);
    await expect(service.request(hotel,'ROOM-1234',{...binding,session:'other'},address)).rejects.toThrow();
    const expected={status:code===202?'accepted':code===403?'not_sent':'unknown'};
    expect(await send()).toEqual(expected);
    expect(await send()).toEqual(expected);
    await expect(service.request(hotel,'ROOM-1234',binding,'other@agora.io')).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, request] = fetch.mock.calls[1]!;
    expect(url).toContain('convoai-demo-sender@agora.io/sendMail');
    const mail = JSON.parse(request.body).message;
    expect(mail.toRecipients).toEqual([{emailAddress:{address}}]);
    expect(mail.body.content).toContain('ROOM-1234');
    expect(JSON.stringify(events)).not.toContain(address);
  });
});
