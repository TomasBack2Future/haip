import { stayNights } from "./hotel-agent.logic";
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, expect, it, describe, vi } from 'vitest';
import { HotelAccess } from './hotel-access';
import { HotelReceipt } from './hotel-receipt';
import { HotelAgentService, type Hotel } from './hotel-agent.service';
import type { EmailService } from '../agent/guest-comms/email.service';

const socket = process.env['VOICE_TEST_PG_SOCKET'];
describe.skipIf(!socket)('voice access (isolated PostgreSQL schema)', () => {
  const schema = 'otp_' + randomUUID().replaceAll('-', '');
  const sql = postgres({ host: socket, port: 54821, database: 'voice_test', max: 1, onnotice: () => {} });
  const db = drizzle(sql);
  const hotel = {id:randomUUID(),name:'Hotel',timezone:'UTC',checkInTime:'15:00',taxPercent:0,currency:'USD'} as Hotel;
  const [guest,room,booking,reservation] = [randomUUID(),randomUUID(),randomUUID(),randomUUID()];
  const send = vi.fn(async (_message: {text: string; to: string}) => ({status:'sent'}));
  const mail = {send,isConfigured:()=>true} as unknown as EmailService;
  const service = (session='call1', h=hotel) => new HotelAccess(db,h,session,mail,'x'.repeat(32));
  const selector = {phone:'2025550142'};
  // Only inventory/price discovery is simulated. Run the actual modification transaction.
  const hotels = new HotelAgentService(db, {} as never, {} as never);
  Object.assign(hotels, {
    roomTypeFacts: async () => [{roomTypeId:room,name:'Queen',code:'Q',ratePlanId:randomUUID(),
      nightlyRate:'210.00',maxOccupancy:2,totalRooms:4}],
    closedNights: async () => new Map(),
    availability:{searchAvailability: async (_hotel:string, start:string, end:string) => stayNights(start,end).map(date => ({date,available:4}))},
  });
  beforeAll(async () => {
    await sql`create schema ${sql(schema)}`;
    await sql`set search_path to ${sql(schema)}`;
    await sql.unsafe(`
      create table properties(id uuid primary key);
      create table bookings(id uuid primary key,property_id uuid,confirmation_number text);
      create table guests(id uuid primary key,first_name text,is_deleted boolean default false,last_name text);
      create table rooms(id uuid primary key,number text);
      create table room_types(id uuid primary key,name text,property_id uuid);
      create table reservations(id uuid primary key,property_id uuid,guest_id uuid,room_type_id uuid,booking_id uuid,
        status text,arrival_date date,departure_date date,nights int,adults int,children int,total_amount numeric,currency_code text,rate_plan_id uuid,room_id uuid,special_requests text,updated_at timestamptz);
      create table audit_logs(id uuid,user_id uuid,user_email text,ip_address text,previous_value jsonb,new_value jsonb,occurred_at timestamptz,timeline_sequence bigint,property_id uuid,entity_id uuid,entity_type text,action text,description text);
    `);
    await sql.unsafe(readFileSync(resolve(__dirname,'../../../../../packages/database/src/migrations/0042_hotel_voice_access.sql'),'utf8'));
    await sql`insert into properties values(${hotel.id})`;
    await sql`insert into guests values(${guest},'Wayne')`;
    await sql`insert into room_types values(${room},'Queen',${hotel.id})`;
    await sql`insert into bookings values(${booking},${hotel.id},'ABC1234','+12025550142')`;
    await sql`insert into reservations values(${reservation},${hotel.id},${guest},${room},${booking},'confirmed',
      '2030-01-02','2030-01-03',1,1,0,172.10,'USD')`;
  });
  afterAll(async () => {
    await sql`drop schema if exists ${sql(schema)} cascade`;
    await sql.end();
  });
  it('fails closed for ambiguous, unconfigured and external contacts', async () => {
    const s=service();
    await sql`update bookings set voice_receipt_email='w@agora.io.invalid'`;
    expect((await s.identify(selector)).status).toBe('no_email');
    await sql`update bookings set voice_receipt_email='w@agora.io'`;
    expect((await new HotelAccess(db,hotel,'call',mail,'').identify(selector)).status).toBe('unavailable');
    const second=randomUUID();
    await sql`insert into bookings values(${second},${hotel.id},'ABC5678','2025550142')`;
    await sql`insert into reservations values(${randomUUID()},${hotel.id},${guest},${room},${second},'confirmed',
      '2030-02-02','2030-02-03',1,1,0,100,'USD')`;
    expect(await s.identify(selector)).toEqual({status:'unresolved'});
    expect((await s.identify({...selector,confirmation_suffix:'1234'})).status).toBe('eligible');
    expect((await s.identify({...selector,confirmation_suffix:'9999'})).status).toBe('unresolved');
    await sql`delete from reservations where id<>${reservation}`;
    await sql`update bookings set voice_receipt_email=null`;
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the destination private and ties both messages to the right order, session and operation', async () => {
    const s = service();
    expect(await s.identify(selector)).toMatchObject({status:'no_email'});
    const receipt = new HotelReceipt(db,mail);
    const binding = {session:'original',operation:'reserve'};
    await receipt.bind(hotel.id,'ABC1234',binding);
    await receipt.request(hotel,'ABC1234',binding,'wayne@agora.io');
    const found = await s.identify(selector);
    expect(found).toMatchObject({status:'eligible',first_name:'Wayne'});
    expect(JSON.stringify(found)).not.toMatch(/@|ABC1234|total/);
    expect(await service('call1',{...hotel,id:randomUUID()}).identify(selector)).toEqual({status:'unresolved'});
    const request = () => s.send(selector,found.selection!,'req');
    const results = await Promise.all([request(),request()]);
    expect(send).toHaveBeenCalledTimes(2);
    const id = results.find(r => r.challenge_id).challenge_id;
    expect(await s.send(selector,found.selection!,'other')).toMatchObject({status:'rate_limited'});
    const code = send.mock.calls[1]![0].text.match(/code is (\d{4})/)![1]!;
    expect(JSON.stringify(results)).not.toContain('wayne@');
    await expect(s.read(id)).rejects.toThrow();
    expect((await service('other').verify(id,code)).status).toBe('expired');
    expect((await s.verify(id, code==='0000'?'0001':'0000')).status).toBe('incorrect');
    expect(await s.verify(id,code)).toMatchObject({status:'verified',reservation:{confirmation_number:'ABC1234'}});
    expect((await s.verify(id,code)).status).toBe('expired');
    await expect(s.read(id,'ABC5678')).rejects.toThrow();
    await expect(s.confirmation(id,'change')).rejects.toThrow();
    const change = (day:string) => hotels.modify(hotel,'ABC1234',{checkIn:day,checkOut:'2030-01-03'},
      {access:s,id,operation:'change'});
    expect(await change('2030-01-01')).toMatchObject({status:'modified',total:'420.00'});
    await expect(s.confirmation(id,'another')).rejects.toThrow();
    await Promise.all([s.confirmation(id,'change'),s.confirmation(id,'change')]);
    await expect(change('2030-01-02')).rejects.toThrow('Change already recorded');
    expect((await s.read(id)).reservation.check_in).toBe('2030-01-01');
    await s.confirmation(id,'change');
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]![0]).toMatchObject({to:'wayne@agora.io',text:expect.stringContaining('2030-01-01')});
    await sql`update bookings set voice_receipt_email='other@agora.io'`;
    await expect(s.read(id)).rejects.toThrow();
    expect((await s.send(selector,found.selection!,'different')).status).toBe('unavailable');
  });

  it('expires unused keys, locks after three errors and expires verified reads',async()=>{
    const s=service();
    const found=await s.identify(selector);
    for(const scenario of ['expired','locked','read']){
      await sql`delete from hotel_voice_access`;
      const proof=await s.send(selector,found.selection!,scenario);
      const id=proof.challenge_id;
      const code=send.mock.calls.at(-1)![0].text.match(/code is (\d{4})/)![1]!;
      if(scenario==='locked'){
        for(const expected of ['incorrect','incorrect','locked']){
          expect((await s.verify(id,code==='0000'?'0001':'0000')).status).toBe(expected);
        }
      }else{
        if(scenario==='read') expect((await s.verify(id,code)).status).toBe('verified');
        await sql`update hotel_voice_access set expires_at=now()-interval '1 second'`;
      }
      expect((await s.verify(id,code)).status).toBe('expired');
      await expect(s.read(id)).rejects.toThrow();
    }
  });
});
