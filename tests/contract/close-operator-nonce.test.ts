import {
  operatorNoncePda,
  setupBuyTicketFixture,
} from "../helpers/buy-ticket-fixture";
import { buyTicketViaProof } from "../helpers/operator-proof";

describe("close_operator_nonce", () => {
  it("rejects close before the proof expiry, allows it after, refunding rent", async () => {
    const fx = await setupBuyTicketFixture();
    const nonce = Buffer.alloc(16, 9);

    await buyTicketViaProof(fx, { nonce });
    const marker = operatorNoncePda(fx.program.programId, fx.user.publicKey, nonce);
    expect(fx.client.getAccount(marker)).not.toBeNull();

    const close = () =>
      fx.program.methods
        .closeOperatorNonce(Array.from(nonce) as any)
        .accounts({ user: fx.user.publicKey, operatorNonce: marker } as any)
        .signers([fx.user])
        .rpc();

    let beforeExpiryRejected = false;
    try {
      await close();
    } catch {
      beforeExpiryRejected = true;
    }
    expect(beforeExpiryRejected).toBe(true);
    expect(fx.client.getAccount(marker)).not.toBeNull();

    const clock = fx.client.getClock();
    clock.unixTimestamp = clock.unixTimestamp + 120n;
    fx.client.setClock(clock);
    // Distinct blockhash so this retry isn't a duplicate of the failed attempt.
    fx.client.expireBlockhash();

    const userBefore = fx.client.getBalance(fx.user.publicKey) ?? 0n;
    await close();

    expect(fx.client.getAccount(marker)).toBeNull();
    const userAfter = fx.client.getBalance(fx.user.publicKey) ?? 0n;
    expect(userAfter > userBefore).toBe(true);
  });
});
