import {parse, query, transaction, type Db} from '../db.js';
import {assert, hash} from '../util.js';
import {quote, type Address, type QuoteInput} from './checkout.js';

const purpose = 'demo_order';
type DemoState = 'pending' | 'partially_paid' | 'failed' | 'paid';
export type DemoOutcome = 'success' | 'partial' | 'failure';
type DemoSnapshot = {
  cartId: string;
  requestHash: string;
  address: Address;
  variantId?: string;
  paymentState: DemoState;
  quote: Awaited<ReturnType<typeof quote>>;
};
type DemoRecord = {id: string; tokenHash: string; data: string};

async function readDemo(orderId: string, tx?: Db) {
  const records = await query<DemoRecord>(`
    SELECT id,tokenHash,data FROM AccessTokens ${tx ? 'WITH(UPDLOCK,HOLDLOCK)' : ''}
    WHERE id=TRY_CONVERT(uniqueidentifier,@id) AND purpose=@purpose AND expiresAt>SYSUTCDATETIME()
  `, {id: orderId, purpose}, tx);
  return records[0];
}

export async function createDemoOrder(cartId: string, input: QuoteInput & {address: Address}, orderId: string, accessToken: string) {
  const tokenHash = hash(accessToken);
  const requestHash = hash(JSON.stringify(input));
  await transaction(async tx => {
    const existing = await readDemo(orderId, tx);
    if (existing) {
      const snapshot = parse<DemoSnapshot>(existing.data);
      assert(existing.tokenHash === tokenHash && snapshot.cartId === cartId, 'This test order link is invalid.', 403);
      assert(snapshot.requestHash === requestHash, 'This checkout key was already used for different details.', 409);
      return;
    }
    const snapshot: DemoSnapshot = {
      cartId, requestHash, address: input.address, variantId: input.variantId,
      paymentState: 'pending', quote: await quote(cartId, input, tx, true)
    };
    // A test order is a temporary snapshot. It never enters the sales or fulfillment tables.
    await query(`
      INSERT INTO AccessTokens(id,tokenHash,purpose,data,expiresAt)
      VALUES(@id,@tokenHash,@purpose,@snapshot,DATEADD(hour,24,SYSUTCDATETIME()))
    `, {id: orderId, tokenHash, purpose, snapshot}, tx);
  });
  return {orderId};
}

function demoDetails(orderId: string, snapshot: DemoSnapshot) {
  const {paymentState, address, variantId} = snapshot;
  return {
    ...snapshot.quote, id: orderId, provider: 'demo', paymentState, address, variantId, returns: [],
    groups: snapshot.quote.groups.map((group, index) => ({
      ...group,
      id: group.vendorId,
      paymentState: paymentState === 'partially_paid' ? (index === 0 ? 'paid' : 'pending') : paymentState,
      fulfillmentState: 'unfulfilled',
      lines: group.lines.map(line => ({...line, id: line.variantId}))
    }))
  };
}

export async function demoOrder(orderId: string, accessToken: string | undefined, outcome?: DemoOutcome) {
  async function load(tx?: Db) {
    const record = await readDemo(orderId, tx);
    assert(record && accessToken && record.tokenHash === hash(accessToken), 'This test order link is invalid or expired.', 404);
    const snapshot = parse<DemoSnapshot>(record.data);
    if (outcome && (snapshot.paymentState === 'pending' || snapshot.paymentState === 'partially_paid')) {
      if (outcome === 'partial') assert(snapshot.quote.groups.length > 1, 'Partial payment requires more than one store.');
      const previous = snapshot.paymentState;
      if (outcome === 'success') snapshot.paymentState = 'paid';
      if (outcome === 'partial') snapshot.paymentState = 'partially_paid';
      if (outcome === 'failure' && previous === 'pending') snapshot.paymentState = 'failed';
      if (snapshot.paymentState !== previous) {
        await query('UPDATE AccessTokens SET data=@snapshot WHERE id=@id AND purpose=@purpose',
          {id: record.id, purpose, snapshot}, tx);
      }
    }
    return demoDetails(record.id, snapshot);
  }
  return outcome ? transaction(tx => load(tx)) : load();
}

export async function removeExpiredDemoOrders() {
  await query('DELETE TOP(500) FROM AccessTokens WHERE purpose=@purpose AND expiresAt<=SYSUTCDATETIME()', {purpose});
}
